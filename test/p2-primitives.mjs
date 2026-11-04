#!/usr/bin/env node
// P2: primitives, N-way merge, transforms and leak dump -- the exports.cpp
// surface p0/p1 did not cover. Every method gets a happy path with real
// geometry assertions and a failure branch asserting status + message.
//
// Run: node test/p2-primitives.mjs [--wasm <path>]
import { loadWasm, harness, Status, Kind } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

expectOk('smw_init', x.smw_init())

// --- primitives --------------------------------------------------------------

const sphere = t.make(x.smw_make_sphere, 0, 0, 0, 5)
checkVol('sphere volume == 4/3*pi*125', t.volume(sphere), 523.5987755982989, 1)

expectFail('make_sphere with null outId -> ErrNullOut',
  x.smw_make_sphere(0, 0, 0, 5, 0), Status.ErrNullOut)

const cyl = t.make(x.smw_make_cylinder, 0, 0, 0, 3, 10)
checkVol('cylinder volume == pi*9*10', t.volume(cyl), 282.7433388230814, 0.5)
expectFail('make_cylinder with null outId -> ErrNullOut',
  x.smw_make_cylinder(0, 0, 0, 3, 10, 0), Status.ErrNullOut)

const cone = t.make(x.smw_make_cone, 0, 0, 0, 4, 2, 10)
checkVol('cone volume == pi*h/3*(r0^2+r0*r1+r1^2)', t.volume(cone), 293.21537323983896, 0.5)
expectFail('make_cone with null outId -> ErrNullOut',
  x.smw_make_cone(0, 0, 0, 4, 2, 10, 0), Status.ErrNullOut)

const torus = t.make(x.smw_make_torus, 0, 0, 0, 5, 1)
checkVol('torus volume == 2*pi^2*R*r^2', t.volume(torus), 98.69604410989577, 0.5)
expectFail('make_torus with null outId -> ErrNullOut',
  x.smw_make_torus(0, 0, 0, 5, 1, 0), Status.ErrNullOut)

// --- merge_breps ---------------------------------------------------------------

const a = t.make(x.smw_make_box, 0, 0, 0, 10, 10, 10)
const b = t.make(x.smw_make_box, 5, 5, 5, 10, 10, 10)
{
  const idsP = t.allocU32(2)
  t.u32()[idsP >>> 2] = a
  t.u32()[(idsP >>> 2) + 1] = b
  const outP = t.allocU32(1)
  const st = x.smw_merge_breps(idsP, 2, 1, outP) // 1 = SM_BOOLEAN_UNION
  expectOk('merge_breps union returns Ok', st)
  const merged = t.readU32(outP)
  t.free(idsP)
  t.free(outP)
  checkVol('merge_breps union volume == 1875 (1000+1000-125)', t.volume(merged), 1875, 0.5)
  checkVol('merge_breps inputs survive (value semantics)', t.volume(a), 1000, 1e-6)
}
{
  const idsP = t.allocU32(2)
  t.u32()[idsP >>> 2] = a
  t.u32()[(idsP >>> 2) + 1] = b
  const outP = t.allocU32(1)
  const st = x.smw_merge_breps(idsP, 2, 2, outP) // 2 = SM_BOOLEAN_INTERSECTION
  expectOk('merge_breps intersection returns Ok', st)
  const common = t.readU32(outP)
  t.free(idsP)
  t.free(outP)
  checkVol('merge_breps intersection volume == 125', t.volume(common), 125, 0.5)
}
{
  const idsP = t.allocU32(2)
  t.u32()[idsP >>> 2] = a
  t.u32()[(idsP >>> 2) + 1] = b
  const outP = t.allocU32(1)
  expectFail('merge_breps with op=7 -> ErrBadArg',
    x.smw_merge_breps(idsP, 2, 7, outP), Status.ErrBadArg)
  expectFail('merge_breps with n=1 -> ErrBadArg',
    x.smw_merge_breps(idsP, 1, 1, outP), Status.ErrBadArg)
  t.free(idsP)
  t.free(outP)
}

// --- transforms ----------------------------------------------------------------

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)
const faceOfBox = t.getFaces(box)[0]

expectOk('rotate 90deg about Z returns Ok', x.smw_rotate(box, 0, 0, 0, 0, 0, 1, 90))
{
  const bb = t.bbox(box)
  t.check('rotate: tight bbox == [-20,0,0, 0,10,30]',
    bb.every((v, i) => near(v, [-20, 0, 0, 0, 10, 30][i], 1e-6)), `[${bb}]`)
}
expectFail('rotate on a face id -> ErrWrongKind',
  x.smw_rotate(faceOfBox, 0, 0, 0, 0, 0, 1, 90), Status.ErrWrongKind)

expectOk('scale_by_pt 2x about origin returns Ok', x.smw_scale_by_pt(box, 0, 0, 0, 2, 2, 2))
checkVol('scale_by_pt: volume == 8x (48000)', t.volume(box), 48000, 0.5)
expectFail('scale_by_pt on a face id -> ErrWrongKind',
  x.smw_scale_by_pt(faceOfBox, 0, 0, 0, 2, 2, 2), Status.ErrWrongKind)

{
  // Row-major [R|t], pure translation by (5,0,0).
  const mP = t.allocF64(12)
  const m = [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0]
  for (let i = 0; i < 12; i++) t.f64()[(mP >>> 3) + i] = m[i]
  expectOk('transform_matrix translate returns Ok', x.smw_transform_matrix(box, mP))
  t.free(mP)
  const bb = t.bbox(box)
  t.check('transform_matrix: tight bbox == [-35,0,0, 5,20,60] (rotated+scaled box, +5x)',
    bb.every((v, i) => near(v, [-35, 0, 0, 5, 20, 60][i], 1e-6)), `[${bb}]`)
  expectFail('transform_matrix with null matrix -> ErrNullOut',
    x.smw_transform_matrix(box, 0), Status.ErrNullOut)
  expectFail('transform_matrix on a face id -> ErrWrongKind',
    x.smw_transform_matrix(faceOfBox, t.allocF64(12)), Status.ErrWrongKind)
}

{
  // GOTCHA: rotation convention lock-in. smw_transform_matrix takes
  // row-major 3x4 [R|t] with STANDARD column-vector semantics (p' = R*p + t)
  // -- the facade transposes internally to feed SmBrep::Transform, which
  // applies the transposed rotation. Rz(90) on a [0,10]^2 box footprint must
  // land at x in [-10,0], y in [0,10]; the transposed reading would give
  // x in [0,10], y in [-10,0].
  const rbox = t.make(x.smw_make_box, 0, 0, 0, 10, 10, 10)
  const mP = t.allocF64(12)
  const m = [0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0]
  for (let i = 0; i < 12; i++) t.f64()[(mP >>> 3) + i] = m[i]
  expectOk('transform_matrix Rz90 returns Ok', x.smw_transform_matrix(rbox, mP))
  t.free(mP)
  const bb = t.bbox(rbox)
  t.check('transform_matrix Rz90: standard convention, bbox == [-10,0,0, 0,10,10]',
    bb.every((v, i) => near(v, [-10, 0, 0, 0, 10, 10][i], 1e-6)), `[${bb}]`)
}

// --- dump_leaks ------------------------------------------------------------------

{
  const need = x.smw_dump_leaks(0, 0)
  t.check('dump_leaks size query returns > 0', need > 0, `need=${need}`)
  const p = t.alloc(need + 1)
  const n = x.smw_dump_leaks(p, need + 1)
  const dump = t.readCStr(p, n)
  t.free(p)
  t.check('dump_leaks lists live Solid slots',
    dump.includes('kind=Solid') && dump.includes('id='), dump.split('\n')[0])
}

function checkVol(name, got, want, tolPct) {
  const tol = Math.abs(want) * tolPct / 100
  t.check(name, near(got, want, tol), `got=${got} want=${want}±${tol}`)
}

t.finish('p2-primitives')
