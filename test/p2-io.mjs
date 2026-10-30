#!/usr/bin/env node
// P2: STEP/STL IO -- export_step (two-call), import_step (incl. the exported
// round-trip), import_stl (binary tetrahedron built in JS).
//
// Run: node test/p2-io.mjs [--wasm <path>]
import { loadWasm, harness, Status } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

expectOk('smw_init', x.smw_init())

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)

// --- export_step: size query, full write, failures -----------------------------

let stepBytes = null
{
  const needP = t.allocU32(1)
  expectOk('export_step size query returns Ok', x.smw_export_step(box, 0, 0, 0, needP))
  const need = t.readU32(needP)
  t.check('export_step needs a non-trivial buffer', need > 1000, `need=${need}`)

  const bufP = t.alloc(need)
  expectOk('export_step full write returns Ok', x.smw_export_step(box, 0, bufP, need, needP))
  stepBytes = t.u8().slice(bufP, bufP + need)
  t.free(bufP)
  t.check('export_step emits ISO-10303-21 header',
    Buffer.from(stepBytes.subarray(0, 12)).toString('ascii') === 'ISO-10303-21',
    Buffer.from(stepBytes.subarray(0, 12)).toString('ascii'))

  const smallP = t.alloc(8)
  expectFail('export_step with cap < needed -> ErrBadArg',
    x.smw_export_step(box, 0, smallP, 8, needP), Status.ErrBadArg)
  t.free(smallP)
  t.free(needP)
}
expectFail('export_step on unknown id -> ErrBadId',
  x.smw_export_step(999999, 0, 0, 0, t.allocU32(1)), Status.ErrBadId)

// --- import_step: round-trip + failures ----------------------------------------

const imported = (() => {
  const dataP = t.alloc(stepBytes.length)
  t.u8().set(stepBytes, dataP)
  const outP = t.allocU32(1)
  const st = x.smw_import_step(dataP, stepBytes.length, 0, outP)
  expectOk('import_step of exported box returns Ok', st)
  const id = t.readU32(outP)
  t.free(dataP)
  t.free(outP)
  return id
})()
{
  const v = t.volume(imported)
  t.check('import_step round-trip volume == 6000', near(v, 6000, 30), `got=${v}`)
}
{
  const dataP = t.alloc(11)
  t.u8().set(Buffer.from('hello world'), dataP)
  const outP = t.allocU32(1)
  expectFail('import_step of garbage -> ErrKernel',
    x.smw_import_step(dataP, 11, 0, outP), Status.ErrKernel)
  t.free(dataP)
  t.free(outP)
  const outP2 = t.allocU32(1)
  expectFail('import_step with empty payload -> ErrBadArg',
    x.smw_import_step(0, 0, 0, outP2), Status.ErrBadArg)
  t.free(outP2)
}

// --- import_stl: binary tetrahedron ---------------------------------------------

// Tetra (0,0,0),(10,0,0),(0,10,0),(0,0,10): volume 1000/6, four outward-CCW
// triangles, classic binary STL (80-byte header + u32 count + 50B per tri).
const stlBytes = (() => {
  const v = [
    [0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 10],
  ]
  const tris = [
    [v[0], v[2], v[1]], // base, normal (0,0,-1)
    [v[0], v[1], v[3]], // y=0 side, normal (0,-1,0)
    [v[0], v[3], v[2]], // x=0 side, normal (-1,0,0)
    [v[1], v[2], v[3]], // slant, normal (1,1,1)/sqrt(3)
  ]
  const buf = Buffer.alloc(84 + 50 * tris.length)
  buf.write('tetra', 0, 'ascii')
  buf.writeUInt32LE(tris.length, 80)
  let off = 84
  for (const tri of tris) {
    const [p0, p1, p2] = tri
    const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]
    const w = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]]
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    const len = Math.hypot(...n)
    for (const c of n) buf.writeFloatLE(c / len, off), (off += 4)
    for (const p of tri) for (const c of p) buf.writeFloatLE(c, off), (off += 4)
    buf.writeUInt16LE(0, off)
    off += 2
  }
  return buf
})()
{
  const dataP = t.alloc(stlBytes.length)
  t.u8().set(stlBytes, dataP)
  const outP = t.allocU32(1)
  const st = x.smw_import_stl(dataP, stlBytes.length, 0, outP)
  expectOk('import_stl of binary tetra returns Ok', st)
  const stlSolid = t.readU32(outP)
  t.free(dataP)
  t.free(outP)
  const v = t.volume(stlSolid)
  t.check('import_stl tetra volume == 1000/6', near(v, 166.6667, 1), `got=${v}`)
  const outP2 = t.allocU32(1)
  expectFail('import_stl with empty payload -> ErrBadArg',
    x.smw_import_stl(0, 0, 0, outP2), Status.ErrBadArg)
  t.free(outP2)
}

t.finish('p2-io')
