import assert from 'node:assert/strict'
import { SmlibKernel, SmwKind } from '../dist/index.js'

const k = await SmlibKernel.create({
  kind: 'nodePath',
  path: new URL('../wasm/smlib_wasm.js-eh.wasm', import.meta.url),
})
// C++ try/catch must round-trip through the JS-EH runtime: __cxa_throw ->
// invoke wrapper (stack save/restore + setThrew) -> __cxa_find_matching_catch_3
// (type match via __cxa_can_catch + setTempRet0) -> begin/end catch. A broken
// runtime lets the raw exception pointer escape as a thrown number instead.
assert.equal(k.probeEh(), 0, 'probeEh: C++ throw/catch round-trip broken')
// Repeated throws must not leak the emscripten stack or EH state: the invoke
// wrapper restores __stack_pointer per throw, so a tight loop stays stable.
for (let i = 0; i < 10_000; i++) {
  assert.equal(k.probeEh(), 0, `probeEh iteration ${i} failed`)
}
const box = k.makeBox(0, 0, 0, 10, 20, 30)
const boxVolume = k.volume(box)
assert.equal(boxVolume, 6000)
k.release(box)
const a = k.makeBox(0, 0, 0, 10, 10, 10)
const b = k.makeBox(5, 0, 0, 10, 10, 10)
const union = k.fuse(a, b)
assert.equal(k.volume(union), 1500)
assert.equal(k.faces(a).length, 6)
const mesh = k.tessellate(union)
const data = k.tessellateData(mesh)
assert.ok(data.positions.length >= 36)
console.log(JSON.stringify({
  boxVolume,
  union,
  volume: k.volume(union),
  facesA: k.faces(a).length,
  meshPositions: data.positions.length,
  liveSolids: k.liveCount(SmwKind.Solid),
}))
k.releaseAll()
assert.equal(k.liveCount(SmwKind.Solid), 0)
