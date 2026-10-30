// The raw C-ABI surface. Nothing here should be used by application code;
// ts/src/index.ts wraps it in branded handles and scopes.
//
// Every constant here mirrors facade/include/smlib_kernel.h. test/abi-parity.mjs
// asserts that they stay in sync, because a silent drift turns every error path
// into the wrong error path.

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
 * Complete raw export surface of the linked module (89 exports; 83 `smw_*`).
 * Pointer arguments are byte offsets into `memory`; wasm-side null is 0.
 */
export interface SmwRawExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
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
  /** Consumes owned curve ids on success (they become result-owned edges). */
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
  smw_live_count(kind: number): number
  smw_stats(out4: number): number
  smw_last_status(): number
  smw_last_sm_status(): number
  smw_last_message(buf: number, cap: number): number
  /** One line per live slot, for leak triage; need protocol like last_message. */
  smw_dump_leaks(buf: number, cap: number): number
  smw_probe_eh(): number
}

// What the linked module still needs from its host. After the switch to native
// wasm EH this is 6 WASI calls and 2 emscripten runtime hooks, all libc
// leftovers that only fire on IO, abort, or memory growth. The shipped module
// previously imported 255 things, 237 of which were `env.invoke_*` exception
// shims whose behaviour on device was never verified.
export function smwImports(): WebAssembly.Imports {
  const noop = () => 0
  return {
    wasi_snapshot_preview1: {
      clock_time_get: noop,
      fd_close: noop,
      fd_read: noop,
      fd_seek: noop,
      fd_write: noop,
      proc_exit: noop,
    },
    env: {
      __syscall_dup3: noop,
      emscripten_notify_memory_growth: () => {},
    },
  }
}
