#!/usr/bin/env node
// P2: solid-wide queries and value-semantics ops -- brep_copy, brep_area,
// mass_properties, brep_is_manifold, fillet/chamfer/heal/cut/shell (pure: the
// original is untouched and not generation-bumped), unify_normals (in place,
// no bump) and stitch_solid LAST (it rewrites the owner's topology and must
// invalidate captured sub-shapes).
//
// Run: node test/p2-ops.mjs [--wasm <path>]
import { loadWasm, harness, Status, Kind } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

expectOk('smw_init', x.smw_init())

const idBuf = (ids) => {
  const p = t.allocU32(ids.length)
  t.u32().set(ids, p >>> 2)
  return p
}

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)
const faces = t.getFaces(box)
const edges = t.getEdges(box)

// --- brep_copy ----------------------------------------------------------------------

{
  const copy = t.make(x.smw_brep_copy, box)
  t.check('brep_copy: live Solid == 2 (box + copy)',
    x.smw_live_count(Kind.Solid) === 2, `live=${x.smw_live_count(Kind.Solid)}`)
  t.check('brep_copy preserves volume 6000',
    near(t.volume(copy), 6000, 1e-6), `V=${t.volume(copy)}`)
  t.check('brep_copy preserves the bbox',
    t.bbox(copy).every((v, i) => near(v, [0, 0, 0, 10, 20, 30][i], 1e-9)),
    `[${t.bbox(copy)}]`)
  expectOk('release(copy) returns Ok', x.smw_release(copy))
  expectFail('volume on the released copy -> ErrBadId',
    x.smw_brep_volume(copy, t.allocF64(1)), Status.ErrBadId)
  expectFail('brep_copy on unknown id -> ErrBadId',
    x.smw_brep_copy(999999, t.allocU32(1)), Status.ErrBadId)
  expectFail('brep_copy on a face id -> ErrWrongKind',
    x.smw_brep_copy(faces[0], t.allocU32(1)), Status.ErrWrongKind)
  expectFail('brep_copy with null outId -> ErrNullOut',
    x.smw_brep_copy(box, 0), Status.ErrNullOut)
}

// --- brep_area ----------------------------------------------------------------------

{
  const p = t.allocF64(1)
  expectOk('brep_area returns Ok', x.smw_brep_area(box, 1e-4, p))
  t.check('box surface area == 2200',
    near(t.readF64(p), 2200, 2.2), `area=${t.readF64(p)}`)
  t.free(p)
  expectFail('brep_area on unknown id -> ErrBadId',
    x.smw_brep_area(999999, 1e-4, t.allocF64(1)), Status.ErrBadId)
  expectFail('brep_area on a face id -> ErrWrongKind',
    x.smw_brep_area(faces[0], 1e-4, t.allocF64(1)), Status.ErrWrongKind)
  expectFail('brep_area with null out -> ErrNullOut',
    x.smw_brep_area(box, 1e-4, 0), Status.ErrNullOut)
}

// --- mass_properties ----------------------------------------------------------------

{
  const p = t.allocF64(12)
  expectOk('mass_properties returns Ok',
    x.smw_mass_properties(box, 1e-4, 2.0, 0, 0, 0, p))
  const m = Array.from(t.f64().subarray(p >>> 3, (p >>> 3) + 12))
  t.check('mass_properties: area 2200 / volume 6000 / mass 12000',
    near(m[0], 2200, 2.2) && near(m[1], 6000, 6) && near(m[2], 12000, 12),
    `area=${m[0]} V=${m[1]} mass=${m[2]}`)
  t.check('mass_properties: centroid == (5, 10, 15)',
    near(m[3], 5, 0.05) && near(m[4], 10, 0.05) && near(m[5], 15, 0.05),
    `[${m[3]}, ${m[4]}, ${m[5]}]`)
  // Analytic box inertia about the origin, density 2 (mass 12000):
  // Ixx = m*((dy^2+dz^2)/12 + cy^2+cz^2) = 5.2e6, Iyy = 4.0e6, Izz = 2.0e6.
  t.check('mass_properties: Ixx 5.2e6 / Iyy 4.0e6 / Izz 2.0e6 about origin',
    near(m[6], 5.2e6, 5.2e4) && near(m[7], 4.0e6, 4.0e4) &&
    near(m[8], 2.0e6, 2.0e4), `Ixx=${m[6]} Iyy=${m[7]} Izz=${m[8]}`)
  // Products about the origin: Iyz = m*cy*cz = 1.8e6, Izx = 0.9e6, Ixy = 0.6e6.
  t.check('mass_properties: Iyz 1.8e6 / Izx 0.9e6 / Ixy 0.6e6',
    near(m[9], 1.8e6, 1.8e4) && near(m[10], 0.9e6, 9e3) &&
    near(m[11], 0.6e6, 6e3), `Iyz=${m[9]} Izx=${m[10]} Ixy=${m[11]}`)
  t.free(p)

  expectFail('mass_properties on unknown id -> ErrBadId',
    x.smw_mass_properties(999999, 1e-4, 2, 0, 0, 0, t.allocF64(12)),
    Status.ErrBadId)
  expectFail('mass_properties on a face id -> ErrWrongKind',
    x.smw_mass_properties(faces[0], 1e-4, 2, 0, 0, 0, t.allocF64(12)),
    Status.ErrWrongKind)
  expectFail('mass_properties with null out12 -> ErrNullOut',
    x.smw_mass_properties(box, 1e-4, 2, 0, 0, 0, 0), Status.ErrNullOut)
  expectFail('mass_properties with density 0 -> ErrKernel',
    x.smw_mass_properties(box, 1e-4, 0, 0, 0, 0, t.allocF64(12)),
    Status.ErrKernel)
}

// --- brep_is_manifold ---------------------------------------------------------------

{
  const p = t.allocU32(1)
  expectOk('brep_is_manifold returns Ok', x.smw_brep_is_manifold(box, p))
  t.check('box is a manifold solid', t.readU32(p) === 1)
  t.free(p)
  expectFail('brep_is_manifold on unknown id -> ErrBadId',
    x.smw_brep_is_manifold(999999, t.allocU32(1)), Status.ErrBadId)
  expectFail('brep_is_manifold on a face id -> ErrWrongKind',
    x.smw_brep_is_manifold(faces[0], t.allocU32(1)), Status.ErrWrongKind)
  expectFail('brep_is_manifold with null outFlag -> ErrNullOut',
    x.smw_brep_is_manifold(box, 0), Status.ErrNullOut)
}

// --- fillet_edges -------------------------------------------------------------------

{
  const filleted = t.make(x.smw_fillet_edges, box, idBuf(edges), 12, 1.0)
  const V = t.volume(filleted)
  t.check('fillet r=1 on all 12 edges: V in 5900..5990 (~5949)',
    V > 5900 && V < 5990, `V=${V}`)
  t.check('fillet left the original untouched (V still 6000)',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)
  // Pure op: no generation bump, so the original's captured edges stay live.
  expectOk('edge_vertices(original edge) still Ok after fillet',
    x.smw_edge_vertices(edges[0], t.allocF64(6)))

  const other = t.make(x.smw_make_box, 0, 0, 0, 5, 5, 5)
  const otherEdges = t.getEdges(other)
  expectFail('fillet with an edge from another solid -> ErrBadArg',
    x.smw_fillet_edges(box, idBuf(otherEdges), 1, 1.0, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('fillet with unknown edge -> ErrBadId',
    x.smw_fillet_edges(box, idBuf([999999]), 1, 1.0, t.allocU32(1)),
    Status.ErrBadId)
  expectFail('fillet with a face id in the edge list -> ErrWrongKind',
    x.smw_fillet_edges(box, idBuf([faces[0]]), 1, 1.0, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('fillet with null edge ids -> ErrBadArg',
    x.smw_fillet_edges(box, 0, 12, 1.0, t.allocU32(1)), Status.ErrBadArg)
  expectFail('fillet with n=0 -> ErrBadArg',
    x.smw_fillet_edges(box, idBuf(edges), 0, 1.0, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('fillet on unknown solid -> ErrBadId',
    x.smw_fillet_edges(999999, idBuf(edges), 1, 1.0, t.allocU32(1)),
    Status.ErrBadId)
  expectFail('fillet on a face id -> ErrWrongKind',
    x.smw_fillet_edges(faces[0], idBuf(edges), 1, 1.0, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('fillet with null outId -> ErrNullOut',
    x.smw_fillet_edges(box, idBuf(edges), 12, 1.0, 0), Status.ErrNullOut)
}

// --- chamfer_edges ------------------------------------------------------------------

{
  const chamfered = t.make(x.smw_chamfer_edges, box, 1.0)
  const V = t.volume(chamfered)
  t.check('chamfer width 1: V in 5800..5990 (bounded material removal)',
    V > 5800 && V < 5990, `V=${V}`)
  t.check('chamfer left the original untouched (V still 6000)',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)
  expectFail('chamfer on unknown id -> ErrBadId',
    x.smw_chamfer_edges(999999, 1.0, t.allocU32(1)), Status.ErrBadId)
  expectFail('chamfer on a face id -> ErrWrongKind',
    x.smw_chamfer_edges(faces[0], 1.0, t.allocU32(1)), Status.ErrWrongKind)
  expectFail('chamfer with null outId -> ErrNullOut',
    x.smw_chamfer_edges(box, 1.0, 0), Status.ErrNullOut)
}

// --- heal_solid ---------------------------------------------------------------------

{
  const healed = t.make(x.smw_heal_solid, box)
  t.check('heal of a clean box preserves volume 6000',
    near(t.volume(healed), 6000, 1), `V=${t.volume(healed)}`)
  t.check('heal left the original untouched (V still 6000)',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)
  expectFail('heal on unknown id -> ErrBadId',
    x.smw_heal_solid(999999, t.allocU32(1)), Status.ErrBadId)
  expectFail('heal on a face id -> ErrWrongKind',
    x.smw_heal_solid(faces[0], t.allocU32(1)), Status.ErrWrongKind)
  expectFail('heal with null outId -> ErrNullOut',
    x.smw_heal_solid(box, 0), Status.ErrNullOut)
}

// --- cut_plane ----------------------------------------------------------------------

{
  const cut = t.make(x.smw_cut_plane, box, 0, 0, 10, 0, 0, 1)
  t.check('cut at z=10 keeps the negative half-space (V 2000)',
    near(t.volume(cut), 2000, 1), `V=${t.volume(cut)}`)
  t.check('cut bbox is [0,0,0, 10,20,10]',
    t.bbox(cut).every((v, i) => near(v, [0, 0, 0, 10, 20, 10][i], 1e-3)),
    `[${t.bbox(cut)}]`)
  const manP = t.allocU32(1)
  expectOk('cut result manifold check returns Ok', x.smw_brep_is_manifold(cut, manP))
  t.check('cut result is a closed manifold solid (boolean-capped, not an open shell)',
    t.readU32(manP) === 1, `manifold=${t.readU32(manP)}`)
  t.free(manP)
  t.check('cut result has 6 faces (5 clipped + cap) and area 1000',
    t.getFaces(cut).length === 6 && near(t.area(cut), 1000, 1),
    `faces=${t.getFaces(cut).length} area=${t.area(cut)}`)
  t.check('cut left the original untouched (V still 6000)',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)

  const miss = t.make(x.smw_cut_plane, box, 0, 0, 40, 0, 0, 1)
  t.check('plane entirely on the keep side returns an unchanged copy (V 6000)',
    near(t.volume(miss), 6000, 1), `V=${t.volume(miss)}`)
  t.check('plane entirely on the keep side still returns a fresh id',
    miss !== box, `id=${miss}`)
  expectFail('plane entirely on the remove side (nothing kept) -> ErrBadArg',
    x.smw_cut_plane(box, 0, 0, -5, 0, 0, 1, t.allocU32(1)), Status.ErrBadArg)

  expectFail('cut_plane with zero normal -> ErrBadArg',
    x.smw_cut_plane(box, 0, 0, 10, 0, 0, 0, t.allocU32(1)), Status.ErrBadArg)
  expectFail('cut_plane: zero normal wins over unknown id -> ErrBadArg',
    x.smw_cut_plane(999999, 0, 0, 10, 0, 0, 0, t.allocU32(1)), Status.ErrBadArg)
  expectFail('cut_plane on unknown id -> ErrBadId',
    x.smw_cut_plane(999999, 0, 0, 10, 0, 0, 1, t.allocU32(1)), Status.ErrBadId)
  expectFail('cut_plane on a face id -> ErrWrongKind',
    x.smw_cut_plane(faces[0], 0, 0, 10, 0, 0, 1, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('cut_plane with null outId -> ErrNullOut',
    x.smw_cut_plane(box, 0, 0, 10, 0, 0, 1, 0), Status.ErrNullOut)
}

// --- shell --------------------------------------------------------------------------

{
  const top = faces.find((f) => {
    const b = t.faceBbox(f)
    return near(b[2], 30, 1e-9) && near(b[5], 30, 1e-9)
  })
  t.check('found the top face for shelling', top !== undefined)

  const shelled = t.make(x.smw_shell, box, 1.0, idBuf([top]), 1)
  const V = t.volume(shelled)
  // Analytic: 6000 - 8*18*29 == 1824.
  t.check('shell thickness 1 open at the top: V in 1700..1950 (~1824)',
    V > 1700 && V < 1950, `V=${V}`)
  t.check('shell left the original untouched (V still 6000)',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)

  // No faces removed: fully closed hollow. Analytic: 6000 - 8*18*28 == 1968.
  const hollow = t.make(x.smw_shell, box, 1.0, 0, 0)
  const HV = t.volume(hollow)
  t.check('closed hollow: V in 1500..2500 (~1968)',
    HV > 1500 && HV < 2500, `V=${HV}`)

  const otherBox = t.make(x.smw_make_box, 0, 0, 0, 5, 5, 5)
  const otherFace = t.getFaces(otherBox)[0]
  expectFail('shell with a face from another solid -> ErrBadArg',
    x.smw_shell(box, 1.0, idBuf([otherFace]), 1, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('shell with unknown face -> ErrBadId',
    x.smw_shell(box, 1.0, idBuf([999999]), 1, t.allocU32(1)), Status.ErrBadId)
  expectFail('shell with an edge id as face -> ErrWrongKind',
    x.smw_shell(box, 1.0, idBuf([edges[0]]), 1, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('shell with n>0 and null faceIds -> ErrBadArg',
    x.smw_shell(box, 1.0, 0, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('shell on unknown id -> ErrBadId',
    x.smw_shell(999999, 1.0, 0, 0, t.allocU32(1)), Status.ErrBadId)
  expectFail('shell on a face id -> ErrWrongKind',
    x.smw_shell(faces[0], 1.0, 0, 0, t.allocU32(1)), Status.ErrWrongKind)
  expectFail('shell with null outId -> ErrNullOut',
    x.smw_shell(box, 1.0, 0, 0, 0), Status.ErrNullOut)
}

// --- unify_normals ------------------------------------------------------------------

{
  expectOk('unify_normals(box, 16) returns Ok', x.smw_unify_normals(box, 16))
  t.check('unify_normals preserves volume',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)
  expectOk('unify_normals with samples 0 selects the default 16',
    x.smw_unify_normals(box, 0))
  // Orientation flips keep SmFace pointers and ordering: no bump, captured
  // slots stay valid.
  expectOk('face_bbox(captured face) still Ok after unify',
    x.smw_face_bbox(faces[0], 1, t.allocF64(6)))
  expectFail('unify_normals on unknown id -> ErrBadId',
    x.smw_unify_normals(999999, 16), Status.ErrBadId)
  expectFail('unify_normals on a face id -> ErrWrongKind',
    x.smw_unify_normals(faces[0], 16), Status.ErrWrongKind)
}

// --- stitch_solid (LAST: rewrites the owner's topology) ------------------------------

{
  const flagP = t.allocU32(1)
  const stP = t.allocU32(1)
  const vgP = t.allocF64(1)
  const egP = t.allocF64(1)
  expectOk('stitch_solid with all outputs returns Ok',
    x.smw_stitch_solid(box, flagP, stP, vgP, egP))
  t.check('stitched closed box reports solidFlag 1',
    t.readU32(flagP) === 1, `flag=${t.readU32(flagP)}`)
  t.check('stitch diagnostics are non-negative',
    t.readU32(stP) >= 0 && t.readF64(vgP) >= 0 && t.readF64(egP) >= 0,
    `stitched=${t.readU32(stP)} vGap=${t.readF64(vgP)} eGap=${t.readF64(egP)}`)
  t.check('stitched box volume is unchanged',
    near(t.volume(box), 6000, 1e-6), `V=${t.volume(box)}`)

  // I4: the owner's generation was bumped; captured sub-shapes must be stale.
  expectFail('face captured before stitch -> ErrStaleSubshape',
    x.smw_face_bbox(faces[0], 1, t.allocF64(6)), Status.ErrStaleSubshape)
  expectFail('edge captured before stitch -> ErrStaleSubshape',
    x.smw_edge_vertices(edges[0], t.allocF64(6)), Status.ErrStaleSubshape)

  // Fresh captures work and see the same box.
  const freshFaces = t.getFaces(box)
  t.check('fresh get_faces after stitch still finds 6 faces',
    freshFaces.length === 6, `n=${freshFaces.length}`)
  expectOk('face_bbox(fresh face) returns Ok',
    x.smw_face_bbox(freshFaces[0], 1, t.allocF64(6)))

  expectOk('stitch_solid with only the flag output returns Ok',
    x.smw_stitch_solid(box, flagP, 0, 0, 0))
  expectFail('stitch_solid with null outSolidFlag -> ErrNullOut',
    x.smw_stitch_solid(box, 0, 0, 0, 0), Status.ErrNullOut)
  expectFail('stitch_solid on unknown id -> ErrBadId',
    x.smw_stitch_solid(999999, flagP, 0, 0, 0), Status.ErrBadId)
  // A live face of an untouched solid is the wrong kind here; a face of the
  // just-stitched box would resolve stale first in the owner check path.
  const witness = t.make(x.smw_make_box, 0, 0, 0, 3, 3, 3)
  const witnessFace = t.getFaces(witness)[0]
  expectFail('stitch_solid on a face id -> ErrWrongKind',
    x.smw_stitch_solid(witnessFace, flagP, 0, 0, 0), Status.ErrWrongKind)
  t.free(flagP)
  t.free(stP)
  t.free(vgP)
  t.free(egP)
}

t.finish('p2-ops')
