#!/usr/bin/env node
// P0 smoke test: load the facade wasm in node and assert the properties the
// whole project rests on.
//
//   1. the module instantiates with an empty import object (standalone), so it
//      cannot depend on any JS-supplied `env.invoke_*` shim
//   2. native wasm EH works (smw_probe_eh returns 0)
//   3. makeBox(10,20,30) has volume 6000 -> the geometry path is wired
//   4. a released id is reported as an error, not a trap (ErrBadId)
//   5. the arena returns to empty after release -> leak is measurable
//
// Run: node test/p0-smoke.mjs [--wasm <path>]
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
  0: 'Ok',
  1: 'ErrNotInitialized',
  2: 'ErrBadId',
  3: 'ErrWrongKind',
  4: 'ErrStaleSubshape',
  5: 'ErrOom',
  6: 'ErrInternal',
  7: 'ErrUseAfterRelease',
  8: 'ErrKernel',
  9: 'ErrNullOut',
  10: 'ErrBadArg',
}
const Kind = { Solid: 1, Face: 2, Edge: 3, Mesh: 4 }

const bytes = readFileSync(wasmPath)
const mod = new WebAssembly.Module(bytes)

const imports = WebAssembly.Module.imports(mod)
const invoke = imports.filter((i) => i.name.startsWith('invoke_'))
console.log(`imports    : ${imports.length} (invoke_* ${invoke.length})`)

// What remains after the EH change is 8 WASI calls and 2 emscripten runtime
// hooks, all of them libc leftovers that only fire on IO/abort/memory-growth
// (environ_* comes from getenv references in newly linked kernel objects).
// They are stubbed here exactly as a browser or WeChat host would have to stub
// them; the point of P0 is that none of them is an exception shim.
const wasiStub = {
  clock_time_get: () => 0,
  environ_get: () => 0,
  environ_sizes_get: (countPtr, bufSizePtr) => {
    view().setUint32(countPtr, 0, true)
    view().setUint32(bufSizePtr, 0, true)
    return 0
  },
  fd_close: () => 0,
  fd_read: () => 0,
  fd_seek: () => 0,
  fd_write: () => 0,
  proc_exit: () => 0,
}
const envStub = {
  __syscall_dup3: () => 0,
  emscripten_notify_memory_growth: () => {},
}

const inst = new WebAssembly.Instance(mod, {
  wasi_snapshot_preview1: wasiStub,
  env: envStub,
})
const x = inst.exports

if (typeof x.memory === 'undefined') {
  throw new Error('module does not export memory')
}
let view = () => new DataView(x.memory.buffer)
let u8 = () => new Uint8Array(x.memory.buffer)
let f64 = () => new Float64Array(x.memory.buffer)
let u32 = () => new Uint32Array(x.memory.buffer)

const checks = []
function check(name, cond, detail = '') {
  checks.push({ name, ok: !!cond, detail })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + detail : ''}`)
}

function allocF64(n) {
  const p = x.malloc(n * 8)
  if (p === 0) throw new Error('malloc failed')
  return p
}
function allocU32(n) {
  const p = x.malloc(n * 4)
  if (p === 0) throw new Error('malloc failed')
  return p
}
function readMessage() {
  const n = x.smw_last_message(0, 0)
  if (n === 0) return ''
  const p = x.malloc(n + 1)
  x.smw_last_message(p, n + 1)
  const s = Buffer.from(u8().subarray(p, p + n)).toString('utf8')
  x.free(p)
  return s
}

// --- 1. standalone + no JS EH shims -----------------------------------------
check('module has no env.invoke_* imports', invoke.length === 0,
  invoke.length ? `${invoke.length} found` : '')

// --- 2. init + native EH ------------------------------------------------------
const stInit = x.smw_init()
check('smw_init returns Ok', stInit === 0, `status=${Status[stInit]} ${readMessage()}`)

const eh = x.smw_probe_eh()
check('native wasm EH works (smw_probe_eh == 0)', eh === 0, `got ${eh}`)

// --- 3. geometry -------------------------------------------------------------
const idPtr = allocU32(1)
let st = x.smw_make_box(0, 0, 0, 10, 20, 30, idPtr)
const boxId = u32()[idPtr / 4]
check('smw_make_box returns Ok', st === 0, `status=${Status[st]} ${readMessage()}`)
check('box id is non-zero', boxId !== 0, `id=${boxId}`)

const volPtr = allocF64(1)
st = x.smw_brep_volume(boxId, volPtr)
const vol = f64()[volPtr / 8]
check('box volume == 6000', Math.abs(vol - 6000) < 1e-6, `volume=${vol}`)

const bbPtr = allocF64(6)
const expect = [0, 0, 0, 10, 20, 30]

// loose box: SM_API expands it by the model tolerance (~2e-5 on a 10mm box),
// so it is only asserted to 1e-3.
st = x.smw_brep_bbox(boxId, 0, bbPtr)
const bbLoose = Array.from(f64().subarray(bbPtr / 8, bbPtr / 8 + 6))
check('loose bbox ~= [0,0,0,10,20,30] (tolerance-expanded)',
  bbLoose.every((v, i) => Math.abs(v - expect[i]) < 1e-3),
  `[${bbLoose.join(', ')}]`)

// tight box: exact.
st = x.smw_brep_bbox(boxId, 1, bbPtr)
const bb = Array.from(f64().subarray(bbPtr / 8, bbPtr / 8 + 6))
check('tight bbox == [0,0,0,10,20,30]',
  bb.every((v, i) => Math.abs(v - expect[i]) < 1e-9),
  `[${bb.join(', ')}]`)

// --- 4. observability --------------------------------------------------------
const stPtr = allocU32(4)
st = x.smw_stats(stPtr)
const stats = Array.from(u32().subarray(stPtr / 4, stPtr / 4 + 4))
check('stats shows 1 live solid', stats[0] === 1 && stats[3] === 1, `[${stats}]`)

// --- 5. error paths are errors, not traps ------------------------------------
st = x.smw_brep_volume(999999, volPtr)
check('volume on unknown id -> ErrBadId(2)', st === 2,
  `status=${Status[st]} msg="${readMessage()}"`)

// wrong kind: pass a solid id where a face id is expected is not reachable yet
// (no face API in P0), but bad id on every entry point must be an error.
st = x.smw_brep_bbox(999999, 1, bbPtr)
check('bbox on unknown id -> ErrBadId(2)', st === 2, `status=${Status[st]}`)

// --- 6. leak accounting ------------------------------------------------------
st = x.smw_release(boxId)
check('release returns Ok', st === 0, `status=${Status[st]}`)
const live = x.smw_live_count(Kind.Solid)
check('live solids == 0 after release', live === 0, `live=${live}`)

st = x.smw_release(boxId)
check('double release -> ErrBadId, not a crash', st === 2, `status=${Status[st]}`)

x.free(idPtr)
x.free(volPtr)
x.free(bbPtr)
x.free(stPtr)

const failed = checks.filter((c) => !c.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} passed`)
process.exit(failed.length ? 1 : 0)
