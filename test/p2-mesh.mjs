#!/usr/bin/env node
// P2: mesh slots -- tessellate (variant 0), wireframe (variant 1), counts,
// the seven raw-buffer accessors and mesh_release. Buffer payloads are read
// back out of wasm memory and checked against real geometry.
//
// Run: node test/p2-mesh.mjs [--wasm <path>]
import { loadWasm, harness, Status, Kind } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

expectOk('smw_init', x.smw_init())

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)

// --- tessellate: variant 0 ------------------------------------------------------

const boxMesh = t.make(x.smw_tessellate, box, 0)
{
  const c = t.meshCounts(boxMesh)
  const [V, T, F, variant] = c
  // counts[2] is the POLYGON face count: the kernel splits each box brep
  // face into 2 triangle poly faces, so F == 12 over 6 brep faces (observed
  // counts=[36,12,12,0,0]). The 6-brep-face coverage is proven by the groups
  // check below (6 distinct faceIndex values).
  t.check('tessellate counts: variant 0, F >= 6 poly faces over 6 brep faces',
    variant === 0 && F >= 6, `counts=[${c}]`)
  t.check('tessellate counts: V == 3*T (independent triangles)',
    V === 3 * T, `V=${V} T=${T}`)

  const posP = x.smw_mesh_positions_ptr(boxMesh)
  const nrmP = x.smw_mesh_normals_ptr(boxMesh)
  const idxP = x.smw_mesh_indices_ptr(boxMesh)
  const grpP = x.smw_mesh_groups_ptr(boxMesh)
  t.check('tessellate: mesh data pointers are real addresses',
    posP > 16 && nrmP > 16 && idxP > 16 && grpP > 16,
    `pos=${posP} nrm=${nrmP} idx=${idxP} grp=${grpP}`)

  const pos = new Float32Array(x.memory.buffer, posP, V * 3)
  const nrm = new Float32Array(x.memory.buffer, nrmP, V * 3)
  const idx = new Uint32Array(x.memory.buffer, idxP, T * 3)
  const grp = new Uint32Array(x.memory.buffer, grpP, F * 3)

  let inBounds = true
  for (let i = 0; i < V; i++) {
    if (!(pos[i * 3] >= -1e-3 && pos[i * 3] <= 10 + 1e-3)) inBounds = false
    if (!(pos[i * 3 + 1] >= -1e-3 && pos[i * 3 + 1] <= 20 + 1e-3)) inBounds = false
    if (!(pos[i * 3 + 2] >= -1e-3 && pos[i * 3 + 2] <= 30 + 1e-3)) inBounds = false
  }
  t.check('tessellate: every position inside the box', inBounds)

  let normalsAxisAligned = true
  for (let i = 0; i < V; i++) {
    const nx = Math.abs(nrm[i * 3]), ny = Math.abs(nrm[i * 3 + 1]), nz = Math.abs(nrm[i * 3 + 2])
    const big = (nx > 0.999) + (ny > 0.999) + (nz > 0.999)
    const len = Math.hypot(nx, ny, nz)
    if (big !== 1 || Math.abs(len - 1) > 1e-3) normalsAxisAligned = false
  }
  t.check('tessellate: box normals are axis-aligned unit vectors', normalsAxisAligned)

  let triArea = 0
  for (let i = 0; i < T; i++) {
    const a = idx[i * 3] * 3, b = idx[i * 3 + 1] * 3, c2 = idx[i * 3 + 2] * 3
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2]
    const wx = pos[c2] - pos[a], wy = pos[c2 + 1] - pos[a + 1], wz = pos[c2 + 2] - pos[a + 2]
    triArea += 0.5 * Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx)
  }
  t.check('tessellate: summed triangle area == box surface 2200',
    near(triArea, 2200, 2.2), `got=${triArea}`)

  let idxOk = true
  for (let i = 0; i < T * 3; i++) if (idx[i] >= V) idxOk = false
  t.check('tessellate: every index < vertex count', idxOk)

  // faceIndex is an index into the solid's brep face list (6 faces for this
  // box), NOT into the poly faces -- two adjacent triangle poly faces share
  // one brep face, so 12 groups reference exactly 6 distinct faceIndex values.
  let groupsOk = grp[0] === 0
  let triBase = 0
  const faceIdxSeen = new Set()
  for (let f = 0; f < F; f++) {
    const triStart = grp[f * 3], triCount = grp[f * 3 + 1], faceIdx = grp[f * 3 + 2]
    if (triStart !== triBase) groupsOk = false
    if (triCount < 1) groupsOk = false
    if (faceIdx >= 6) groupsOk = false
    faceIdxSeen.add(faceIdx)
    triBase += triCount
  }
  t.check('tessellate: groups layout is {triStart, triCount, faceIndex} per poly face',
    groupsOk && triBase === T && faceIdxSeen.size === 6,
    `triBase=${triBase} T=${T} distinctBrepFaces=${faceIdxSeen.size}`)
}
expectFail('tessellate on unknown id -> ErrBadId',
  x.smw_tessellate(999999, 0, t.allocU32(1)), Status.ErrBadId)
expectFail('tessellate on a face id -> ErrWrongKind',
  x.smw_tessellate(t.getFaces(box)[0], 0, t.allocU32(1)), Status.ErrWrongKind)

// --- tessellate honors the params array ----------------------------------------

const cyl = t.make(x.smw_make_cylinder, 0, 0, 0, 5, 20)
const meshDefault = t.make(x.smw_tessellate, cyl, 0)
{
  const paramsP = t.allocF64(5)
  const params = [0, 15, 15, 0, 0] // finer than the 25-degree defaults
  for (let i = 0; i < 5; i++) t.f64()[(paramsP >>> 3) + i] = params[i]
  const fineMesh = t.make(x.smw_tessellate, cyl, paramsP)
  t.free(paramsP)
  const coarse = t.meshCounts(meshDefault)
  const fine = t.meshCounts(fineMesh)
  t.check('tessellate: 15-degree params produce more triangles than 25-degree default',
    fine[1] > coarse[1], `coarseT=${coarse[1]} fineT=${fine[1]}`)
}

// --- wireframe: variant 1 --------------------------------------------------------

const wireMesh = t.make(x.smw_wireframe, box, 0)
{
  const c = t.meshCounts(wireMesh)
  const [P, E, , variant] = c
  t.check('wireframe counts: variant 1, E == 12 edges',
    variant === 1 && E === 12, `counts=[${c}]`)

  const ptsP = x.smw_mesh_wire_points_ptr(wireMesh)
  const cntP = x.smw_mesh_wire_counts_ptr(wireMesh)
  const edgeP = x.smw_mesh_wire_edges_ptr(wireMesh)
  t.check('wireframe: wire buffer pointers are real addresses',
    ptsP > 16 && cntP > 16 && edgeP > 16, `pts=${ptsP} cnt=${cntP} edge=${edgeP}`)

  // Copy the wasm buffers into JS before any further allocation: a malloc can
  // grow the heap and detach every previously created view.
  const counts = Array.from(new Uint32Array(x.memory.buffer, cntP, E))
  const wireEdges = Array.from(new Uint32Array(x.memory.buffer, edgeP, E))
  const pts = Array.from(new Float64Array(x.memory.buffer, ptsP, P * 3))

  let sum = 0
  let allLines = true
  for (let i = 0; i < E; i++) {
    sum += counts[i]
    if (counts[i] !== 2) allLines = false // box edges are lines: endpoints only
  }
  t.check('wireframe: box edges are 2-point polylines and counts sum == P',
    allLines && sum === P, `P=${P} sum=${sum}`)

  let ptsFinite = true
  for (let i = 0; i < P * 3; i++) if (!Number.isFinite(pts[i])) ptsFinite = false
  t.check('wireframe: all polyline coordinates finite', ptsFinite)

  const getEdgesIds = t.getEdges(box)
  const wireSet = new Set(wireEdges)
  const getSet = new Set(getEdgesIds)
  t.check('wireframe: wfEdge ids equal smw_get_edges ids (shared Edge slots)',
    wireSet.size === E && getSet.size === E &&
    Array.from(wireSet).every((id) => getSet.has(id)),
    `wire=[${Array.from(wireSet)}] get=[${getEdgesIds}]`)

  // Wrong-variant accessors return 0, not garbage.
  t.check('wireframe mesh exposes no tessellate buffers',
    x.smw_mesh_positions_ptr(wireMesh) === 0 &&
    x.smw_mesh_normals_ptr(wireMesh) === 0 &&
    x.smw_mesh_indices_ptr(wireMesh) === 0 &&
    x.smw_mesh_groups_ptr(wireMesh) === 0)
  t.check('tessellate mesh exposes no wire buffers',
    x.smw_mesh_wire_points_ptr(boxMesh) === 0 &&
    x.smw_mesh_wire_counts_ptr(boxMesh) === 0 &&
    x.smw_mesh_wire_edges_ptr(boxMesh) === 0)
}
expectFail('wireframe on unknown id -> ErrBadId',
  x.smw_wireframe(999999, 0, t.allocU32(1)), Status.ErrBadId)
expectFail('wireframe on a mesh id -> ErrWrongKind',
  x.smw_wireframe(wireMesh, 0, t.allocU32(1)), Status.ErrWrongKind)

// --- accessor failure paths ------------------------------------------------------

t.check('mesh_positions_ptr on unknown id -> ErrBadId',
  x.smw_mesh_positions_ptr(999999) === Status.ErrBadId)
expectFail('mesh_counts on unknown id -> ErrBadId',
  x.smw_mesh_counts(999999, t.allocU32(5)), Status.ErrBadId)
expectFail('mesh_counts on a solid id -> ErrWrongKind',
  x.smw_mesh_counts(box, t.allocU32(5)), Status.ErrWrongKind)
expectFail('mesh_counts with null out -> ErrNullOut',
  x.smw_mesh_counts(boxMesh, 0), Status.ErrNullOut)

// --- mesh_release ----------------------------------------------------------------

expectOk('mesh_release returns Ok', x.smw_mesh_release(boxMesh))
expectFail('mesh_counts after release -> ErrBadId',
  x.smw_mesh_counts(boxMesh, t.allocU32(5)), Status.ErrBadId)
expectFail('mesh_release of unknown id -> ErrWrongKind',
  x.smw_mesh_release(999999), Status.ErrWrongKind)
expectFail('mesh_release of a solid id -> ErrWrongKind',
  x.smw_mesh_release(box), Status.ErrWrongKind)
t.check('remaining mesh slots tracked (live Mesh == 3: default, fine, wire)',
  x.smw_live_count(Kind.Mesh) === 3,
  `live=${x.smw_live_count(Kind.Mesh)}`)

t.finish('p2-mesh')
