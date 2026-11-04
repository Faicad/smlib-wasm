#!/usr/bin/env node
// P2: profile-based creators -- planar_faces (consumes its curves),
// linear_sweep, rotational_sweep, loft (degree 1 and 3), section_plane
// (two-call protocol, owned result curves).
//
// Run: node test/p2-sweeps.mjs [--wasm <path>]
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

const probeBox = t.make(x.smw_make_box, 0, 0, 0, 5, 5, 5)

// --- planar_faces -------------------------------------------------------------------

{
  const seg = [
    t.make(x.smw_make_line_segment, 0, 0, 0, 10, 0, 0),
    t.make(x.smw_make_line_segment, 10, 0, 0, 10, 10, 0),
    t.make(x.smw_make_line_segment, 10, 10, 0, 0, 10, 0),
    t.make(x.smw_make_line_segment, 0, 10, 0, 0, 0, 0),
  ]
  const idsP = idBuf(seg)

  // Failure branches run while the curves are still live so the id checks
  // exercise the resolve path, not the consumption path.
  expectFail('planar_faces with null outId -> ErrNullOut',
    x.smw_planar_faces(idsP, 4, 0), Status.ErrNullOut)
  expectFail('planar_faces with null ids -> ErrBadArg',
    x.smw_planar_faces(0, 4, t.allocU32(1)), Status.ErrBadArg)
  expectFail('planar_faces with n=0 -> ErrBadArg',
    x.smw_planar_faces(idsP, 0, t.allocU32(1)), Status.ErrBadArg)
  expectFail('planar_faces with unknown curve id -> ErrBadId',
    x.smw_planar_faces(idBuf([999999]), 1, t.allocU32(1)), Status.ErrBadId)
  expectFail('planar_faces with a solid id -> ErrWrongKind',
    x.smw_planar_faces(idBuf([probeBox]), 1, t.allocU32(1)), Status.ErrWrongKind)

  const sheet = t.make(x.smw_planar_faces, idsP, 4)
  t.check('planar_faces sheet has exactly one face',
    t.getFaces(sheet).length === 1, `n=${t.getFaces(sheet).length}`)
  const l = t.faceLoops(t.getFaces(sheet)[0])
  t.check('sheet face has one loop of the 4 segments',
    l.nL === 1 && l.nO === 4, `nL=${l.nL} nO=${l.nO}`)
  t.check('planar_faces square area == 100',
    near(t.area(sheet), 100, 0.5), `area=${t.area(sheet)}`)
  const manP = t.allocU32(1)
  expectOk('brep_is_manifold(sheet) returns Ok', x.smw_brep_is_manifold(sheet, manP))
  t.check('planar sheet is not a manifold solid', t.readU32(manP) === 0)
  t.free(manP)

  // Success consumed the curves: tombstoned ids resolve as ErrBadId.
  expectFail('planar_faces consumed its curves -> ErrBadId',
    x.smw_curve_length(seg[0], t.allocF64(1)), Status.ErrBadId)
  t.check('no owned Curve slots survive planar_faces',
    x.smw_live_count(Kind.Curve) === 0,
    `live=${x.smw_live_count(Kind.Curve)}`)

  // Brep-owned (borrowed) curves are accepted: ownership transfers to the
  // result through the curve's owner back-pointer (~SmEdge deletes a curve
  // only when it still owns it). Failure leaves the borrowed slot live.
  const borrowed = t.make(x.smw_edge_to_curve, t.getEdges(probeBox)[0])
  expectFail('planar_faces with an open borrowed curve fails (open loop)',
    x.smw_planar_faces(idBuf([borrowed]), 1, t.allocU32(1)), Status.ErrKernel)
  const borrowedLenP = t.allocF64(1)
  t.check('failed planar_faces leaves the borrowed curve slot live',
    x.smw_curve_length(borrowed, borrowedLenP) === Status.Ok)
  t.free(borrowedLenP)

  // Success with a borrowed CLOSED curve: the source solid stays intact, the
  // borrowed slot stays live (its object moved to the result), and the new
  // sheet carries the geometry.
  const circ = t.make(x.smw_make_circle, 0, 0, 0, 5)
  const cyl = t.make(x.smw_linear_sweep, idBuf([circ]), 1, 0, 0, 1, 10, 1)
  const closedBorrowed = (() => {
    for (const e of t.getEdges(cyl)) {
      const cP = t.allocU32(1)
      if (x.smw_edge_to_curve(e, cP) !== Status.Ok) { t.free(cP); continue }
      const c = t.readU32(cP)
      t.free(cP)
      const closedP = t.allocU32(1)
      const closed = x.smw_curve_is_closed(c, closedP) === Status.Ok &&
        t.readU32(closedP) === 1
      t.free(closedP)
      if (closed) return c
    }
    throw new Error('no closed edge on cylinder')
  })()
  const bSheet = t.make(x.smw_planar_faces, idBuf([closedBorrowed]), 1)
  t.check('planar_faces of a borrowed circle -> disc area pi*25',
    near(t.area(bSheet), 78.53981633974483, 0.5), `area=${t.area(bSheet)}`)
  const bLenP = t.allocF64(1)
  t.check('borrowed slot stays live after the transfer',
    x.smw_curve_length(closedBorrowed, bLenP) === Status.Ok)
  t.free(bLenP)
  t.check('source cylinder intact after its curve transferred',
    near(t.volume(cyl), 785.3981633974483, 1), `V=${t.volume(cyl)}`)
}

// --- linear_sweep -------------------------------------------------------------------

{
  const circle = t.make(x.smw_make_circle, 0, 0, 0, 5)
  const cP = idBuf([circle])
  const cyl = t.make(x.smw_linear_sweep, cP, 1, 0, 0, 1, 10, 1)
  t.check('linear_sweep of a circle -> cylinder volume pi*25*10',
    near(t.volume(cyl), 785.3981633974483, 1), `V=${t.volume(cyl)}`)
  const b = t.bbox(cyl)
  t.check('linear_sweep bbox is [-5,-5,0, 5,5,10]',
    b.every((v, i) => near(v, [-5, -5, 0, 5, 5, 10][i], 1e-3)), `[${b}]`)
  const manP = t.allocU32(1)
  expectOk('brep_is_manifold(cyl) returns Ok', x.smw_brep_is_manifold(cyl, manP))
  t.check('swept cylinder is a manifold solid', t.readU32(manP) === 1)
  t.free(manP)

  // Negative distance sweeps along -dir.
  const down = t.make(x.smw_linear_sweep, cP, 1, 0, 0, 1, -10, 1)
  const db = t.bbox(down)
  t.check('linear_sweep with negative dist sweeps the other way',
    near(t.volume(down), 785.3981633974483, 1) &&
    near(db[2], -10, 1e-3) && near(db[5], 0, 1e-3),
    `V=${t.volume(down)} bbox=[${db}]`)

  // The kernel copies its input, so the profile curve survives.
  expectOk('curve_length(profile) still Ok after sweep',
    x.smw_curve_length(circle, t.allocF64(1)))

  expectFail('linear_sweep with zero direction -> ErrBadArg',
    x.smw_linear_sweep(cP, 1, 0, 0, 0, 10, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('linear_sweep with null ids -> ErrBadArg',
    x.smw_linear_sweep(0, 1, 0, 0, 1, 10, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('linear_sweep with n=0 -> ErrBadArg',
    x.smw_linear_sweep(cP, 0, 0, 0, 1, 10, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('linear_sweep with unknown curve -> ErrBadId',
    x.smw_linear_sweep(idBuf([999999]), 1, 0, 0, 1, 10, 1, t.allocU32(1)),
    Status.ErrBadId)
  expectFail('linear_sweep with a solid id -> ErrWrongKind',
    x.smw_linear_sweep(idBuf([probeBox]), 1, 0, 0, 1, 10, 1, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('linear_sweep with null outId -> ErrNullOut',
    x.smw_linear_sweep(cP, 1, 0, 0, 1, 10, 1, 0), Status.ErrNullOut)
}

// --- rotational_sweep ---------------------------------------------------------------

{
  const line = t.make(x.smw_make_line_segment, 5, 0, 0, 5, 0, 10)
  const lP = idBuf([line])
  const cyl = t.make(x.smw_rotational_sweep, lP, 1, 0, 0, 0, 0, 0, 1, 360, 1)
  // Revolving an OPEN profile whose endpoints are off-axis cannot be capped
  // into a solid: the result is the open cylindrical tube (side surface
  // only). Volume 0 + lateral area 2*pi*r*h = 314.159 proves the sweep.
  t.check('rotational_sweep of an off-axis line yields an open tube (V == 0)',
    near(t.volume(cyl), 0, 1e-6), `V=${t.volume(cyl)}`)
  t.check('rotational_sweep tube area == 2*pi*5*10 (314.159)',
    near(t.area(cyl), 314.1592653589793, 0.6), `area=${t.area(cyl)}`)
  const b = t.bbox(cyl)
  t.check('rotational_sweep bbox is [-5,-5,0, 5,5,10]',
    b.every((v, i) => near(v, [-5, -5, 0, 5, 5, 10][i], 1e-3)), `[${b}]`)

  expectOk('curve_length(profile) still Ok after revolve',
    x.smw_curve_length(line, t.allocF64(1)))

  expectFail('rotational_sweep with zero axis -> ErrBadArg',
    x.smw_rotational_sweep(lP, 1, 0, 0, 0, 0, 0, 0, 360, 1, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('rotational_sweep with null ids -> ErrBadArg',
    x.smw_rotational_sweep(0, 1, 0, 0, 0, 0, 0, 1, 360, 1, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('rotational_sweep with unknown curve -> ErrBadId',
    x.smw_rotational_sweep(idBuf([999999]), 1, 0, 0, 0, 0, 0, 1, 360, 1,
      t.allocU32(1)), Status.ErrBadId)
  expectFail('rotational_sweep with a solid id -> ErrWrongKind',
    x.smw_rotational_sweep(idBuf([probeBox]), 1, 0, 0, 0, 0, 0, 1, 360, 1,
      t.allocU32(1)), Status.ErrWrongKind)
  expectFail('rotational_sweep with null outId -> ErrNullOut',
    x.smw_rotational_sweep(lP, 1, 0, 0, 0, 0, 0, 1, 360, 1, 0), Status.ErrNullOut)
}

// --- loft ---------------------------------------------------------------------------

{
  const c1 = t.make(x.smw_make_circle, 0, 0, 0, 5)
  const c2 = t.make(x.smw_make_circle, 0, 0, 10, 5)
  const countsP = idBuf([1, 1])
  const curvesP = idBuf([c1, c2])

  // Degree 3 mirrors the legacy adapter's non-ruled skin (smlibKernel.ts:981).
  const lofted = t.make(x.smw_loft, countsP, 2, curvesP, 2, 3, 1)
  t.check('loft between two r=5 circles -> volume pi*25*10',
    near(t.volume(lofted), 785.3981633974483, 5), `V=${t.volume(lofted)}`)
  const ruled = t.make(x.smw_loft, countsP, 2, curvesP, 2, 1, 1)
  t.check('ruled loft (degree 1) has the same volume',
    near(t.volume(ruled), 785.3981633974483, 2), `V=${t.volume(ruled)}`)

  // The skin primitive copies its profiles, so the input curves survive.
  expectOk('curve_length(profile) still Ok after loft',
    x.smw_curve_length(c1, t.allocF64(1)))

  expectFail('loft with 1 profile -> ErrBadArg',
    x.smw_loft(countsP, 1, curvesP, 2, 3, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('loft with degree 4 -> ErrBadArg',
    x.smw_loft(countsP, 2, curvesP, 2, 4, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('loft with degree 0 -> ErrBadArg',
    x.smw_loft(countsP, 2, curvesP, 2, 0, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('loft with counts not summing to nCurves -> ErrBadArg',
    x.smw_loft(idBuf([2, 2]), 2, curvesP, 2, 3, 1, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('loft with an empty profile -> ErrBadArg',
    x.smw_loft(idBuf([0, 2]), 2, curvesP, 2, 3, 1, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('loft with null counts -> ErrBadArg',
    x.smw_loft(0, 2, curvesP, 2, 3, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('loft with null curve ids -> ErrBadArg',
    x.smw_loft(countsP, 2, 0, 2, 3, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('loft with unknown curve -> ErrBadId',
    x.smw_loft(countsP, 2, idBuf([c1, 999999]), 2, 3, 1, t.allocU32(1)),
    Status.ErrBadId)
  expectFail('loft with a solid id -> ErrWrongKind',
    x.smw_loft(countsP, 2, idBuf([c1, probeBox]), 2, 3, 1, t.allocU32(1)),
    Status.ErrWrongKind)
  expectFail('loft with null outId -> ErrNullOut',
    x.smw_loft(countsP, 2, curvesP, 2, 3, 1, 0), Status.ErrNullOut)
}

// --- section_plane ------------------------------------------------------------------

{
  const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)
  const cntP = t.allocU32(1)
  expectOk('section_plane size query returns Ok',
    x.smw_section_plane(box, 0, 0, 15, 0, 0, 1, 0, 0, cntP))
  const nSec = t.readU32(cntP)
  t.check('box section at z=15 reports at least 1 curve',
    nSec >= 1 && nSec <= 4, `n=${nSec}`)

  const bufP = t.allocU32(4)
  const liveBefore = x.smw_live_count(Kind.Curve)
  expectOk('section_plane full call returns Ok',
    x.smw_section_plane(box, 0, 0, 15, 0, 0, 1, bufP, 4, cntP))
  const nSec2 = t.readU32(cntP)
  t.check('section count is stable across the two calls', nSec2 === nSec,
    `${nSec} vs ${nSec2}`)
  // Copy the ids out before any further allocation can detach the view.
  const secIds = Array.from(t.u32().subarray(bufP >>> 2, (bufP >>> 2) + nSec2))

  let perimeter = 0
  const lenP = t.allocF64(1)
  for (const id of secIds) {
    expectOk(`curve_length(section curve ${id}) returns Ok`,
      x.smw_curve_length(id, lenP))
    perimeter += t.readF64(lenP)
  }
  t.free(lenP)
  t.check('section curves cover the 10x20 rectangle perimeter 60',
    near(perimeter, 60, 0.5), `perimeter=${perimeter} n=${nSec2}`)
  t.check('section curves are owned Curve slots',
    x.smw_live_count(Kind.Curve) === liveBefore + nSec2,
    `live=${x.smw_live_count(Kind.Curve)} before=${liveBefore}`)

  // A plane that misses the solid is Ok with count 0.
  expectOk('section_plane above the box returns Ok',
    x.smw_section_plane(box, 0, 0, 100, 0, 0, 1, bufP, 4, cntP))
  t.check('missing plane yields 0 curves', t.readU32(cntP) === 0)

  expectFail('section_plane with zero normal -> ErrBadArg',
    x.smw_section_plane(box, 0, 0, 15, 0, 0, 0, bufP, 4, cntP), Status.ErrBadArg)
  expectFail('section_plane with null outCount -> ErrNullOut',
    x.smw_section_plane(box, 0, 0, 15, 0, 0, 1, bufP, 4, 0), Status.ErrNullOut)
  expectFail('section_plane on unknown id -> ErrBadId',
    x.smw_section_plane(999999, 0, 0, 15, 0, 0, 1, bufP, 4, cntP),
    Status.ErrBadId)
  expectFail('section_plane on a face id -> ErrWrongKind',
    x.smw_section_plane(t.getFaces(box)[0], 0, 0, 15, 0, 0, 1, bufP, 4, cntP),
    Status.ErrWrongKind)
  expectFail('section_plane with capacity 0 -> ErrBadArg',
    x.smw_section_plane(box, 0, 0, 15, 0, 0, 1, t.allocU32(1), 0, cntP),
    Status.ErrBadArg)
  t.free(bufP)
  t.free(cntP)
}

t.finish('p2-sweeps')
