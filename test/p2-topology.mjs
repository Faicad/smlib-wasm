#!/usr/bin/env node
// P2: topology capture and evaluators -- get_edges, face_loops (including a
// face with an inner loop from a pocket cut), edge_vertices, edge_bbox,
// face_uv_bounds, face_centroid, surface_type/point/normal.
//
// Run: node test/p2-topology.mjs [--wasm <path>]
import { loadWasm, harness, Status, Kind } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

expectOk('smw_init', x.smw_init())

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)
const faces = t.getFaces(box)
const edges = t.getEdges(box)

// Per-face area via face_centroid out4[0]; used by the pocket checks below.
const faceArea = (f) => {
  const p = t.allocF64(4)
  const st = x.smw_face_centroid(f, 1e-4, p)
  if (st !== Status.Ok) throw new Error(`face_centroid(${f}) failed: ${t.readMessage()}`)
  const a = t.f64()[p >>> 3]
  t.free(p)
  return a
}

// --- get_edges: two-call protocol + slot reuse --------------------------------------

{
  const smallP = t.allocU32(2)
  const cntP = t.allocU32(1)
  expectFail('get_edges with capacity 2 -> ErrBadArg (12 needed)',
    x.smw_get_edges(box, smallP, 2, cntP), Status.ErrBadArg)
  t.check('get_edges writes the needed count on the failed call',
    t.readU32(cntP) === 12, `count=${t.readU32(cntP)}`)
  t.free(smallP)
  t.free(cntP)
}
t.check('box has 12 captured edges', edges.length === 12, `n=${edges.length}`)
t.check('edge ids are distinct', new Set(edges).size === 12)
t.check('repeated get_edges returns the same slots',
  t.getEdges(box).join() === edges.join())
t.check('live Edge slots == 12 (find-or-create made no duplicates)',
  x.smw_live_count(Kind.Edge) === 12, `live=${x.smw_live_count(Kind.Edge)}`)
expectFail('get_edges with null outIds -> ErrNullOut',
  x.smw_get_edges(box, 0, 64, t.allocU32(1)), Status.ErrNullOut)
expectFail('get_edges with null outCount -> ErrNullOut',
  x.smw_get_edges(box, t.allocU32(64), 64, 0), Status.ErrNullOut)
expectFail('get_edges on unknown id -> ErrBadId',
  x.smw_get_edges(999999, t.allocU32(64), 64, t.allocU32(1)), Status.ErrBadId)
expectFail('get_edges on a face id -> ErrWrongKind',
  x.smw_get_edges(faces[0], t.allocU32(64), 64, t.allocU32(1)), Status.ErrWrongKind)

// --- face_loops on a plain box face --------------------------------------------------

{
  const f0 = faces[0]
  const l = t.faceLoops(f0)
  t.check('box face loop: 1 loop, 4 edge occurrences, counts [4]',
    l.nL === 1 && l.nO === 4 && l.counts.join() === '4',
    `nL=${l.nL} nO=${l.nO} counts=[${l.counts}]`)
  t.check('box face loop: need == 3 + 1 + 2*4 == 12',
    l.need === 12, `need=${l.need}`)
  const edgeSet = new Set(edges)
  t.check('face_loops edge ids are the get_edges slots',
    l.edges.every((id) => edgeSet.has(id)), `edges=[${l.edges}]`)
  t.check('face_loops orients are 0/1 flags',
    l.orients.every((o) => o === 0 || o === 1), `orients=[${l.orients}]`)
  t.check('all six box faces have one 4-edge loop',
    faces.every((f) => {
      const fl = t.faceLoops(f)
      return fl.nL === 1 && fl.nO === 4
    }))

  const bufP = t.allocU32(l.need - 1)
  const needP = t.allocU32(1)
  expectFail('face_loops with capWords 11 -> ErrBadArg',
    x.smw_face_loops(f0, bufP, l.need - 1, needP), Status.ErrBadArg)
  t.check('face_loops writes needed words on the failed call',
    t.readU32(needP) === l.need, `need=${t.readU32(needP)}`)
  t.free(bufP)
  t.free(needP)

  expectFail('face_loops with null outNeeded -> ErrNullOut',
    x.smw_face_loops(f0, t.allocU32(12), 12, 0), Status.ErrNullOut)
  expectFail('face_loops on a solid id -> ErrWrongKind',
    x.smw_face_loops(box, t.allocU32(12), 12, t.allocU32(1)), Status.ErrWrongKind)
  expectFail('face_loops on an edge id -> ErrWrongKind',
    x.smw_face_loops(edges[0], t.allocU32(12), 12, t.allocU32(1)), Status.ErrWrongKind)
  expectFail('face_loops on unknown id -> ErrBadId',
    x.smw_face_loops(999999, t.allocU32(12), 12, t.allocU32(1)), Status.ErrBadId)
}

// --- inner loop: a pocket cut leaves a face with a hole ------------------------------

{
  const outer = t.make(x.smw_make_box, 0, 0, 0, 20, 20, 20)
  const pocket = t.make(x.smw_make_box, 5, 5, 10, 10, 10, 10)
  const cutSolid = t.make(x.smw_cut, outer, pocket)
  t.check('pocket cut volume == 8000 - 1000 == 7000',
    near(t.volume(cutSolid), 7000, 2), `V=${t.volume(cutSolid)}`)

  const csFaces = t.getFaces(cutSolid)
  const csEdges = t.getEdges(cutSolid)
  const edgeSet = new Set(csEdges)
  const topFaces = []
  let topArea = 0
  let nLoops = 0
  let nOcc = 0
  let loopIdsOk = true
  for (const f of csFaces) {
    const b = t.faceBbox(f)
    if (near(b[2], 20, 1e-9) && near(b[5], 20, 1e-9)) {
      const fl = t.faceLoops(f)
      topFaces.push({ f, l: fl })
      topArea += faceArea(f)
      nLoops += fl.nL
      nOcc += fl.nO
      if (!fl.edges.every((id) => edgeSet.has(id))) loopIdsOk = false
    }
  }
  t.check('pocket top region (z == 20) has exactly 2 boundary loops',
    nLoops === 2, `faces=${topFaces.length} nLoops=${nLoops}`)
  t.check('pocket top area == 400 - 100 == 300',
    near(topArea, 300, 0.6), `area=${topArea}`)
  t.check('pocket top loops use 8 edge occurrences', nOcc === 8, `nOcc=${nOcc}`)
  t.check('pocket top loop edges are cut-solid edge slots', loopIdsOk)
  const holeFace = topFaces.find((e) => e.l.nL === 2)
  if (holeFace !== undefined) {
    t.check('single top face carries both loops: counts [4,4], need 21',
      holeFace.l.counts.join() === '4,4' && holeFace.l.need === 21,
      `counts=[${holeFace.l.counts}] need=${holeFace.l.need}`)
  }
}

// --- edge_vertices -------------------------------------------------------------------

{
  const corners = new Set()
  let lengthsOk = true
  const byLength = new Map()
  for (const e of edges) {
    const v = t.edgeVertices(e)
    const p0 = [v[0], v[1], v[2]]
    const p1 = [v[3], v[4], v[5]]
    for (const p of [p0, p1]) {
      corners.add(p.map((c) => Math.round(c * 1e6) / 1e6).join(','))
    }
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])
    if (![10, 20, 30].some((L) => near(len, L, 1e-9))) lengthsOk = false
    const key = Math.round(len * 1e6)
    byLength.set(key, (byLength.get(key) ?? 0) + 1)
  }
  t.check('edge_vertices: the 12 edges touch exactly the 8 box corners',
    corners.size === 8, `distinct=${corners.size}`)
  t.check('edge_vertices: every edge is axis-aligned with length 10/20/30',
    lengthsOk)
  t.check('edge_vertices: 4 edges of each length',
    byLength.size === 3 && [...byLength.values()].every((c) => c === 4),
    `[${[...byLength.entries()]}]`)

  const ln = t.make(x.smw_make_line_segment, 0, 0, 0, 1, 0, 0)
  expectFail('edge_vertices on unknown id -> ErrBadId',
    x.smw_edge_vertices(999999, t.allocF64(6)), Status.ErrBadId)
  expectFail('edge_vertices on a solid id -> ErrWrongKind',
    x.smw_edge_vertices(box, t.allocF64(6)), Status.ErrWrongKind)
  expectFail('edge_vertices on a curve id -> ErrWrongKind',
    x.smw_edge_vertices(ln, t.allocF64(6)), Status.ErrWrongKind)
  expectFail('edge_vertices with null out6 -> ErrNullOut',
    x.smw_edge_vertices(edges[0], 0), Status.ErrNullOut)
}

// --- edge_bbox -----------------------------------------------------------------------

{
  const spans = { 10: 0, 20: 0, 30: 0 }
  let oneAxis = true
  let looseOk = true
  const tightP = t.allocF64(6)
  const looseP = t.allocF64(6)
  for (const e of edges) {
    expectOk('edge_bbox(tight) returns Ok', x.smw_edge_bbox(e, 1, tightP))
    const b = Array.from(t.f64().subarray(tightP >>> 3, (tightP >>> 3) + 6))
    expectOk('edge_bbox(loose) returns Ok', x.smw_edge_bbox(e, 0, looseP))
    const lb = Array.from(t.f64().subarray(looseP >>> 3, (looseP >>> 3) + 6))
    const sx = b[3] - b[0]
    const sy = b[4] - b[1]
    const sz = b[5] - b[2]
    const nonzero = [sx, sy, sz].filter((s) => s > 1e-9)
    if (nonzero.length !== 1) {
      oneAxis = false
    } else {
      const L = Math.round(nonzero[0] * 1e6) / 1e6
      if (spans[L] === undefined) oneAxis = false
      else spans[L] += 1
    }
    if (!(lb[0] <= b[0] + 1e-9 && lb[1] <= b[1] + 1e-9 && lb[2] <= b[2] + 1e-9 &&
        lb[3] >= b[3] - 1e-9 && lb[4] >= b[4] - 1e-9 && lb[5] >= b[5] - 1e-9)) {
      looseOk = false
    }
  }
  t.free(tightP)
  t.free(looseP)
  t.check('edge_bbox: every box edge spans exactly one axis',
    oneAxis, `spans=${JSON.stringify(spans)}`)
  t.check('edge_bbox: 4 edges span each of 10/20/30',
    spans[10] === 4 && spans[20] === 4 && spans[30] === 4,
    `spans=${JSON.stringify(spans)}`)
  t.check('edge_bbox: loose box contains tight box', looseOk)

  expectFail('edge_bbox on unknown id -> ErrBadId',
    x.smw_edge_bbox(999999, 1, t.allocF64(6)), Status.ErrBadId)
  expectFail('edge_bbox on a face id -> ErrWrongKind',
    x.smw_edge_bbox(faces[0], 1, t.allocF64(6)), Status.ErrWrongKind)
  expectFail('edge_bbox with null out6 -> ErrNullOut',
    x.smw_edge_bbox(edges[0], 1, 0), Status.ErrNullOut)
}

// --- face_uv_bounds ------------------------------------------------------------------

{
  const p = t.allocF64(4)
  expectOk('face_uv_bounds returns Ok', x.smw_face_uv_bounds(faces[0], p))
  const b = Array.from(t.f64().subarray(p >>> 3, (p >>> 3) + 4))
  // Layout is {umin, umax, vmin, vmax} (the STEP domain), so both pairs are
  // ordered; a {umin, vmin, umax, vmax} mix-up would fail this.
  t.check('face_uv_bounds layout {umin, umax, vmin, vmax} is ordered and finite',
    b[0] < b[1] && b[2] < b[3] && b.every((v) => Number.isFinite(v)), `[${b}]`)
  t.free(p)
  expectFail('face_uv_bounds on unknown id -> ErrBadId',
    x.smw_face_uv_bounds(999999, t.allocF64(4)), Status.ErrBadId)
  expectFail('face_uv_bounds on an edge id -> ErrWrongKind',
    x.smw_face_uv_bounds(edges[0], t.allocF64(4)), Status.ErrWrongKind)
  expectFail('face_uv_bounds with null out4 -> ErrNullOut',
    x.smw_face_uv_bounds(faces[0], 0), Status.ErrNullOut)
}

// --- face_centroid -------------------------------------------------------------------

{
  const p = t.allocF64(4)
  let sum = 0
  const got = []
  let centroidsOk = true
  for (const f of faces) {
    expectOk('face_centroid returns Ok', x.smw_face_centroid(f, 1e-4, p))
    const c = Array.from(t.f64().subarray(p >>> 3, (p >>> 3) + 4))
    sum += c[0]
    got.push(Math.round(c[0]))
    const b = t.faceBbox(f)
    if (!(c[1] >= b[0] - 1e-6 && c[1] <= b[3] + 1e-6 &&
        c[2] >= b[1] - 1e-6 && c[2] <= b[4] + 1e-6 &&
        c[3] >= b[2] - 1e-6 && c[3] <= b[5] + 1e-6)) centroidsOk = false
  }
  t.free(p)
  t.check('face_centroid: per-face areas are 200/300/600 twice each',
    got.slice().sort((a, b2) => a - b2).join() === '200,200,300,300,600,600',
    `[${got}]`)
  t.check('face_centroid: areas sum to the box surface 2200',
    near(sum, 2200, 2.2), `sum=${sum}`)
  t.check('face_centroid: centroids lie inside their face bbox', centroidsOk)

  expectFail('face_centroid on unknown id -> ErrBadId',
    x.smw_face_centroid(999999, 1e-4, t.allocF64(4)), Status.ErrBadId)
  expectFail('face_centroid on a solid id -> ErrWrongKind',
    x.smw_face_centroid(box, 1e-4, t.allocF64(4)), Status.ErrWrongKind)
  expectFail('face_centroid with null out4 -> ErrNullOut',
    x.smw_face_centroid(faces[0], 1e-4, 0), Status.ErrNullOut)
}

// --- surface_type matrix -------------------------------------------------------------

{
  const typesOf = (solid) => {
    const set = new Set()
    const p = t.allocU32(1)
    for (const f of t.getFaces(solid)) {
      expectOk('surface_type returns Ok', x.smw_surface_type(f, p))
      set.add(t.readU32(p))
    }
    t.free(p)
    return set
  }
  const boxTypes = typesOf(box)
  t.check('box surfaces are all planes (type 0)',
    boxTypes.size === 1 && boxTypes.has(0), `[${[...boxTypes]}]`)

  const cyl = t.make(x.smw_make_cylinder, 0, 0, 0, 3, 10)
  const cylTypes = typesOf(cyl)
  // SmApiCreateCylinder is SmApiCreateCone(r, r, h) (SmApiPrimitives.cpp:391),
  // so the side surface is genuinely an SmCone: type 2, never 1.
  t.check('cylinder: plane caps (0) + cone-represented side (2)',
    cylTypes.has(0) && cylTypes.has(2) && cylTypes.size === 2,
    `[${[...cylTypes]}]`)

  const sph = t.make(x.smw_make_sphere, 0, 0, 0, 5)
  const sphTypes = typesOf(sph)
  t.check('sphere surfaces are all spheres (type 3)',
    sphTypes.size === 1 && sphTypes.has(3), `[${[...sphTypes]}]`)

  const cone = t.make(x.smw_make_cone, 0, 0, 0, 4, 2, 10)
  const coneTypes = typesOf(cone)
  t.check('cone: plane caps (0) + cone side (2)',
    coneTypes.has(0) && coneTypes.has(2) && coneTypes.size === 2,
    `[${[...coneTypes]}]`)

  const torus = t.make(x.smw_make_torus, 0, 0, 0, 5, 1)
  const torusTypes = typesOf(torus)
  t.check('torus surface is a torus (type 4)',
    torusTypes.size === 1 && torusTypes.has(4), `[${[...torusTypes]}]`)

  expectFail('surface_type on unknown id -> ErrBadId',
    x.smw_surface_type(999999, t.allocU32(1)), Status.ErrBadId)
  expectFail('surface_type on an edge id -> ErrWrongKind',
    x.smw_surface_type(edges[0], t.allocU32(1)), Status.ErrWrongKind)
  expectFail('surface_type with null outType -> ErrNullOut',
    x.smw_surface_type(faces[0], 0), Status.ErrNullOut)
}

// --- surface_point / surface_normal --------------------------------------------------

{
  const top = faces.find((f) => {
    const b = t.faceBbox(f)
    return near(b[2], 30, 1e-9) && near(b[5], 30, 1e-9)
  })
  const bottom = faces.find((f) => {
    const b = t.faceBbox(f)
    return near(b[2], 0, 1e-9) && near(b[5], 0, 1e-9)
  })
  t.check('found the top and bottom faces by tight bbox',
    top !== undefined && bottom !== undefined)

  const bP = t.allocF64(4)
  expectOk('face_uv_bounds(top) returns Ok', x.smw_face_uv_bounds(top, bP))
  const b = Array.from(t.f64().subarray(bP >>> 3, (bP >>> 3) + 4))
  const u = (b[0] + b[1]) / 2
  const v = (b[2] + b[3]) / 2

  const pP = t.allocF64(3)
  expectOk('surface_point(top, uv center) returns Ok',
    x.smw_surface_point(top, u, v, pP))
  const pt = Array.from(t.f64().subarray(pP >>> 3, (pP >>> 3) + 3))
  // Any (u, v) of the z == 30 plane maps to z == 30; the trimmed face may be
  // smaller than the plane's uv domain, so only z is asserted.
  t.check('surface_point on the top face lies in the z == 30 plane',
    near(pt[2], 30, 1e-6) && pt.every((c) => Number.isFinite(c)), `[${pt}]`)

  expectOk('surface_point(bottom, uv center) returns Ok',
    x.smw_surface_point(bottom, u, v, pP))
  const ptB = Array.from(t.f64().subarray(pP >>> 3, (pP >>> 3) + 3))
  t.check('surface_point on the bottom face lies in the z == 0 plane',
    near(ptB[2], 0, 1e-6), `[${ptB}]`)

  expectOk('surface_normal(top, uv center) returns Ok',
    x.smw_surface_normal(top, u, v, pP))
  const nrm = Array.from(t.f64().subarray(pP >>> 3, (pP >>> 3) + 3))
  t.check('surface_normal on the top face is unit +/-Z',
    near(Math.abs(nrm[2]), 1, 1e-6) && near(nrm[0], 0, 1e-6) &&
    near(nrm[1], 0, 1e-6), `[${nrm}]`)
  t.free(bP)
  t.free(pP)

  expectFail('surface_point on unknown id -> ErrBadId',
    x.smw_surface_point(999999, 0, 0, t.allocF64(3)), Status.ErrBadId)
  expectFail('surface_point on a solid id -> ErrWrongKind',
    x.smw_surface_point(box, 0, 0, t.allocF64(3)), Status.ErrWrongKind)
  expectFail('surface_point with null out3 -> ErrNullOut',
    x.smw_surface_point(top, 0, 0, 0), Status.ErrNullOut)
  expectFail('surface_normal on unknown id -> ErrBadId',
    x.smw_surface_normal(999999, 0, 0, t.allocF64(3)), Status.ErrBadId)
  expectFail('surface_normal on an edge id -> ErrWrongKind',
    x.smw_surface_normal(edges[0], 0, 0, t.allocF64(3)), Status.ErrWrongKind)
  expectFail('surface_normal with null out3 -> ErrNullOut',
    x.smw_surface_normal(top, 0, 0, 0), Status.ErrNullOut)
}

t.finish('p2-topology')
