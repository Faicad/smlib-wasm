// The managed boundary as seen from TypeScript.
//
// Two things here are load-bearing rather than decorative:
//
//   * Branded handle types. A `FaceId` will not type-check where a `SolidId` is
//     expected. The shell defect that started this project was exactly that
//     mistake made at runtime with raw pointers, and the brand moves it to
//     `tsc --noEmit`.
//
//   * Nothing in this file frees wasm memory by hand and nothing stores a
//     pointer. Ids are integers; scopes release them. Wasm-side views are
//     always re-created after every allocation (memory growth detaches them)
//     and every buffer this file reads is copied into JS before the next
//     wasm call.
import { loadSmlibWasm, type SmlibWasmSource } from './loader.js'
import {
  bindSmlibRuntime,
  SmwKind,
  SmwMergeOp,
  SmwStatus,
  SmwStatusName,
  type SmwRawExports,
} from './raw.js'

declare const SolidBrand: unique symbol
declare const FaceBrand: unique symbol
declare const EdgeBrand: unique symbol
declare const MeshBrand: unique symbol
declare const CurveBrand: unique symbol
declare const SurfaceBrand: unique symbol
declare const ProjectionBrand: unique symbol

export type SolidId = number & { readonly [SolidBrand]: never }
export type FaceId = number & { readonly [FaceBrand]: never }
export type EdgeId = number & { readonly [EdgeBrand]: never }
export type MeshId = number & { readonly [MeshBrand]: never }
export type CurveId = number & { readonly [CurveBrand]: never }
export type SurfaceId = number & { readonly [SurfaceBrand]: never }
export type ProjectionId = number & { readonly [ProjectionBrand]: never }

export type Vec3 = [number, number, number]

export interface Bbox {
  min: Vec3
  max: Vec3
}

export type SmwMergeOpValue = (typeof SmwMergeOp)[keyof typeof SmwMergeOp]

export class SmlibError extends Error {
  readonly status: number
  readonly statusName: string
  /** Underlying SM_API status when status === ErrKernel (1000 == success). */
  readonly smStatus: number

  constructor(status: number, message: string, smStatus = 0) {
    super(`${SmwStatusName[status] ?? status}: ${message}`)
    this.name = 'SmlibError'
    this.status = status
    this.statusName = SmwStatusName[status] ?? String(status)
    this.smStatus = smStatus
  }
}

export interface ProjectionFrameInput {
  origin: readonly [number, number, number]
  direction: readonly [number, number, number]
  xAxis: readonly [number, number, number]
}

export interface ProjectProjectionOptions {
  tol3d?: number
  angTolRad?: number
  displaySeams?: boolean
  displaySmoothEdges?: boolean
}

export type ProjectedCurve =
  | { kind: 'line'; visibility: 'visible' | 'hidden'; start: [number, number]; end: [number, number] }
  | { kind: 'circle'; visibility: 'visible' | 'hidden'; center: [number, number]; radius: number; startAngle: number; endAngle: number }
  | { kind: 'ellipse'; visibility: 'visible' | 'hidden'; center: [number, number]; majorRadius: number; minorRadius: number; majorAxisAngle: number; startParam: number; endParam: number }
  | { kind: 'bspline'; visibility: 'visible' | 'hidden'; degree: number; rational: boolean; periodic: boolean; knots: number[]; multiplicities: number[]; poles: [number, number][]; weights?: number[]; first: number; last: number }
  | { kind: 'hyperbola'; visibility: 'visible' | 'hidden'; center: [number, number]; axisAngle: number; a: number; b: number; startParam: number; endParam: number }
  | { kind: 'parabola'; visibility: 'visible' | 'hidden'; vertex: [number, number]; axisAngle: number; focal: number; startParam: number; endParam: number }

export interface ProjectedHlrResult {
  curves: ProjectedCurve[]
}
export interface SmlibStats {
  liveSolids: number
  liveSubshapes: number
  liveMeshes: number
  liveTotal: number
}

export class Scope {
  private readonly ids: number[] = []

  constructor(private readonly kernel: SmlibKernel) {}

  track<T extends number>(id: T): T {
    this.ids.push(id)
    return id
  }

  dispose(): void {
    const pending = this.ids.splice(0, this.ids.length)
    // Release newest-first; releasing an owner invalidates its sub-shapes, so
    // order does not change correctness but keeps diagnostics tidy.
    for (let i = pending.length - 1; i >= 0; i--) {
      this.kernel.tryRelease(pending[i] as SolidId)
    }
  }
}

// `using scope = kernel.scope()` where the runtime provides Symbol.dispose.
const disposeSymbol: symbol =
  (Symbol as unknown as { dispose?: symbol }).dispose ??
  Symbol.for('Symbol.dispose')
;(Scope.prototype as unknown as Record<symbol, unknown>)[disposeSymbol] =
  Scope.prototype.dispose

/** One boundary loop of a face: its edges in loop order and orientation. */
export interface FaceLoop {
  edgeCount: number
  edges: EdgeId[]
  /** true when the face traverses the edge in its stored direction. */
  forward: boolean[]
}

export interface FaceLoops {
  numLoops: number
  loops: FaceLoop[]
}

export interface MassProperties {
  area: number
  volume: number
  mass: number
  center: Vec3
  inertia: { Ixx: number; Iyy: number; Izz: number; Iyz: number; Izx: number; Ixy: number }
}

export interface MassPropertiesOptions {
  acc?: number
  density?: number
  origin?: Vec3
}

export interface StitchResult {
  solid: boolean
  stitched: number
  vGap: number
  eGap: number
}

export interface TessellateParams {
  chordHeightTol?: number
  curveAngleTolDeg?: number
  surfaceAngleTolDeg?: number
  maxEdgeLength?: number
}

/** Counts as reported by smw_mesh_counts for either mesh variant. */
export interface MeshCounts {
  /** Tessellate: vertex count. Wireframe: point count. */
  primary: number
  /** Tessellate: triangle count. Wireframe: edge count. */
  secondary: number
  /** Tessellate: polygon-face count. Wireframe: 0. */
  tertiary: number
  /** 0 = tessellate, 1 = wireframe. */
  variant: number
  /** Tessellate: index of the first triangle in `indices` (base offset). */
  triBase: number
}

export interface TessellateData {
  positions: Float32Array
  normals: Float32Array
  indices: Uint32Array
  /** u32[3F] = {triStart, triCount, faceIndex} per polygon face. */
  groups: Uint32Array
}

export interface WireframeData {
  points: Float64Array
  /** points per edge, E entries. */
  counts: Uint32Array
  /** Edge slot ids, shared with edges() ids. */
  edges: EdgeId[]
}

export class SmlibKernel {
  private readonly x: SmwRawExports

  private constructor(exports: SmwRawExports) {
    this.x = exports
  }

  static async create(source: SmlibWasmSource): Promise<SmlibKernel> {
    const x = await loadSmlibWasm(source)
    const k = new SmlibKernel(x)
    k.ok(x.smw_init(), 'smw_init')
    return k
  }

  static wrap(exports: SmwRawExports): SmlibKernel {
    return new SmlibKernel(exports)
  }

  /**
   * Wrap raw exports from a module the host instantiated itself (WeChat
   * worker, node loader) and run smw_init. Same as create() minus the
   * loading step.
   */
  static init(exports: SmwRawExports): SmlibKernel {
    bindSmlibRuntime(exports)
    const k = new SmlibKernel(exports)
    k.ok(k.x.smw_init(), 'smw_init')
    return k
  }

  /** The wasm memory; for hosts that observe heap growth (leak probes). */
  get memory(): WebAssembly.Memory {
    return this.x.memory
  }

  // --- memory helpers -------------------------------------------------------
  // Pointers are allocated with malloc and views are created lazily through
  // u32At/f64At at read time: any later allocation can grow wasm memory and
  // detach an eagerly created view, which is how the old adapter produced
  // garbage reads.

  private malloc(bytes: number, what: string): number {
    const ptr = this.x.malloc(bytes)
    if (ptr === 0) throw new SmlibError(SmwStatus.ErrOom, `${what}: malloc failed`)
    return ptr
  }

  private u32At(ptr: number, n: number): Uint32Array {
    return new Uint32Array(this.x.memory.buffer, ptr, n)
  }

  private f64At(ptr: number, n: number): Float64Array {
    return new Float64Array(this.x.memory.buffer, ptr, n)
  }

  private u8At(ptr: number, n: number): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, ptr, n)
  }

  private free(ptr: number): void {
    if (ptr !== 0) this.x.free(ptr)
  }

  private ok(status: number, what: string): void {
    if (status !== SmwStatus.Ok) {
      throw new SmlibError(status, `${what} failed: ${this.message()}`,
        this.x.smw_last_sm_status())
    }
  }

  private message(): string {
    const need = this.x.smw_last_message(0, 0)
    if (need <= 0) return ''
    const ptr = this.malloc(need + 1, 'smw_last_message')
    this.x.smw_last_message(ptr, need + 1)
    const bytes = this.u8At(ptr, need)
    const s = new TextDecoder().decode(bytes)
    this.free(ptr)
    return s
  }

  // --- primitives -----------------------------------------------------------

  makeBox(
    x: number, y: number, z: number,
    dx: number, dy: number, dz: number,
  ): SolidId {
    const out = this.malloc(4, 'makeBox')
    try {
      this.ok(this.x.smw_make_box(x, y, z, dx, dy, dz, out), 'smw_make_box')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  makeSphere(cx: number, cy: number, cz: number, r: number): SolidId {
    const out = this.malloc(4, 'makeSphere')
    try {
      this.ok(this.x.smw_make_sphere(cx, cy, cz, r, out), 'smw_make_sphere')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  makeCylinder(cx: number, cy: number, cz: number, r: number, h: number): SolidId {
    const out = this.malloc(4, 'makeCylinder')
    try {
      this.ok(this.x.smw_make_cylinder(cx, cy, cz, r, h, out), 'smw_make_cylinder')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  makeCone(cx: number, cy: number, cz: number, rb: number, rt: number, h: number): SolidId {
    const out = this.malloc(4, 'makeCone')
    try {
      this.ok(this.x.smw_make_cone(cx, cy, cz, rb, rt, h, out), 'smw_make_cone')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  makeTorus(cx: number, cy: number, cz: number, rmaj: number, rmin: number): SolidId {
    const out = this.malloc(4, 'makeTorus')
    try {
      this.ok(this.x.smw_make_torus(cx, cy, cz, rmaj, rmin, out), 'smw_make_torus')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  // --- booleans -------------------------------------------------------------

  /** a ∪ b; both inputs stay live. */
  fuse(a: SolidId, b: SolidId): SolidId {
    return this.outId1((out) => this.x.smw_fuse(a, b, out), 'smw_fuse')
  }

  /** a − b; both inputs stay live. */
  cut(a: SolidId, b: SolidId): SolidId {
    return this.outId1((out) => this.x.smw_cut(a, b, out), 'smw_cut')
  }

  /** a ∩ b; both inputs stay live. */
  common(a: SolidId, b: SolidId): SolidId {
    return this.outId1((out) => this.x.smw_common(a, b, out), 'smw_common')
  }

  /** Merge N solids: op is one of the SmwMergeOp codes (union/intersection/difference/merge). */
  mergeBreps(ids: readonly SolidId[], op: SmwMergeOpValue): SolidId {
    const idBuf = this.malloc(Math.max(4, ids.length * 4), 'mergeBreps')
    const out = this.malloc(4, 'mergeBreps')
    try {
      if (ids.length > 0) this.u32At(idBuf, ids.length).set(ids)
      this.ok(this.x.smw_merge_breps(idBuf, ids.length, op, out), 'smw_merge_breps')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(idBuf)
      this.free(out)
    }
  }

  // --- transforms (in place; rigid/positive-uniform keeps sub-shape ids valid) --

  translate(id: SolidId, dx: number, dy: number, dz: number): void {
    this.ok(this.x.smw_translate(id, dx, dy, dz), 'smw_translate')
  }

  /** Rotate `angleDeg` degrees about the axis (axisX..axisZ) through (refX..refZ). */
  rotate(
    id: SolidId, refX: number, refY: number, refZ: number,
    axisX: number, axisY: number, axisZ: number, angleDeg: number,
  ): void {
    this.ok(this.x.smw_rotate(id, refX, refY, refZ, axisX, axisY, axisZ, angleDeg), 'smw_rotate')
  }

  scaleByPoint(id: SolidId, refX: number, refY: number, refZ: number, s: number): void {
    this.ok(this.x.smw_scale_by_pt(id, refX, refY, refZ, s, s, s), 'smw_scale_by_pt')
  }

  /** Row-major 3x4 [r00..r22, tx, ty, tz]. */
  transformMatrix(id: SolidId, m: readonly number[]): void {
    if (m.length !== 12) {
      throw new SmlibError(SmwStatus.ErrBadArg, 'transformMatrix wants 12 numbers (row-major 3x4)')
    }
    const buf = this.malloc(12 * 8, 'transformMatrix')
    try {
      this.f64At(buf, 12).set(m)
      this.ok(this.x.smw_transform_matrix(id, buf), 'smw_transform_matrix')
    } finally {
      this.free(buf)
    }
  }

  // --- curves -----------------------------------------------------------------

  makeLineSegment(p0: Vec3, p1: Vec3): CurveId {
    const out = this.malloc(4, 'makeLineSegment')
    try {
      this.ok(
        this.x.smw_make_line_segment(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], out),
        'smw_make_line_segment',
      )
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(out)
    }
  }

  makeCircle(center: Vec3, r: number): CurveId {
    const out = this.malloc(4, 'makeCircle')
    try {
      this.ok(this.x.smw_make_circle(center[0], center[1], center[2], r, out), 'smw_make_circle')
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(out)
    }
  }

  makeArc(center: Vec3, r: number, startAngleDeg: number, endAngleDeg: number): CurveId {
    const out = this.malloc(4, 'makeArc')
    try {
      this.ok(
        this.x.smw_make_arc(center[0], center[1], center[2], r, startAngleDeg, endAngleDeg, out),
        'smw_make_arc',
      )
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(out)
    }
  }

  makeHelix(
    origin: Vec3, height: number, rStart: number, rEnd: number,
    turns: number, rightHanded = true, tol = 1e-4,
  ): CurveId {
    const out = this.malloc(4, 'makeHelix')
    try {
      this.ok(
        this.x.smw_make_helix(origin[0], origin[1], origin[2], height, rStart, rEnd, turns,
          rightHanded ? 1 : 0, tol, out),
        'smw_make_helix',
      )
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(out)
    }
  }

  /** Interpolated curve through >= 4 points; paramType 0=uniform 1=chord 2=centripetal. */
  curveInterpPoints(points: readonly Vec3[], paramType = 1): CurveId {
    return this.curveFromPoints(points, (ptr, n, out) =>
      this.x.smw_curve_interp_points(ptr, n, paramType, out), 'smw_curve_interp_points')
  }

  /** Approximated (least-squares) curve through >= 2 points. */
  curveApproxPoints(points: readonly Vec3[]): CurveId {
    return this.curveFromPoints(points, (ptr, n, out) =>
      this.x.smw_curve_approx_points(ptr, n, out), 'smw_curve_approx_points')
  }

  private curveFromPoints(
    points: readonly Vec3[],
    call: (ptr: number, n: number, out: number) => number,
    what: string,
  ): CurveId {
    const n = points.length
    const flat = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      flat[i * 3] = points[i][0]
      flat[i * 3 + 1] = points[i][1]
      flat[i * 3 + 2] = points[i][2]
    }
    const buf = this.malloc(n * 3 * 8, what)
    const out = this.malloc(4, what)
    try {
      this.f64At(buf, n * 3).set(flat)
      this.ok(call(buf, n, out), what)
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  makeCanonicalCurve(
    points: readonly Vec3[],
    knots: readonly number[],
    mults: readonly number[],
    weights: readonly number[] | undefined,
    degree: number,
    form: number,
  ): CurveId {
    const n = points.length
    const flat = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      flat[i * 3] = points[i][0]
      flat[i * 3 + 1] = points[i][1]
      flat[i * 3 + 2] = points[i][2]
    }
    const ptsBuf = this.malloc(n * 3 * 8, 'makeCanonicalCurve')
    const knotsBuf = this.malloc(knots.length * 8, 'makeCanonicalCurve')
    const multsBuf = this.malloc(Math.max(4, mults.length * 4), 'makeCanonicalCurve')
    const wtsBuf = weights ? this.malloc(weights.length * 8, 'makeCanonicalCurve') : 0
    const out = this.malloc(4, 'makeCanonicalCurve')
    try {
      this.f64At(ptsBuf, n * 3).set(flat)
      this.f64At(knotsBuf, knots.length).set(knots)
      if (mults.length > 0) this.u32At(multsBuf, mults.length).set(mults)
      if (weights) this.f64At(wtsBuf, weights.length).set(weights)
      this.ok(
        this.x.smw_make_canonical_curve(
          ptsBuf, n, knotsBuf, knots.length, multsBuf, mults.length,
          wtsBuf, weights ? weights.length : 0, degree, form, out,
        ),
        'smw_make_canonical_curve',
      )
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(ptsBuf)
      this.free(knotsBuf)
      this.free(multsBuf)
      this.free(wtsBuf)
      this.free(out)
    }
  }

  // --- surfaces / face construction ---------------------------------------------

  /** Grid surface from rows*cols points (row-major); returns an owned SurfaceId. */
  surfaceFromPoints(points: readonly Vec3[], rows: number, cols: number): SurfaceId {
    const n = rows * cols
    if (points.length !== n) {
      throw new SmlibError(SmwStatus.ErrBadArg,
        `surfaceFromPoints wants ${n} points (rows*cols), got ${points.length}`)
    }
    const flat = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      flat[i * 3] = points[i][0]
      flat[i * 3 + 1] = points[i][1]
      flat[i * 3 + 2] = points[i][2]
    }
    const buf = this.malloc(n * 3 * 8, 'surfaceFromPoints')
    const out = this.malloc(4, 'surfaceFromPoints')
    try {
      this.f64At(buf, n * 3).set(flat)
      this.ok(this.x.smw_surface_from_points(buf, n, rows, cols, out), 'smw_surface_from_points')
      return this.u32At(out, 1)[0] as SurfaceId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  /**
   * Planar sheet from >= 1 boundary curves. On success owned input curves
   * are CONSUMED (their ids become invalid — the result owns them); brep-
   * owned (borrowed) curves transfer to the result through the curve's
   * owner back-pointer — their slots stay live and the source solid stays
   * intact. On failure all inputs stay live and caller-owned.
   */
  planarFaces(curves: readonly CurveId[]): SolidId {
    const buf = this.malloc(Math.max(4, curves.length * 4), 'planarFaces')
    const out = this.malloc(4, 'planarFaces')
    try {
      if (curves.length > 0) this.u32At(buf, curves.length).set(curves)
      this.ok(this.x.smw_planar_faces(buf, curves.length, out), 'smw_planar_faces')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  // --- sweeps / loft ---------------------------------------------------------------

  /**
   * Sweep the curves along (dx,dy,dz) by `dist`. Negative `dist` folds its
   * sign into the direction. cap=true produces a closed solid.
   */
  linearSweep(curves: readonly CurveId[], dir: Vec3, dist: number, cap = true): SolidId {
    const buf = this.malloc(Math.max(4, curves.length * 4), 'linearSweep')
    const out = this.malloc(4, 'linearSweep')
    try {
      if (curves.length > 0) this.u32At(buf, curves.length).set(curves)
      this.ok(
        this.x.smw_linear_sweep(buf, curves.length, dir[0], dir[1], dir[2], dist,
          cap ? 1 : 0, out),
        'smw_linear_sweep',
      )
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  /** Revolve the curves `angleDeg` around the axis (ax..az) through base (bx..bz). */
  rotationalSweep(
    curves: readonly CurveId[], base: Vec3, axis: Vec3, angleDeg: number, cap = true,
  ): SolidId {
    const buf = this.malloc(Math.max(4, curves.length * 4), 'rotationalSweep')
    const out = this.malloc(4, 'rotationalSweep')
    try {
      if (curves.length > 0) this.u32At(buf, curves.length).set(curves)
      this.ok(
        this.x.smw_rotational_sweep(buf, curves.length, base[0], base[1], base[2],
          axis[0], axis[1], axis[2], angleDeg, cap ? 1 : 0, out),
        'smw_rotational_sweep',
      )
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  /** Loft through N profiles; profile i uses counts[i] consecutive curves from `curves`. */
  loft(profileCounts: readonly number[], curves: readonly CurveId[], degree: number, cap = true): SolidId {
    const countsBuf = this.malloc(Math.max(4, profileCounts.length * 4), 'loft')
    const curvesBuf = this.malloc(Math.max(4, curves.length * 4), 'loft')
    const out = this.malloc(4, 'loft')
    try {
      if (profileCounts.length > 0) this.u32At(countsBuf, profileCounts.length).set(profileCounts)
      if (curves.length > 0) this.u32At(curvesBuf, curves.length).set(curves)
      this.ok(
        this.x.smw_loft(countsBuf, profileCounts.length, curvesBuf, curves.length,
          degree, cap ? 1 : 0, out),
        'smw_loft',
      )
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(countsBuf)
      this.free(curvesBuf)
      this.free(out)
    }
  }

  /**
   * Sweep a coplanar closed profile along an ordered planar path (general
   * "extrude along a curve"). Pure producer — the profile/path curve slots stay
   * live, unlike planarFaces which consumes owned input curves.
   *
   * The kernel always relocates the profile to the path start; `moveProfile`
   * picks the reference point (bbox centre vs first profile point).
   * `capEnds`: 0 none, 1 start, 2 end, 3 both (use 3 for a solid on an open path).
   */
  sweepAlongPlanarPath(
    profile: readonly CurveId[], path: readonly CurveId[], moveProfile = true, capEnds = 3,
  ): SolidId {
    const pBuf = this.malloc(Math.max(4, profile.length * 4), 'sweepAlongPlanarPath')
    const qBuf = this.malloc(Math.max(4, path.length * 4), 'sweepAlongPlanarPath')
    const out = this.malloc(4, 'sweepAlongPlanarPath')
    try {
      if (profile.length > 0) this.u32At(pBuf, profile.length).set(profile)
      if (path.length > 0) this.u32At(qBuf, path.length).set(path)
      this.ok(
        this.x.smw_sweep_planar_path(pBuf, profile.length, qBuf, path.length,
          moveProfile ? 1 : 0, capEnds, out),
        'smw_sweep_planar_path',
      )
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(pBuf)
      this.free(qBuf)
      this.free(out)
    }
  }

  // --- topology ------------------------------------------------------------------

  /** Borrowed face ids of a solid; stable while the solid's topology is unchanged. */
  faces(id: SolidId): FaceId[] {
    let cap = 64
    for (;;) {
      const ids = this.malloc(cap * 4, 'faces')
      const cnt = this.malloc(4, 'faces')
      try {
        const st = this.x.smw_get_faces(id, ids, cap, cnt)
        const n = this.u32At(cnt, 1)[0]
        if (st === SmwStatus.ErrBadArg) {
          if (n <= cap) this.ok(st, 'smw_get_faces')
          cap = n
          continue
        }
        this.ok(st, 'smw_get_faces')
        return Array.from(this.u32At(ids, n), (v) => v as FaceId)
      } finally {
        this.free(ids)
        this.free(cnt)
      }
    }
  }

  /** Borrowed edge ids of a solid; shared with faceLoops edge ids. */
  edges(id: SolidId): EdgeId[] {
    let cap = 128
    for (;;) {
      const ids = this.malloc(cap * 4, 'edges')
      const cnt = this.malloc(4, 'edges')
      try {
        const st = this.x.smw_get_edges(id, ids, cap, cnt)
        const n = this.u32At(cnt, 1)[0]
        if (st === SmwStatus.ErrBadArg) {
          if (n <= cap) this.ok(st, 'smw_get_edges')
          cap = n
          continue
        }
        this.ok(st, 'smw_get_edges')
        return Array.from(this.u32At(ids, n), (v) => v as EdgeId)
      } finally {
        this.free(ids)
        this.free(cnt)
      }
    }
  }

  /** Boundary loops of a face: {numLoops, numOccurrences, counts, edgeIds, orients}. */
  faceLoops(face: FaceId): FaceLoops {
    const needed = this.malloc(4, 'faceLoops')
    try {
      this.ok(this.x.smw_face_loops(face, 0, 0, needed), 'smw_face_loops')
      const words = this.u32At(needed, 1)[0]
      if (words <= 3) {
        const v = this.u32At(needed, 1)
        // numLoops can be 0; re-read header from the real buffer below anyway.
        if (words === 0) return { numLoops: 0, loops: [] }
        void v
      }
      const buf = this.malloc(Math.max(4, words * 4), 'faceLoops')
      try {
        this.ok(this.x.smw_face_loops(face, buf, words, needed), 'smw_face_loops')
        const h = this.u32At(buf, Math.min(3, words))
        const nL = h[0]
        const nO = h[1]
        const v = this.u32At(buf, 3 + nL + 2 * nO)
        const loops: FaceLoop[] = []
        let occ = 0
        let countsBase = 3
        const edgeBase = 3 + nL
        const orientBase = edgeBase + nO
        for (let i = 0; i < nL; i++) {
          const c = v[countsBase + i]
          const edges = Array.from(v.subarray(edgeBase + occ, edgeBase + occ + c),
            (e) => e as EdgeId)
          const forward = Array.from(
            v.subarray(orientBase + occ, orientBase + occ + c),
            (o) => o !== 0,
          )
          loops.push({ edgeCount: c, edges, forward })
          occ += c
        }
        return { numLoops: nL, loops }
      } finally {
        this.free(buf)
      }
    } finally {
      this.free(needed)
    }
  }

  /** The curve of an edge (borrowed from the owner brep), or the curve itself. */
  edgeToCurve(id: EdgeId | CurveId): CurveId {
    const out = this.malloc(4, 'edgeToCurve')
    try {
      this.ok(this.x.smw_edge_to_curve(id, out), 'smw_edge_to_curve')
      return this.u32At(out, 1)[0] as CurveId
    } finally {
      this.free(out)
    }
  }

  // --- operations (pure: new id, input untouched) -----------------------------------

  filletEdges(solid: SolidId, edges: readonly EdgeId[], radius: number): SolidId {
    const buf = this.malloc(Math.max(4, edges.length * 4), 'filletEdges')
    const out = this.malloc(4, 'filletEdges')
    try {
      if (edges.length > 0) this.u32At(buf, edges.length).set(edges)
      this.ok(this.x.smw_fillet_edges(solid, buf, edges.length, radius, out), 'smw_fillet_edges')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  chamferEdges(solid: SolidId, width: number): SolidId {
    const out = this.malloc(4, 'chamferEdges')
    try {
      this.ok(this.x.smw_chamfer_edges(solid, width, out), 'smw_chamfer_edges')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  healSolid(solid: SolidId): SolidId {
    return this.outId1((out) => this.x.smw_heal_solid(solid, out), 'smw_heal_solid')
  }

  /**
   * Plane cut keeping the negative half-space (the side the normal points
   * away from). The result is closed: the facade subtracts a half-space box
   * instead of SmApiCut, which would leave an open shell. A plane entirely
   * on the keep side returns an unchanged copy; entirely on the remove side
   * throws ErrBadArg.
   */
  cutPlane(solid: SolidId, point: Vec3, normal: Vec3): SolidId {
    const out = this.malloc(4, 'cutPlane')
    try {
      this.ok(
        this.x.smw_cut_plane(solid, point[0], point[1], point[2],
          normal[0], normal[1], normal[2], out),
        'smw_cut_plane',
      )
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }

  /** Section curves at the plane; caller owns (and must release) the returned ids. */
  sectionPlane(solid: SolidId, point: Vec3, normal: Vec3): CurveId[] {
    let cap = 16
    for (;;) {
      const ids = this.malloc(Math.max(4, cap * 4), 'sectionPlane')
      const cnt = this.malloc(4, 'sectionPlane')
      try {
        const st = this.x.smw_section_plane(solid, point[0], point[1], point[2],
          normal[0], normal[1], normal[2], ids, cap, cnt)
        const n = this.u32At(cnt, 1)[0]
        if (st === SmwStatus.ErrBadArg) {
          if (n <= cap) this.ok(st, 'smw_section_plane')
          cap = n
          continue
        }
        this.ok(st, 'smw_section_plane')
        return Array.from(this.u32At(ids, n), (v) => v as CurveId)
      } finally {
        this.free(ids)
        this.free(cnt)
      }
    }
  }

  /**
   * Hollow a solid into a thin wall of `thickness`, removing `openings` faces.
   * An empty `openings` produces a closed hollow. Inner-wall faces can lack
   * Reversed marks (an SMLib quirk); follow with unifyNormals.
   */
  shell(solid: SolidId, thickness: number, openings: readonly FaceId[] = []): SolidId {
    const buf = this.malloc(Math.max(4, openings.length * 4), 'shell')
    const out = this.malloc(4, 'shell')
    try {
      if (openings.length > 0) this.u32At(buf, openings.length).set(openings)
      this.ok(this.x.smw_shell(solid, thickness, buf, openings.length, out), 'smw_shell')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  brepCopy(solid: SolidId): SolidId {
    return this.outId1((out) => this.x.smw_brep_copy(solid, out), 'smw_brep_copy')
  }

  /** Fix face orientations; samples <= 0 uses 16. */
  unifyNormals(solid: SolidId, samples = 16): void {
    this.ok(this.x.smw_unify_normals(solid, samples), 'smw_unify_normals')
  }

  /** Stitch faces into a solid. Bumps the owner's topoGen: previously captured face/edge ids go stale. */
  stitchSolid(solid: SolidId): StitchResult {
    const flag = this.malloc(4, 'stitchSolid')
    const stitched = this.malloc(4, 'stitchSolid')
    const vGap = this.malloc(8, 'stitchSolid')
    const eGap = this.malloc(8, 'stitchSolid')
    try {
      this.ok(this.x.smw_stitch_solid(solid, flag, stitched, vGap, eGap), 'smw_stitch_solid')
      return {
        solid: this.u32At(flag, 1)[0] !== 0,
        stitched: this.u32At(stitched, 1)[0],
        vGap: this.f64At(vGap, 1)[0],
        eGap: this.f64At(eGap, 1)[0],
      }
    } finally {
      this.free(flag)
      this.free(stitched)
      this.free(vGap)
      this.free(eGap)
    }
  }

  // --- queries ------------------------------------------------------------------------

  volume(id: SolidId): number {
    const out = this.malloc(8, 'volume')
    try {
      this.ok(this.x.smw_brep_volume(id, out), 'smw_brep_volume')
      return this.f64At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  area(id: SolidId, acc = 1e-4): number {
    const out = this.malloc(8, 'area')
    try {
      this.ok(this.x.smw_brep_area(id, acc, out), 'smw_brep_area')
      return this.f64At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  /** tight=false is the fast tolerance-expanded box; tight=true is exact. */
  bbox(id: SolidId, tight = true): Bbox {
    const out = this.malloc(6 * 8, 'bbox')
    try {
      this.ok(this.x.smw_brep_bbox(id, tight ? 1 : 0, out), 'smw_brep_bbox')
      const v = this.f64At(out, 6)
      return {
        min: [v[0], v[1], v[2]],
        max: [v[3], v[4], v[5]],
      }
    } finally {
      this.free(out)
    }
  }

  faceBBox(face: FaceId, tight = true): Bbox {
    const out = this.malloc(6 * 8, 'faceBBox')
    try {
      this.ok(this.x.smw_face_bbox(face, tight ? 1 : 0, out), 'smw_face_bbox')
      const v = this.f64At(out, 6)
      return {
        min: [v[0], v[1], v[2]],
        max: [v[3], v[4], v[5]],
      }
    } finally {
      this.free(out)
    }
  }

  /** [start, end] of the edge's underlying curve geometry. */
  edgeVertices(edge: EdgeId): [Vec3, Vec3] {
    const out = this.malloc(6 * 8, 'edgeVertices')
    try {
      this.ok(this.x.smw_edge_vertices(edge, out), 'smw_edge_vertices')
      const v = this.f64At(out, 6)
      return [[v[0], v[1], v[2]], [v[3], v[4], v[5]]]
    } finally {
      this.free(out)
    }
  }

  edgeBBox(edge: EdgeId, tight = true): Bbox {
    const out = this.malloc(6 * 8, 'edgeBBox')
    try {
      this.ok(this.x.smw_edge_bbox(edge, tight ? 1 : 0, out), 'smw_edge_bbox')
      const v = this.f64At(out, 6)
      return {
        min: [v[0], v[1], v[2]],
        max: [v[3], v[4], v[5]],
      }
    } finally {
      this.free(out)
    }
  }

  faceUvBounds(face: FaceId): { u: [number, number]; v: [number, number] } {
    const out = this.malloc(4 * 8, 'faceUvBounds')
    try {
      this.ok(this.x.smw_face_uv_bounds(face, out), 'smw_face_uv_bounds')
      const v = this.f64At(out, 4)
      return { u: [v[0], v[1]], v: [v[2], v[3]] }
    } finally {
      this.free(out)
    }
  }

  /** {area, centroid} of a face. */
  faceCentroid(face: FaceId, acc = 1e-4): { area: number; centroid: Vec3 } {
    const out = this.malloc(4 * 8, 'faceCentroid')
    try {
      this.ok(this.x.smw_face_centroid(face, acc, out), 'smw_face_centroid')
      const v = this.f64At(out, 4)
      return { area: v[0], centroid: [v[1], v[2], v[3]] }
    } finally {
      this.free(out)
    }
  }

  /** Face surface kind: 0=plane 1=cylinder 2=cone 3=sphere 4=torus 5=bspline 6=other 7=revolution 8=extrusion 9=offset. */
  surfaceType(face: FaceId): number {
    const out = this.malloc(4, 'surfaceType')
    try {
      this.ok(this.x.smw_surface_type(face, out), 'smw_surface_type')
      return this.u32At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  surfacePoint(face: FaceId, u: number, v: number): Vec3 {
    const out = this.malloc(3 * 8, 'surfacePoint')
    try {
      this.ok(this.x.smw_surface_point(face, u, v, out), 'smw_surface_point')
      const p = this.f64At(out, 3)
      return [p[0], p[1], p[2]]
    } finally {
      this.free(out)
    }
  }

  surfaceNormal(face: FaceId, u: number, v: number): Vec3 {
    const out = this.malloc(3 * 8, 'surfaceNormal')
    try {
      this.ok(this.x.smw_surface_normal(face, u, v, out), 'smw_surface_normal')
      const p = this.f64At(out, 3)
      return [p[0], p[1], p[2]]
    } finally {
      this.free(out)
    }
  }

  massProperties(id: SolidId, opts: MassPropertiesOptions = {}): MassProperties {
    const acc = opts.acc ?? 1e-6
    const density = opts.density ?? 1
    const o = opts.origin ?? [0, 0, 0]
    const out = this.malloc(12 * 8, 'massProperties')
    try {
      this.ok(
        this.x.smw_mass_properties(id, acc, density, o[0], o[1], o[2], out),
        'smw_mass_properties',
      )
      const v = this.f64At(out, 12)
      return {
        area: v[0],
        volume: v[1],
        mass: v[2],
        center: [v[3], v[4], v[5]],
        inertia: { Ixx: v[6], Iyy: v[7], Izz: v[8], Iyz: v[9], Izx: v[10], Ixy: v[11] },
      }
    } finally {
      this.free(out)
    }
  }

  isManifold(id: SolidId): boolean {
    const out = this.malloc(4, 'isManifold')
    try {
      this.ok(this.x.smw_brep_is_manifold(id, out), 'smw_brep_is_manifold')
      return this.u32At(out, 1)[0] !== 0
    } finally {
      this.free(out)
    }
  }

  // --- curve queries (accept edges too; the edge's curve is used) ------------------------

  /** Edge/curve kind: 0=line 1=circle 2=ellipse 3=bspline 4=hyperbola 5=parabola 6=other 7=offset. */
  curveType(id: EdgeId | CurveId): number {
    const out = this.malloc(4, 'curveType')
    try {
      this.ok(this.x.smw_curve_type(id, out), 'smw_curve_type')
      return this.u32At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  curveLength(id: EdgeId | CurveId): number {
    const out = this.malloc(8, 'curveLength')
    try {
      this.ok(this.x.smw_curve_length(id, out), 'smw_curve_length')
      return this.f64At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  curveIsClosed(id: EdgeId | CurveId): boolean {
    const out = this.malloc(4, 'curveIsClosed')
    try {
      this.ok(this.x.smw_curve_is_closed(id, out), 'smw_curve_is_closed')
      return this.u32At(out, 1)[0] !== 0
    } finally {
      this.free(out)
    }
  }

  curvePointAtParam(id: EdgeId | CurveId, t: number): Vec3 {
    const out = this.malloc(3 * 8, 'curvePointAtParam')
    try {
      this.ok(this.x.smw_curve_point_at_param(id, t, out), 'smw_curve_point_at_param')
      const p = this.f64At(out, 3)
      return [p[0], p[1], p[2]]
    } finally {
      this.free(out)
    }
  }

  /** Parametric derivative dP/dt at t — NOT normalized. */
  curveTangent(id: EdgeId | CurveId, t: number): Vec3 {
    const out = this.malloc(3 * 8, 'curveTangent')
    try {
      this.ok(this.x.smw_curve_tangent(id, t, out), 'smw_curve_tangent')
      const p = this.f64At(out, 3)
      return [p[0], p[1], p[2]]
    } finally {
      this.free(out)
    }
  }

  /** [tMin, tMax] of the curve's parametric domain. */
  curveParameters(id: EdgeId | CurveId): [number, number] {
    const out = this.malloc(2 * 8, 'curveParameters')
    try {
      this.ok(this.x.smw_curve_parameters(id, out), 'smw_curve_parameters')
      const v = this.f64At(out, 2)
      return [v[0], v[1]]
    } finally {
      this.free(out)
    }
  }

  // --- mesh (tessellate / wireframe) ---------------------------------------------------

  /** Triangulate; `params` omitted uses kernel defaults (25-degree angles). */
  tessellate(id: SolidId, params?: TessellateParams): MeshId {
    const useParams = params !== undefined
    const pbuf = useParams ? this.malloc(4 * 8, 'tessellate') : 0
    const out = this.malloc(4, 'tessellate')
    try {
      if (useParams) {
        this.f64At(pbuf, 4).set([
          params!.chordHeightTol ?? 0,
          params!.curveAngleTolDeg ?? 0,
          params!.surfaceAngleTolDeg ?? 0,
          params!.maxEdgeLength ?? 0,
        ])
      }
      this.ok(this.x.smw_tessellate(id, pbuf, out), 'smw_tessellate')
      return this.u32At(out, 1)[0] as MeshId
    } finally {
      this.free(pbuf)
      this.free(out)
    }
  }

  /** Edge/vertex wireframe; angleTolDeg <= 0 uses the 5-degree default. */
  wireframe(id: SolidId, angleTolDeg = 0): MeshId {
    const out = this.malloc(4, 'wireframe')
    try {
      this.ok(this.x.smw_wireframe(id, angleTolDeg, out), 'smw_wireframe')
      return this.u32At(out, 1)[0] as MeshId
    } finally {
      this.free(out)
    }
  }

  meshCounts(mesh: MeshId): MeshCounts {
    const out = this.malloc(5 * 4, 'meshCounts')
    try {
      this.ok(this.x.smw_mesh_counts(mesh, out), 'smw_mesh_counts')
      const v = this.u32At(out, 5)
      return {
        primary: v[0],
        secondary: v[1],
        tertiary: v[2],
        variant: v[3],
        triBase: v[4],
      }
    } finally {
      this.free(out)
    }
  }

  /**
   * Copy the tessellate buffers out of wasm memory (they die with
   * meshRelease). Returns null when `mesh` is not a tessellate mesh.
   */
  tessellateData(mesh: MeshId): TessellateData | null {
    const c = this.meshCounts(mesh)
    if (c.variant !== 0) return null
    const V = c.primary
    const T = c.secondary
    const F = c.tertiary
    const positionsPtr = this.x.smw_mesh_positions_ptr(mesh)
    const normalsPtr = this.x.smw_mesh_normals_ptr(mesh)
    const indicesPtr = this.x.smw_mesh_indices_ptr(mesh)
    const groupsPtr = this.x.smw_mesh_groups_ptr(mesh)
    if (positionsPtr === 0 || indicesPtr === 0 || groupsPtr === 0) return null
    return {
      positions: new Float32Array(this.x.memory.buffer, positionsPtr, V * 3).slice(),
      normals: normalsPtr !== 0
        ? new Float32Array(this.x.memory.buffer, normalsPtr, V * 3).slice()
        : new Float32Array(0),
      indices: new Uint32Array(this.x.memory.buffer, indicesPtr, T * 3).slice(),
      groups: new Uint32Array(this.x.memory.buffer, groupsPtr, F * 3).slice(),
    }
  }

  /** Copy the wireframe buffers out; null when `mesh` is not a wireframe mesh. */
  wireframeData(mesh: MeshId): WireframeData | null {
    const c = this.meshCounts(mesh)
    if (c.variant !== 1) return null
    const P = c.primary
    const E = c.secondary
    const pointsPtr = this.x.smw_mesh_wire_points_ptr(mesh)
    const countsPtr = this.x.smw_mesh_wire_counts_ptr(mesh)
    const edgesPtr = this.x.smw_mesh_wire_edges_ptr(mesh)
    if (pointsPtr === 0 || countsPtr === 0 || edgesPtr === 0) return null
    return {
      points: new Float64Array(this.x.memory.buffer, pointsPtr, P * 3).slice(),
      counts: new Uint32Array(this.x.memory.buffer, countsPtr, E).slice(),
      edges: Array.from(new Uint32Array(this.x.memory.buffer, edgesPtr, E),
        (e) => e as EdgeId),
    }
  }

  meshRelease(mesh: MeshId): void {
    this.ok(this.x.smw_mesh_release(mesh), 'smw_mesh_release')
  }

  // --- io --------------------------------------------------------------------------------

  /** STEP (AP203) import; tol <= 0 uses the kernel default 1e-4. */
  importStep(bytes: Uint8Array, tol = 0): SolidId {
    if (bytes.length === 0) {
      throw new SmlibError(SmwStatus.ErrBadArg, 'importStep: empty payload')
    }
    const buf = this.malloc(bytes.length, 'importStep')
    const out = this.malloc(4, 'importStep')
    try {
      this.u8At(buf, bytes.length).set(bytes)
      this.ok(this.x.smw_import_step(buf, bytes.length, tol, out), 'smw_import_step')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  /** STEP export; schema 0 = AP203. Returns the serialized bytes. */
  exportStep(id: SolidId, schema = 0): Uint8Array {
    const needed = this.malloc(4, 'exportStep')
    try {
      this.ok(this.x.smw_export_step(id, schema, 0, 0, needed), 'smw_export_step')
      const n = this.u32At(needed, 1)[0]
      if (n === 0) throw new SmlibError(SmwStatus.ErrInternal, 'exportStep: empty result')
      const buf = this.malloc(n, 'exportStep')
      try {
        this.ok(this.x.smw_export_step(id, schema, buf, n, needed), 'smw_export_step')
        return this.u8At(buf, n).slice()
      } finally {
        this.free(buf)
      }
    } finally {
      this.free(needed)
    }
  }

  /** STL import (binary or ASCII); tol <= 0 uses the kernel default. */
  importStl(bytes: Uint8Array, tol = 0): SolidId {
    if (bytes.length === 0) {
      throw new SmlibError(SmwStatus.ErrBadArg, 'importStl: empty payload')
    }
    const buf = this.malloc(bytes.length, 'importStl')
    const out = this.malloc(4, 'importStl')
    try {
      this.u8At(buf, bytes.length).set(bytes)
      this.ok(this.x.smw_import_stl(buf, bytes.length, tol, out), 'smw_import_stl')
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  /**
   * 2D hidden-line projection of a solid. `frame.direction` points toward the
   * viewer, `frame.xAxis` is screen-right and v = normalize(direction x xAxis).
   * Result curves are pure 2D values; the returned id must be disposed.
   */
  projectHlr(solid: SolidId, frame: ProjectionFrameInput, opts: ProjectProjectionOptions = {}): { id: ProjectionId; result: ProjectedHlrResult } {
    const origin = this.malloc(24, 'projectHlr')
    const dir = this.malloc(24, 'projectHlr')
    const xAxis = this.malloc(24, 'projectHlr')
    const out = this.malloc(4, 'projectHlr')
    try {
      this.f64At(origin, 3).set(frame.origin)
      this.f64At(dir, 3).set(frame.direction)
      this.f64At(xAxis, 3).set(frame.xAxis)
      const tol3d = opts.tol3d ?? 1e-3
      const angTolRad = opts.angTolRad ?? 0.1
      const flags = (opts.displaySeams === false ? 0 : 1) | (opts.displaySmoothEdges === false ? 0 : 2)
      this.ok(this.x.smw_project_hlr(solid, origin, dir, xAxis, tol3d, angTolRad, flags, out), 'smw_project_hlr')
      const id = this.u32At(out, 1)[0] as ProjectionId
      try {
        return { id, result: { curves: this.readProjection(id) } }
      } catch (e) {
        this.tryRelease(id)
        throw e
      }
    } finally {
      this.free(origin); this.free(dir); this.free(xAxis); this.free(out)
    }
  }

  private readProjection(id: ProjectionId): ProjectedCurve[] {
    const counts = this.malloc(8, 'readProjection')
    const outKind = this.malloc(4, 'readProjection')
    const f64 = this.malloc(64, 'readProjection')
    const u32 = this.malloc(20, 'readProjection')
    const f64b = this.malloc(16, 'readProjection')
    try {
      this.ok(this.x.smw_proj_count(id, counts, counts + 4), 'smw_proj_count')
      const nVis = this.u32At(counts, 2)[0]
      const nHid = this.u32At(counts, 2)[1]
      const curves: ProjectedCurve[] = []
      for (const [hiddenFlag, n, visibility] of [[0, nVis, 'visible'], [1, nHid, 'hidden']] as const) {
        for (let i = 0; i < n; i++) {
          this.ok(this.x.smw_proj_curve_type(id, hiddenFlag, i, outKind), 'smw_proj_curve_type')
          const k = this.u32At(outKind, 1)[0]
          if (k === 0) {
            this.ok(this.x.smw_proj_line(id, hiddenFlag, i, f64), 'smw_proj_line')
            const d = this.f64At(f64, 4)
            curves.push({ kind: 'line', visibility, start: [d[0], d[1]], end: [d[2], d[3]] })
          } else if (k === 1) {
            this.ok(this.x.smw_proj_circle(id, hiddenFlag, i, f64), 'smw_proj_circle')
            const d = this.f64At(f64, 5)
            curves.push({ kind: 'circle', visibility, center: [d[0], d[1]], radius: d[2], startAngle: d[3], endAngle: d[4] })
          } else if (k === 2) {
            this.ok(this.x.smw_proj_ellipse(id, hiddenFlag, i, f64), 'smw_proj_ellipse')
            const d = this.f64At(f64, 7)
            curves.push({ kind: 'ellipse', visibility, center: [d[0], d[1]], majorRadius: d[2], minorRadius: d[3], majorAxisAngle: d[4], startParam: d[5], endParam: d[6] })
          } else if (k === 4 || k === 3) {
            this.ok(this.x.smw_proj_bspline_info(id, hiddenFlag, i, u32, f64b), 'smw_proj_bspline_info')
            const info = this.u32At(u32, 5)
            const ff = this.f64At(f64b, 2)
            const degree = info[0], rational = info[1] !== 0, periodic = info[2] !== 0, nPoles = info[3], nKnots = info[4]
            const polesPtr = this.malloc(Math.max(8, nPoles * 16), 'readProjection')
            const knotsPtr = this.malloc(Math.max(8, nKnots * 8), 'readProjection')
            const multsPtr = this.malloc(Math.max(4, nKnots * 4), 'readProjection')
            const weightsPtr = this.malloc(Math.max(8, nPoles * 8), 'readProjection')
            try {
              this.ok(this.x.smw_proj_bspline_poles(id, hiddenFlag, i, polesPtr), 'smw_proj_bspline_poles')
              this.ok(this.x.smw_proj_bspline_knots(id, hiddenFlag, i, knotsPtr, multsPtr), 'smw_proj_bspline_knots')
              const pf = this.f64At(polesPtr, nPoles * 2)
              const poles: [number, number][] = []
              for (let j = 0; j < nPoles; j++) poles.push([pf[2 * j], pf[2 * j + 1]])
              const knots = Array.from(this.f64At(knotsPtr, nKnots))
              const multiplicities = Array.from(this.u32At(multsPtr, nKnots))
              const c: Extract<ProjectedCurve, { kind: 'bspline' }> = {
                kind: 'bspline', visibility, degree, rational, periodic, knots, multiplicities, poles,
                first: ff[0], last: ff[1],
              }
              if (rational) {
                this.ok(this.x.smw_proj_bspline_weights(id, hiddenFlag, i, weightsPtr), 'smw_proj_bspline_weights')
                c.weights = Array.from(this.f64At(weightsPtr, nPoles))
              }
              curves.push(c)
            } finally {
              this.free(polesPtr); this.free(knotsPtr); this.free(multsPtr); this.free(weightsPtr)
            }
          } else if (k === 5 || k === 6) {
            this.ok(this.x.smw_proj_conic(id, hiddenFlag, i, f64), 'smw_proj_conic')
            const d = this.f64At(f64, 7)
            if (k === 5) {
              curves.push({ kind: 'hyperbola', visibility, center: [d[0], d[1]], a: d[2], b: d[3], axisAngle: d[4], startParam: d[5], endParam: d[6] })
            } else {
              curves.push({ kind: 'parabola', visibility, vertex: [d[0], d[1]], focal: d[2], axisAngle: d[3], startParam: d[4], endParam: d[5] })
            }
          }
        }
      }
      return curves
    } finally {
      this.free(counts); this.free(outKind); this.free(f64); this.free(u32); this.free(f64b)
    }
  }

  // --- lifetime ---------------------------------------------------------------------------

  release(id: SolidId | FaceId | EdgeId | MeshId | CurveId | SurfaceId | ProjectionId): void {
    this.ok(this.x.smw_release(id), 'smw_release')
  }

  /** Release without throwing, for scope cleanup and finalizers. */
  tryRelease(id: SolidId | FaceId | EdgeId | MeshId | CurveId | SurfaceId | ProjectionId): boolean {
    return this.x.smw_release(id) === SmwStatus.Ok
  }

  releaseAll(): void {
    this.ok(this.x.smw_release_all(), 'smw_release_all')
  }

  scope(): Scope {
    return new Scope(this)
  }

  /** Generational release: everything allocated at or after the mark. */
  checkpoint(): number {
    const out = this.malloc(4, 'checkpoint')
    try {
      this.ok(this.x.smw_checkpoint(out), 'smw_checkpoint')
      return this.u32At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  releaseSince(mark: number): number {
    const out = this.malloc(4, 'releaseSince')
    try {
      this.ok(this.x.smw_release_since(mark, out), 'smw_release_since')
      return this.u32At(out, 1)[0]
    } finally {
      this.free(out)
    }
  }

  /**
   * Release every live owned slot whose id is not in `keep`. Borrowed
   * sub-shape registrations follow their owners: a kept owner's face/edge
   * ids stay valid (id stability), a released owner's die with it. Returns
   * how many owned slots were released.
   */
  releaseExcept(keep: readonly number[]): number {
    const n = keep.length
    const buf = n > 0 ? this.malloc(n * 4, 'releaseExcept') : 0
    const out = this.malloc(4, 'releaseExcept')
    try {
      if (n > 0) this.u32At(buf, n).set(keep)
      this.ok(this.x.smw_release_except(buf, n, out), 'smw_release_except')
      return this.u32At(out, 1)[0]
    } finally {
      this.free(buf)
      this.free(out)
    }
  }

  // --- observability ----------------------------------------------------------------------

  /**
   * The C++-side kind of an id: 0 when unknown, dead, or swept, otherwise a
   * SmwKind value (1=Solid 2=Face 3=Edge 4=Mesh 5=Curve 6=Surface). Hosts
   * use this to tell owned results they must release from borrowed
   * sub-shape registrations they must not.
   */
  kindOf(id: SolidId | FaceId | EdgeId | MeshId | CurveId | SurfaceId | number): number {
    return this.x.smw_kind_of(id)
  }

  liveCount(kind: keyof typeof SmwKind): number {
    return this.x.smw_live_count(SmwKind[kind])
  }

  stats(): SmlibStats {
    const out = this.malloc(4 * 4, 'stats')
    try {
      this.ok(this.x.smw_stats(out), 'smw_stats')
      const v = this.u32At(out, 4)
      return {
        liveSolids: v[0],
        liveSubshapes: v[1],
        liveMeshes: v[2],
        liveTotal: v[3],
      }
    } finally {
      this.free(out)
    }
  }

  /** One line per live slot ("id=.. kind=.. owner=.. index=.. gen=.."), for leak triage. */
  dumpLeaks(): string {
    const need = this.x.smw_dump_leaks(0, 0)
    if (need <= 0) return ''
    const ptr = this.malloc(need + 1, 'dumpLeaks')
    this.x.smw_dump_leaks(ptr, need + 1)
    const s = new TextDecoder().decode(this.u8At(ptr, need))
    this.free(ptr)
    return s
  }

  /** 0 when native wasm exception handling works on this host. */
  probeEh(): number {
    return this.x.smw_probe_eh()
  }

  // --- shared plumbing ----------------------------------------------------------------------

  private outId1(call: (out: number) => number, what: string): SolidId {
    const out = this.malloc(4, what)
    try {
      this.ok(call(out), what)
      return this.u32At(out, 1)[0] as SolidId
    } finally {
      this.free(out)
    }
  }
}

export { SmwKind, SmwMergeOp, SmwStatus, smwImports } from './raw.js'
export type { SmwRawExports } from './raw.js'
export { loadSmlibWasm } from './loader.js'
export type { SmlibWasmSource } from './loader.js'
