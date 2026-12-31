// The raw C-ABI surface. Nothing here should be used by application code;
// ts/src/index.ts wraps it in branded handles and scopes.
//
// Every constant here mirrors facade/include/smlib_kernel.h. test/abi-parity.mjs
// asserts that they stay in sync, because a silent drift turns every error path
// into the wrong error path.

import { jsEhImportNames } from './js-eh-import-names.js'

export const SmwStatus = {
  Ok: 0,
  ErrNotInitialized: 1,
  ErrBadId: 2,
  ErrWrongKind: 3,
  ErrStaleSubshape: 4,
  ErrOom: 5,
  ErrInternal: 6,
  ErrUseAfterRelease: 7,
  ErrKernel: 8,
  ErrNullOut: 9,
  ErrBadArg: 10,
} as const

export type SmwStatusValue = (typeof SmwStatus)[keyof typeof SmwStatus]

export const SmwStatusName: Record<number, string> = Object.fromEntries(
  Object.entries(SmwStatus).map(([k, v]) => [v, k]),
)

export const SmwKind = {
  Solid: 1,
  Face: 2,
  Edge: 3,
  Mesh: 4,
  Curve: 5,
  Surface: 6,
  Projection: 8,
} as const

export type SmwKindValue = (typeof SmwKind)[keyof typeof SmwKind]

// Boolean op codes for smw_merge_breps (SmCoreTypes.h:295).
export const SmwMergeOp = {
  Union: 1,
  Intersection: 2,
  Difference: 3,
  Merge: 5,
} as const

/**
 * Complete raw export surface of the linked module (91 exports; 85 `smw_*`).
 * Pointer arguments are byte offsets into `memory`; wasm-side null is 0.
 */
export interface SmwRawExports {
  [key: string]: WebAssembly.ExportValue | undefined
  memory: WebAssembly.Memory
  __indirect_function_table?: WebAssembly.Table
  setThrew?: (threw: number, value: number) => void
  _emscripten_stack_restore?: (sp: number) => void
  _emscripten_tempret_set?: (value: number) => void
  emscripten_stack_get_current?: () => number
  __cxa_increment_exception_refcount?: (ptr: number) => void
  __cxa_decrement_exception_refcount?: (ptr: number) => void
  __cxa_free_exception?: (ptr: number) => void
  __cxa_get_exception_ptr?: (ptr: number) => number
  __cxa_can_catch?: (
    caughtType: number,
    thrownType: number,
    adjustedPtrAddr: number,
  ) => boolean
  malloc(bytes: number): number
  free(ptr: number): void
  smw_init(): number
  // --- primitives ----------------------------------------------------------
  smw_make_box(
    x: number, y: number, z: number,
    dx: number, dy: number, dz: number,
    outId: number,
  ): number
  smw_make_sphere(cx: number, cy: number, cz: number, r: number, outId: number): number
  smw_make_cylinder(cx: number, cy: number, cz: number, r: number, h: number, outId: number): number
  smw_make_cone(cx: number, cy: number, cz: number, rb: number, rt: number, h: number, outId: number): number
  smw_make_torus(cx: number, cy: number, cz: number, rmaj: number, rmin: number, outId: number): number
  // --- booleans ------------------------------------------------------------
  smw_fuse(a: number, b: number, outId: number): number
  smw_cut(a: number, b: number, outId: number): number
  smw_common(a: number, b: number, outId: number): number
  smw_merge_breps(ids: number, n: number, op: number, outId: number): number
  // --- transforms (in place; sub-shape ids survive rigid/positive-uniform) --
  smw_translate(id: number, dx: number, dy: number, dz: number): number
  smw_rotate(id: number, refX: number, refY: number, refZ: number,
    axisX: number, axisY: number, axisZ: number, angleDeg: number): number
  smw_scale_by_pt(id: number, refX: number, refY: number, refZ: number,
    sx: number, sy: number, sz: number): number
  /** m: pointer to 12 f64, row-major 3x4 (r | t). */
  smw_transform_matrix(id: number, m: number): number
  // --- io ------------------------------------------------------------------
  /** data: pointer to bytes; tol <= 0 uses the kernel default. */
  smw_import_step(data: number, nBytes: number, tol: number, outId: number): number
  /** schema 0 = AP203. Returns need via outNeeded; call again with cap >= need. */
  smw_export_step(id: number, schema: number, buf: number, cap: number, outNeeded: number): number
  smw_import_stl(data: number, nBytes: number, tol: number, outId: number): number
  // --- curves --------------------------------------------------------------
  smw_make_line_segment(x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number, outId: number): number
  smw_make_circle(cx: number, cy: number, cz: number, r: number, outId: number): number
  smw_make_arc(cx: number, cy: number, cz: number, r: number,
    startAngleDeg: number, endAngleDeg: number, outId: number): number
  smw_make_helix(ox: number, oy: number, oz: number, height: number,
    rStart: number, rEnd: number, turns: number,
    rightHanded: number, tol: number, outId: number): number
  /** pts3: 3n f64; paramType 0=uniform 1=chord 2=centripetal; n >= 4. */
  smw_curve_interp_points(pts3: number, n: number, paramType: number, outId: number): number
  /** pts3: 3n f64; n >= 2. */
  smw_curve_approx_points(pts3: number, n: number, outId: number): number
  smw_make_canonical_curve(
    pts3: number, nPts: number,
    knots: number, nKnots: number,
    mults: number, nMults: number,
    weights: number, nWts: number,
    degree: number, form: number, outId: number,
  ): number
  // --- surfaces / face construction ----------------------------------------
  /** pts3: 3*rows*cols f64, row-major. */
  smw_surface_from_points(pts3: number, n: number, rows: number, cols: number, outId: number): number
  /** Consumes owned curve ids on success; borrowed (brep-owned) curve ids transfer to the result (their slots stay live). */
  smw_planar_faces(curveIds: number, n: number, outId: number): number
  // --- sweeps / loft --------------------------------------------------------
  /** dist < 0 folds the sign into (dx,dy,dz). cap: 1 solid, 0 open. */
  smw_linear_sweep(curveIds: number, n: number,
    dx: number, dy: number, dz: number, dist: number,
    cap: number, outId: number): number
  smw_rotational_sweep(curveIds: number, n: number,
    bx: number, by: number, bz: number,
    ax: number, ay: number, az: number,
    angleDeg: number, cap: number, outId: number): number
  smw_loft(counts: number, nProfiles: number,
    curveIds: number, nCurves: number,
    degree: number, cap: number, outId: number): number
  /** Pure producer: profile/path curve slots stay live. moveProfile: 1 = bbox centre to path start, 0 = first curve point. capEnds: 0|1|2|3. */
  smw_sweep_planar_path(profileIds: number, nProfile: number,
    pathIds: number, nPath: number,
    moveProfile: number, capEnds: number, outId: number): number
  // --- topology ------------------------------------------------------------
  smw_get_faces(solidId: number, outIds: number, capacity: number, outCount: number): number
  smw_get_edges(solidId: number, outIds: number, capacity: number, outCount: number): number
  /** buf layout: {numLoops, numOccurrences, numOccurrences, counts[nL], edgeIds[nO], orients[nO]}; returns need in words. */
  smw_face_loops(faceId: number, buf: number, capWords: number, outNeeded: number): number
  smw_edge_to_curve(edgeOrCurveId: number, outCurveId: number): number
  // --- operations (pure: new id, input untouched) ---------------------------
  smw_fillet_edges(solidId: number, edgeIds: number, n: number, radius: number, outId: number): number
  smw_chamfer_edges(solidId: number, width: number, outId: number): number
  smw_heal_solid(solidId: number, outId: number): number
  /** Keeps the negative half-space; closed result (half-space box + boolean diff). */
  smw_cut_plane(solidId: number, px: number, py: number, pz: number,
    nx: number, ny: number, nz: number, outId: number): number
  /** Caller owns the returned section curve ids. */
  smw_section_plane(solidId: number, px: number, py: number, pz: number,
    nx: number, ny: number, nz: number,
    outCurveIds: number, capacity: number, outCount: number): number
  /** faceIds/n = 0: closed hollow. Kernel wants -thickness (facade negates). */
  smw_shell(solidId: number, thickness: number, faceIds: number, n: number, outId: number): number
  smw_brep_copy(solidId: number, outId: number): number
  smw_unify_normals(solidId: number, samples: number): number
  /** Bumps the owner's topoGen (sub-shape ids become ErrStaleSubshape). */
  smw_stitch_solid(solidId: number, outSolidFlag: number, outStitched: number,
    outVGap: number, outEGap: number): number
  // --- queries --------------------------------------------------------------
  smw_brep_volume(id: number, outVolume: number): number
  smw_brep_area(solidId: number, acc: number, outArea: number): number
  smw_brep_bbox(id: number, tight: number, out6: number): number
  smw_face_bbox(faceId: number, tight: number, out6: number): number
  smw_edge_vertices(edgeId: number, out6: number): number
  smw_edge_bbox(edgeId: number, tight: number, out6: number): number
  smw_face_uv_bounds(faceId: number, out4: number): number
  /** out4: {area, cx, cy, cz}. */
  smw_face_centroid(faceId: number, acc: number, out4: number): number
  smw_surface_type(faceId: number, outType: number): number
  smw_surface_point(faceId: number, u: number, v: number, out3: number): number
  smw_surface_normal(faceId: number, u: number, v: number, out3: number): number
  /** out12: {area, volume, mass, cx, cy, cz, Ixx, Iyy, Izz, Iyz, Izx, Ixy}. */
  smw_mass_properties(solidId: number, acc: number, density: number,
    ox: number, oy: number, oz: number, out12: number): number
  smw_brep_is_manifold(solidId: number, outFlag: number): number
  smw_curve_type(edgeOrCurveId: number, outType: number): number
  smw_curve_length(edgeOrCurveId: number, outLength: number): number
  smw_project_hlr(solidId: number, origin3: number, viewDir3: number, xAxis3: number, tol3d: number, angTolRad: number, flags: number, outId: number): number
  smw_proj_count(resultId: number, outVisible: number, outHidden: number): number
  smw_proj_curve_type(resultId: number, hiddenFlag: number, index: number, outKind: number): number
  smw_proj_line(resultId: number, hiddenFlag: number, index: number, out4: number): number
  smw_proj_circle(resultId: number, hiddenFlag: number, index: number, out5: number): number
  smw_proj_ellipse(resultId: number, hiddenFlag: number, index: number, out7: number): number
  smw_proj_conic(resultId: number, hiddenFlag: number, index: number, out7: number): number
  smw_proj_bspline_info(resultId: number, hiddenFlag: number, index: number, outU32: number, outF64: number): number
  smw_proj_bspline_poles(resultId: number, hiddenFlag: number, index: number, out2n: number): number
  smw_proj_bspline_weights(resultId: number, hiddenFlag: number, index: number, outN: number): number
  smw_proj_bspline_knots(resultId: number, hiddenFlag: number, index: number, outKnots: number, outMults: number): number
  smw_curve_is_closed(edgeOrCurveId: number, outFlag: number): number
  smw_curve_point_at_param(edgeOrCurveId: number, t: number, out3: number): number
  /** Parametric derivative dP/dt, NOT normalized. */
  smw_curve_tangent(edgeOrCurveId: number, t: number, out3: number): number
  smw_curve_parameters(edgeOrCurveId: number, out2: number): number
  // --- mesh (tessellate variant 0 / wireframe variant 1) ---------------------
  /** params: 4 f64 {chordHeightTol, curveAngleTolDeg, surfaceAngleTolDeg, maxEdgeLength}; 0 for defaults. */
  smw_tessellate(solidId: number, params: number, outMeshId: number): number
  /** angleTolDeg <= 0 uses 5 degrees. */
  smw_wireframe(solidId: number, angleTolDeg: number, outMeshId: number): number
  /** out5: {V, T, F, variant, triBase|0}. */
  smw_mesh_counts(meshId: number, out5: number): number
  smw_mesh_positions_ptr(meshId: number): number
  smw_mesh_normals_ptr(meshId: number): number
  smw_mesh_indices_ptr(meshId: number): number
  smw_mesh_groups_ptr(meshId: number): number
  smw_mesh_wire_points_ptr(meshId: number): number
  smw_mesh_wire_counts_ptr(meshId: number): number
  smw_mesh_wire_edges_ptr(meshId: number): number
  smw_mesh_release(meshId: number): number
  // --- lifetime / observability ----------------------------------------------
  smw_release(id: number): number
  smw_release_all(): number
  smw_checkpoint(outMark: number): number
  smw_release_since(mark: number, outReleased: number): number
  /** 0 when unknown/dead/swept; else the SmwKind value. */
  smw_kind_of(id: number): number
  /** Release live owned slots not in keepIds (u32 array); returns count. */
  smw_release_except(keepIds: number, nKeep: number, outReleased: number): number
  smw_live_count(kind: number): number
  smw_stats(out4: number): number
  smw_last_status(): number
  smw_last_sm_status(): number
  smw_last_message(buf: number, cap: number): number
  /** One line per live slot, for leak triage; need protocol like last_message. */
  smw_dump_leaks(buf: number, cap: number): number
  smw_probe_eh(): number
}

// Two linked EH shapes share the same C-ABI:
//   - native wasm EH: only WASI leftovers and two emscripten hooks.
//   - JS EH (WeChat/iOS): no wasm `tag` section, but emscripten emits indirect-call
//     `env.invoke_*` wrappers plus a small C++ ABI surface. Native modules ignore
//     extra supplied imports, so one superset object can instantiate either shape.
//
// The JS-EH runtime below is a faithful port of emscripten's own glue
// (emscripten/src/lib/libexceptions.js for this exact emcc version, plus the
// generated invoke wrappers). It is protocol-critical, not an approximation:
//
//   __cxa_throw        initializes the 24-byte __cxa_exception header
//                      (adjustedPtr, type, destructor) ahead of the thrown
//                      object, bumps the refcount, and throws the raw pointer
//                      as a JS number.
//   invoke_*           the ONLY catch point. On a thrown number it restores the
//                      saved emscripten stack pointer, records "threw" via the
//                      wasm export setThrew(1, 0), and returns 0 so the wasm
//                      landing pad can dispatch. Non-numbers (real JS errors,
//                      wasm traps) are rethrown untouched.
//   __cxa_find_matching_catch_N   returns the thrown pointer and publishes the
//                      matched clause type through setTempRet0 (wasm export
//                      _emscripten_tempret_set); the landing pad reads it back
//                      and compares against llvm_eh_typeid_for(clauseType)
//                      (identity). Type matching goes through the wasm export
//                      __cxa_can_catch (C++ RTTI) which also writes the
//                      adjusted pointer for base-class catches.
//
// Cut any of these and every C++ exception escapes the module as a raw number
// (test/js-eh-smoke.mjs pins the round-trip with smw_probe_eh).
let runtimeExports: SmwRawExports | null = null
let exceptionLast = 0
const exceptionCaught: ExceptionInfo[] = []
let uncaughtExceptionCount = 0

// sizeof(__cxa_exception) for the wasm32 target: the header emscripten's
// __cxa_allocate_exception (compiled into the wasm) prepends to each thrown
// object. Field offsets (from libexceptions.js):
//   +0 refcount, +4 type, +8 destructor, +12 caught(i8), +13 rethrown(i8),
//   +16 adjustedPtr.
const CXA_EXCEPTION_SIZE = 24

export class ExceptionInfo {
  readonly excPtr: number
  readonly ptr: number

  constructor(excPtr: number) {
    this.excPtr = excPtr
    this.ptr = excPtr - CXA_EXCEPTION_SIZE
  }

  set_type(type: number): void {
    heapU32()[(this.ptr + 4) >>> 2] = type
  }

  get_type(): number {
    return heapU32()[(this.ptr + 4) >>> 2]
  }

  set_destructor(destructor: number): void {
    heapU32()[(this.ptr + 8) >>> 2] = destructor
  }

  set_caught(caught: boolean): void {
    heapU8()[this.ptr + 12] = caught ? 1 : 0
  }

  get_caught(): boolean {
    return heapU8()[this.ptr + 12] !== 0
  }

  set_rethrown(rethrown: boolean): void {
    heapU8()[this.ptr + 13] = rethrown ? 1 : 0
  }

  get_rethrown(): boolean {
    return heapU8()[this.ptr + 13] !== 0
  }

  init(type: number, destructor: number): void {
    this.set_adjusted_ptr(0)
    this.set_type(type)
    this.set_destructor(destructor)
  }

  set_adjusted_ptr(adjustedPtr: number): void {
    heapU32()[(this.ptr + 16) >>> 2] = adjustedPtr
  }

  get_adjusted_ptr(): number {
    return heapU32()[(this.ptr + 16) >>> 2]
  }
}

// Heap views are re-derived whenever memory.grow detaches the buffer; identity
// check against the live buffer keeps them current without host cooperation.
let heapBuffer: ArrayBufferLike | null = null
let cachedU8: Uint8Array | null = null
let cachedU32: Uint32Array | null = null

function heapU8(): Uint8Array {
  const mem = runtimeExports?.memory
  if (!mem) throw new Error('smlib runtime: memory not bound (bindSmlibRuntime missing)')
  if (cachedU8 === null || heapBuffer !== mem.buffer) {
    heapBuffer = mem.buffer
    cachedU8 = new Uint8Array(heapBuffer)
    cachedU32 = new Uint32Array(heapBuffer)
  }
  return cachedU8
}

function heapU32(): Uint32Array {
  const mem = runtimeExports?.memory
  if (!mem) throw new Error('smlib runtime: memory not bound (bindSmlibRuntime missing)')
  if (cachedU32 === null || heapBuffer !== mem.buffer) {
    heapBuffer = mem.buffer
    cachedU8 = new Uint8Array(heapBuffer)
    cachedU32 = new Uint32Array(heapBuffer)
  }
  return cachedU32
}

export function bindSmlibRuntime(exports: SmwRawExports): void {
  runtimeExports = exports
  exceptionLast = 0
  exceptionCaught.length = 0
  uncaughtExceptionCount = 0
  heapBuffer = null
  cachedU8 = null
  cachedU32 = null
}

function setTempRet0(value: number): void {
  runtimeExports?._emscripten_tempret_set?.(value)
}

function findMatchingCatch(args: number[]): number {
  const thrown = exceptionLast
  if (!thrown) {
    setTempRet0(0)
    return 0
  }
  const info = new ExceptionInfo(thrown)
  info.set_adjusted_ptr(thrown)
  const thrownType = info.get_type()
  if (!thrownType) {
    setTempRet0(0)
    return thrown
  }
  for (const caughtType of args) {
    if (caughtType === 0 || caughtType === thrownType) break
    const canCatch = runtimeExports?.__cxa_can_catch
    if (canCatch?.(caughtType, thrownType, info.ptr + 16)) {
      setTempRet0(caughtType)
      return thrown
    }
  }
  setTempRet0(thrownType)
  return thrown
}

function makeInvoke(name: string): (...args: unknown[]) => unknown {
  return (...args: unknown[]) => {
    const rt = runtimeExports
    const table = rt?.__indirect_function_table
    const fn = table?.get?.(args[0] as number)
    if (typeof fn !== 'function') {
      throw new Error(`smlib invoke ${name}: missing table slot ${String(args[0])}`)
    }
    // Save the emscripten stack pointer BEFORE the call: when a C++ exception
    // unwinds, the wasm frames never run epilogues, so __stack_pointer is left
    // at the deepest frame until we restore it here.
    const sp = rt?.emscripten_stack_get_current?.()
    try {
      return fn(...args.slice(1))
    } catch (exception) {
      if (typeof sp === 'number' && rt?._emscripten_stack_restore) {
        rt._emscripten_stack_restore(sp)
      }
      // Only a raw thrown pointer (a JS number) is a C++ exception in flight.
      // Anything else (Error, wasm trap, string) is a real host failure:
      // swallow it here and the landing pad would dispatch a catch against a
      // stale/absent exception, corrupting refcounts and memory.
      if (exception !== (exception as number) + 0) throw exception
      rt?.setThrew?.(1, 0)
      return undefined
    }
  }
}

function cxaStub(name: string): (...args: unknown[]) => unknown {
  switch (name) {
    case '__cxa_throw':
      return (ptr: unknown, type: unknown, destructor: unknown) => {
        const p = ptr as number
        const info = new ExceptionInfo(p)
        info.init(type as number, destructor as number)
        runtimeExports?.__cxa_increment_exception_refcount?.(p)
        exceptionLast = p
        uncaughtExceptionCount++
        throw exceptionLast
      }
    case '__cxa_rethrow':
      return () => {
        const info = exceptionCaught.pop()
        if (!info) {
          throw new Error('smlib __cxa_rethrow: no exception to rethrow')
        }
        const ptr = info.excPtr
        if (!info.get_rethrown()) {
          exceptionCaught.push(info)
          info.set_rethrown(true)
          info.set_caught(false)
          uncaughtExceptionCount++
        }
        runtimeExports?.__cxa_increment_exception_refcount?.(ptr)
        exceptionLast = ptr
        throw exceptionLast
      }
    case '__cxa_begin_catch':
      return (ptr: unknown) => {
        const p = ptr as number
        const info = new ExceptionInfo(p)
        if (!info.get_caught()) {
          info.set_caught(true)
          uncaughtExceptionCount = Math.max(0, uncaughtExceptionCount - 1)
        }
        info.set_rethrown(false)
        exceptionCaught.push(info)
        const getPtr = runtimeExports?.__cxa_get_exception_ptr
        return typeof getPtr === 'function' ? getPtr(p) : p
      }
    case '__cxa_end_catch':
      return () => {
        runtimeExports?.setThrew?.(0, 0)
        const info = exceptionCaught.pop()
        if (info) runtimeExports?.__cxa_decrement_exception_refcount?.(info.excPtr)
        exceptionLast = 0
      }
    case '__cxa_uncaught_exceptions':
      return () => uncaughtExceptionCount
    case '__cxa_find_matching_catch_2':
      return () => findMatchingCatch([])
    case '__cxa_find_matching_catch_3':
      return (arg0: unknown) => findMatchingCatch([arg0 as number])
    case '__cxa_find_matching_catch_5':
      return (arg0: unknown, arg1: unknown, arg2: unknown) =>
        findMatchingCatch([arg0 as number, arg1 as number, arg2 as number])
    case 'llvm_eh_typeid_for':
      return (type: unknown) => type
    case '__resumeException':
      return (ptr: unknown) => {
        const p = ptr as number
        if (!exceptionLast) exceptionLast = p
        throw exceptionLast
      }
    default:
      return () => 0
  }
}

type ImportEnv = Record<string, WebAssembly.ImportValue>

export function smwImports(): WebAssembly.Imports {
  const noop = () => 0
  const env: ImportEnv = {
    __syscall_dup3: noop,
    emscripten_notify_memory_growth: () => {},
  }
  for (const name of jsEhImportNames) {
    env[name] = name.startsWith('invoke_') ? makeInvoke(name) : cxaStub(name)
  }
  return {
    wasi_snapshot_preview1: {
      clock_time_get: noop,
      environ_get: noop,
      environ_sizes_get: noop,
      fd_close: noop,
      fd_read: noop,
      fd_seek: noop,
      fd_write: noop,
      proc_exit: noop,
    },
    env,
  }
}

export function createSmlibModuleImports(module: WebAssembly.Module): WebAssembly.Imports {
  const base = smwImports()
  const env: ImportEnv = { ...(base.env as ImportEnv) }
  for (const item of WebAssembly.Module.imports(module)) {
    if (item.module !== 'env' || typeof env[item.name] === 'function') continue
    env[item.name] = item.name.startsWith('invoke_')
      ? makeInvoke(item.name)
      : cxaStub(item.name)
  }
  return { ...base, env }
}
