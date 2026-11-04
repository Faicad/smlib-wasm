#!/usr/bin/env node
// P1 ownership tests. Each case here corresponds to a failure mode that the
// old raw-pointer architecture could only express as a crash:
//
//   * boolean consuming an operand          -> value semantics, operands survive
//   * borrowed face after the owner moves   -> ErrStaleSubshape, not UAF
//   * a face id passed where a solid is due -> ErrWrongKind, not type confusion
//   * leak accounting over repeated cycles  -> live count returns to zero
//
// Run: node test/p1-ownership.mjs [--wasm <path>]
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('../', import.meta.url)))
const wasmArgIdx = process.argv.indexOf('--wasm')
const wasmPath =
  wasmArgIdx >= 0
    ? process.argv[wasmArgIdx + 1]
    : join(REPO, 'build', 'out', 'smlib_wasm.wasm')

const Status = {
  0: 'Ok', 1: 'ErrNotInitialized', 2: 'ErrBadId', 3: 'ErrWrongKind',
  4: 'ErrStaleSubshape', 5: 'ErrOom', 6: 'ErrInternal',
  7: 'ErrUseAfterRelease', 8: 'ErrKernel', 9: 'ErrNullOut', 10: 'ErrBadArg',
}
const Kind = { Solid: 1, Face: 2, Edge: 3, Mesh: 4 }

const wasiStub = {
  clock_time_get: () => 0, fd_close: () => 0, fd_read: () => 0,
  fd_seek: () => 0, fd_write: () => 0, proc_exit: () => 0,
  environ_get: () => 0,
  environ_sizes_get: (countPtr, bufSizePtr) => {
    const dv = new DataView(x.memory.buffer)
    dv.setUint32(countPtr, 0, true)
    dv.setUint32(bufSizePtr, 0, true)
    return 0
  },
}
const envStub = {
  __syscall_dup3: () => 0, emscripten_notify_memory_growth: () => {},
}

const bytes = readFileSync(wasmPath)
const mod = new WebAssembly.Module(bytes)
const inst = new WebAssembly.Instance(mod, {
  wasi_snapshot_preview1: wasiStub,
  env: envStub,
})
const x = inst.exports

const u32 = () => new Uint32Array(x.memory.buffer)
const f64 = () => new Float64Array(x.memory.buffer)

const checks = []
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function allocU32(n) {
  const p = x.malloc(n * 4)
  if (p === 0) throw new Error('malloc failed')
  return p
}
function allocF64(n) {
  const p = x.malloc(n * 8)
  if (p === 0) throw new Error('malloc failed')
  return p
}
function message() {
  const n = x.smw_last_message(0, 0)
  if (n === 0) return ''
  const p = x.malloc(n + 1)
  x.smw_last_message(p, n + 1)
  const s = Buffer.from(new Uint8Array(x.memory.buffer, p, n)).toString('utf8')
  x.free(p)
  return s
}

function makeBox(ox, oy, oz, dx, dy, dz) {
  const p = allocU32(1)
  const st = x.smw_make_box(ox, oy, oz, dx, dy, dz, p)
  const id = u32()[p / 4]
  x.free(p)
  if (st !== 0) throw new Error(`make_box failed: ${Status[st]} ${message()}`)
  return id
}
function volume(id) {
  const p = allocF64(1)
  const st = x.smw_brep_volume(id, p)
  const v = f64()[p / 8]
  x.free(p)
  if (st !== 0) throw new Error(`volume failed: ${Status[st]} ${message()}`)
  return v
}
function booleanOp(fn, a, b) {
  const p = allocU32(1)
  const st = fn(a, b, p)
  const id = u32()[p / 4]
  x.free(p)
  return { st, id, msg: message() }
}

x.smw_init()
check('smw_init', x.smw_last_status() === 0)

// --- value semantics: boolean must not consume its operands -----------------
const a = makeBox(0, 0, 0, 10, 10, 10)
const b = makeBox(5, 0, 0, 10, 10, 10)
// overlap is 5 * 10 * 10 = 500; each box is 1000
const va0 = volume(a)
const vb0 = volume(b)

const fu = booleanOp(x.smw_fuse, a, b)
check('fuse returns Ok', fu.st === 0, `${Status[fu.st]} ${fu.msg}`)
check('fuse volume == 1500 (1000+1000-500)',
  Math.abs(volume(fu.id) - 1500) < 1e-6, `volume=${volume(fu.id)}`)
check('operand A still valid after fuse (value semantics)',
  Math.abs(volume(a) - va0) < 1e-9, `volume=${volume(a)} (was ${va0})`)
check('operand B still valid after fuse (value semantics)',
  Math.abs(volume(b) - vb0) < 1e-9, `volume=${volume(b)} (was ${vb0})`)

const cu = booleanOp(x.smw_cut, a, b)
check('cut volume == 500', cu.st === 0 && Math.abs(volume(cu.id) - 500) < 1e-6,
  `${Status[cu.st]} volume=${cu.st === 0 ? volume(cu.id) : 'n/a'}`)
const co = booleanOp(x.smw_common, a, b)
check('common volume == 500', co.st === 0 && Math.abs(volume(co.id) - 500) < 1e-6,
  `${Status[co.st]} volume=${co.st === 0 ? volume(co.id) : 'n/a'}`)

// --- wrong kind: a face id where a solid is expected ------------------------
const facesBuf = allocU32(64)
const cntBuf = allocU32(1)
let st = x.smw_get_faces(a, facesBuf, 64, cntBuf)
const faceCount = u32()[cntBuf / 4]
check('get_faces returns Ok', st === 0, `${Status[st]} ${message()}`)
check('box has 6 faces', faceCount === 6, `count=${faceCount}`)

const faceIds = Array.from(u32().subarray(facesBuf / 4, facesBuf / 4 + faceCount))
check('face ids are non-zero', faceIds.every((f) => f !== 0), `[${faceIds}]`)

st = x.smw_brep_volume(faceIds[0], allocF64(1))
check('solid query on a face id -> ErrWrongKind(3)', st === 3,
  `${Status[st]} msg="${message()}"`)

const fb = allocF64(6)
st = x.smw_face_bbox(faceIds[0], 1, fb)
check('face_bbox works on a face id', st === 0, `${Status[st]} ${message()}`)

// --- I4/I3: moving the owner invalidates borrowed sub-shapes ----------------
st = x.smw_translate(a, 1, 0, 0)
check('translate returns Ok', st === 0, `${Status[st]} ${message()}`)
st = x.smw_face_bbox(faceIds[0], 1, fb)
check('face after owner translate -> ErrStaleSubshape(4)', st === 4,
  `${Status[st]} msg="${message()}"`)

const box2 = makeBox(0, 0, 0, 4, 4, 4)
st = x.smw_get_faces(box2, facesBuf, 64, cntBuf)
const f2 = u32()[facesBuf / 4]
st = x.smw_release(box2)
check('release owner returns Ok', st === 0)
st = x.smw_face_bbox(f2, 1, fb)
check('face after owner release -> ErrStaleSubshape(4)', st === 4,
  `${Status[st]} msg="${message()}"`)

// --- smw_kind_of: the C++-side type truth, queryable without dereferencing ---
const kSolid = makeBox(0, 0, 0, 10, 10, 10)
check('kind_of(solid id) == 1', x.smw_kind_of(kSolid) === 1,
  `got ${x.smw_kind_of(kSolid)}`)
st = x.smw_get_faces(kSolid, facesBuf, 64, cntBuf)
const kFace = u32()[facesBuf / 4]
check('kind_of(face id) == 2', x.smw_kind_of(kFace) === 2,
  `got ${x.smw_kind_of(kFace)}`)
st = x.smw_get_edges(kSolid, facesBuf, 64, cntBuf)
const kEdge = u32()[facesBuf / 4]
check('kind_of(edge id) == 3', x.smw_kind_of(kEdge) === 3,
  `got ${x.smw_kind_of(kEdge)}`)
const meshOut = allocU32(1)
st = x.smw_tessellate(kSolid, 0, meshOut)
const kMesh = u32()[meshOut / 4]
check('kind_of(mesh id) == 4', st === 0 && x.smw_kind_of(kMesh) === 4,
  `${Status[st]} got ${x.smw_kind_of(kMesh)}`)
const curveOut = allocU32(1)
st = x.smw_make_circle(0, 0, 0, 5, curveOut)
const kCurve = u32()[curveOut / 4]
check('kind_of(curve id) == 5', st === 0 && x.smw_kind_of(kCurve) === 5,
  `${Status[st]} got ${x.smw_kind_of(kCurve)}`)
const surfPts = allocF64(16 * 3)
{
  const pts = []
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) pts.push(i * 3, j * 3, i * 0.1 + j * 0.2)
  }
  f64().set(pts, surfPts / 8)
}
const surfOut = allocU32(1)
st = x.smw_surface_from_points(surfPts, 16, 4, 4, surfOut)
const kSurf = u32()[surfOut / 4]
check('kind_of(surface id) == 6', st === 0 && x.smw_kind_of(kSurf) === 6,
  `${Status[st]} got ${x.smw_kind_of(kSurf)}`)
check('kind_of(unknown id) == 0', x.smw_kind_of(999999) === 0)
check('kind_of(stale face id) == 0', x.smw_kind_of(faceIds[0]) === 0,
  `got ${x.smw_kind_of(faceIds[0])}`)
x.smw_release(kCurve)
check('kind_of(released id) == 0', x.smw_kind_of(kCurve) === 0,
  `got ${x.smw_kind_of(kCurve)}`)

// --- smw_release_except: scoped release with a keep set ------------------------
// Live owned slots here: a, b, fuse/cut/common results, kSolid, kMesh, kSurf.
// Keep kSolid; the other seven owned slots must go, borrowed ones follow
// their owners.
const keepBuf = allocU32(1)
const relCntBuf = allocU32(1)
u32()[keepBuf / 4] = kSolid
st = x.smw_release_except(keepBuf, 1, relCntBuf)
check('release_except returns Ok', st === 0, `${Status[st]} ${message()}`)
check('release_except reports 7 released owned slots',
  u32()[relCntBuf / 4] === 7, `count=${u32()[relCntBuf / 4]}`)
check('kept solid still queryable', Math.abs(volume(kSolid) - 1000) < 1e-6,
  `volume=${volume(kSolid)}`)
check('live solids == 1 after release_except', x.smw_live_count(Kind.Solid) === 1,
  `live=${x.smw_live_count(Kind.Solid)}`)
st = x.smw_brep_volume(a, allocF64(1))
check('unkept solid -> ErrBadId', st === 2, `${Status[st]} ${message()}`)
st = x.smw_face_bbox(kFace, 1, fb)
check('kept owner face stays valid (id stability)', st === 0,
  `${Status[st]} ${message()}`)
st = x.smw_release_except(0, 0, relCntBuf)
check('release_except with empty keep releases the last owned slot',
  st === 0 && u32()[relCntBuf / 4] === 1,
  `${Status[st]} count=${u32()[relCntBuf / 4]}`)
const ks = allocU32(4)
x.smw_stats(ks)
check('arena live total == 0 after empty-keep sweep',
  Array.from(u32().subarray(ks / 4, ks / 4 + 4)).every((v) => v === 0),
  `[${Array.from(u32().subarray(ks / 4, ks / 4 + 4))}]`)
st = x.smw_release_except(0, 3, relCntBuf)
check('release_except null keep + nKeep>0 -> ErrBadArg', st === 10,
  `${Status[st]} ${message()}`)

// --- leak accounting over repeated cycles -----------------------------------
x.smw_debug_set_graveyard(1)
const before = x.smw_live_count(Kind.Solid)
const CYCLES = 200
for (let i = 0; i < CYCLES; i++) {
  const p = makeBox(0, 0, 0, 1, 1, 1)
  const q = makeBox(0.5, 0, 0, 1, 1, 1)
  const r = booleanOp(x.smw_fuse, p, q)
  if (r.st !== 0) throw new Error(`cycle ${i}: fuse ${Status[r.st]} ${r.msg}`)
  x.smw_release(r.id)
  x.smw_release(p)
  x.smw_release(q)
}
const after = x.smw_live_count(Kind.Solid)
check(`live solids unchanged after ${CYCLES} boolean cycles`,
  after === before, `before=${before} after=${after}`)

// --- released id tombstone: UAF must be status 7, not a null dereference ---
const uafId = makeBox(0, 0, 0, 2, 2, 2)
st = x.smw_release(uafId)
check('release tombstoned solid returns Ok', st === 0, `${Status[st]} ${message()}`)
const uafVol = allocF64(1)
st = x.smw_brep_volume(uafId, uafVol)
check('volume after release -> ErrUseAfterRelease(7)', st === 7,
  `${Status[st]} msg="${message()}"`)
check('kind_of(released solid) == 0', x.smw_kind_of(uafId) === 0,
  `got ${x.smw_kind_of(uafId)}`)
st = x.smw_release(uafId)
check('second release -> ErrBadId(2)', st === 2, `${Status[st]} ${message()}`)
x.free(uafVol)

x.smw_release_all()
const stats = allocU32(4)
x.smw_stats(stats)
const s = Array.from(u32().subarray(stats / 4, stats / 4 + 4))
check('release_all empties the arena', s[3] === 0, `[${s}]`)

x.free(facesBuf)
x.free(cntBuf)
x.free(fb)
x.free(meshOut)
x.free(curveOut)
x.free(surfPts)
x.free(surfOut)
x.free(keepBuf)
x.free(relCntBuf)
x.free(ks)

const failed = checks.filter((c) => !c.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} passed`)
process.exit(failed.length ? 1 : 0)
