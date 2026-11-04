#!/usr/bin/env node
// P2: curve creators, evaluators and edge_to_curve. Evaluator coverage runs
// twice: once on owned Curve slots (natural interval) and once on borrowed
// Edge slots (the edge's trimmed interval).
//
// Run: node test/p2-curves.mjs [--wasm <path>]
import { loadWasm, harness, rebindRuntime, Status, StatusName, Kind } from './lib.mjs'

const wasmArgIdx = process.argv.indexOf('--wasm')
const x = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
const t = harness(x)
const { expectOk, expectFail, near } = t

// --- pre-init gate (separate instance, no smw_init) ------------------------------

{
  // The null-out check precedes the init check (geometry.cpp:188-191), so the
  // gate is only observable through a valid out pointer.
  const x2 = loadWasm(wasmArgIdx >= 0 ? process.argv[wasmArgIdx + 1] : undefined)
  const t2 = harness(x2)
  const outP = t2.allocU32(1)
  const st = x2.smw_make_line_segment(0, 0, 0, 1, 0, 0, outP)
  const ok = st === Status.ErrNotInitialized &&
    x2.smw_last_status() === Status.ErrNotInitialized &&
    t2.readMessage().length > 0
  t2.free(outP)
  t.check('creator before smw_init -> ErrNotInitialized (fresh instance)', ok,
    `status=${StatusName[st] ?? st} msg="${t2.readMessage()}"`)
  rebindRuntime(x)
}

expectOk('smw_init', x.smw_init())

// --- make_line_segment ------------------------------------------------------------

const line = t.make(x.smw_make_line_segment, 0, 0, 0, 10, 0, 0)
{
  const typeP = t.allocU32(1)
  expectOk('curve_type(line) returns Ok', x.smw_curve_type(line, typeP))
  t.check('line curve_type == 0 (line)', t.readU32(typeP) === 0, `type=${t.readU32(typeP)}`)

  const lenP = t.allocF64(1)
  expectOk('curve_length(line) returns Ok', x.smw_curve_length(line, lenP))
  t.check('line length == 10', near(t.readF64(lenP), 10, 1e-6), `len=${t.readF64(lenP)}`)

  const parP = t.allocF64(2)
  expectOk('curve_parameters(line) returns Ok', x.smw_curve_parameters(line, parP))
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  t.check('line parameter interval is non-degenerate', tmin < tmax, `[${tmin}, ${tmax}]`)
  t.free(parP)

  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(line, tmin, ptP)
  const start = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(line, tmax, ptP)
  const end = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(line, (tmin + tmax) / 2, ptP)
  const mid = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('line: point(tmin) == (0,0,0)',
    start.every((v, i) => near(v, [0, 0, 0][i], 1e-6)), `[${start}]`)
  t.check('line: point(tmax) == (10,0,0)',
    end.every((v, i) => near(v, [10, 0, 0][i], 1e-6)), `[${end}]`)
  t.check('line: point(mid) == (5,0,0)',
    mid.every((v, i) => near(v, [5, 0, 0][i], 1e-6)), `[${mid}]`)

  const tanP = t.allocF64(3)
  expectOk('curve_tangent(line) returns Ok', x.smw_curve_tangent(line, (tmin + tmax) / 2, tanP))
  const tan = Array.from(t.f64().subarray(tanP >>> 3, (tanP >>> 3) + 3))
  // curve_tangent returns the parametric DERIVATIVE dP/dt (the kernel's
  // SmApiEvaluateCurve convention), not a unit vector: for this line the
  // derivative is (10,0,0). Assert direction, not magnitude.
  t.check('line tangent is parallel to +X (derivative dP/dt)',
    tan[0] > 0 && near(tan[1], 0, 1e-6) && near(tan[2], 0, 1e-6), `[${tan}]`)

  const closedP = t.allocU32(1)
  expectOk('curve_is_closed(line) returns Ok', x.smw_curve_is_closed(line, closedP))
  t.check('line is not closed', t.readU32(closedP) === 0)
  t.free(tanP)
  t.free(ptP)
  t.free(closedP)
  t.free(lenP)
  t.free(typeP)
}
expectFail('make_line_segment with null outId -> ErrNullOut',
  x.smw_make_line_segment(0, 0, 0, 1, 0, 0, 0), Status.ErrNullOut)

// --- make_circle -------------------------------------------------------------------

const circle = t.make(x.smw_make_circle, 0, 0, 0, 5)
{
  const typeP = t.allocU32(1)
  x.smw_curve_type(circle, typeP)
  t.check('circle curve_type == 3 (bspline NURBS)', t.readU32(typeP) === 3)

  const closedP = t.allocU32(1)
  x.smw_curve_is_closed(circle, closedP)
  t.check('circle is closed', t.readU32(closedP) === 1)

  const lenP = t.allocF64(1)
  x.smw_curve_length(circle, lenP)
  t.check('circle length == 2*pi*5',
    near(t.readF64(lenP), 31.41592653589793, 0.05), `len=${t.readF64(lenP)}`)

  const parP = t.allocF64(2)
  x.smw_curve_parameters(circle, parP)
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(circle, tmin, ptP)
  const start = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(circle, tmax, ptP)
  const end = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(circle, (tmin + tmax) / 2, ptP)
  const mid = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('circle: endpoints coincide (closed)',
    start.every((v, i) => near(v, end[i], 1e-6)), `start=[${start}] end=[${end}]`)
  t.check('circle: midpoint param is 5 from center',
    near(Math.hypot(mid[0], mid[1], mid[2]), 5, 1e-6), `mid=[${mid}]`)
  t.free(parP)
  t.free(ptP)
  t.free(lenP)
  t.free(closedP)
  t.free(typeP)
}
expectFail('make_circle with null outId -> ErrNullOut',
  x.smw_make_circle(0, 0, 0, 5, 0), Status.ErrNullOut)

// --- make_arc -----------------------------------------------------------------------

const arc = t.make(x.smw_make_arc, 0, 0, 0, 10, 0, 90)
{
  const closedP = t.allocU32(1)
  x.smw_curve_is_closed(arc, closedP)
  t.check('quarter arc is not closed', t.readU32(closedP) === 0)

  const lenP = t.allocF64(1)
  x.smw_curve_length(arc, lenP)
  t.check('quarter arc length == pi*10/2',
    near(t.readF64(lenP), 15.707963267948966, 0.05), `len=${t.readF64(lenP)}`)

  const parP = t.allocF64(2)
  x.smw_curve_parameters(arc, parP)
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(arc, tmin, ptP)
  const start = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(arc, tmax, ptP)
  const end = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('arc starts at (10,0,0)',
    start.every((v, i) => near(v, [10, 0, 0][i], 1e-5)), `[${start}]`)
  t.check('arc ends at (0,10,0)',
    end.every((v, i) => near(v, [0, 10, 0][i], 1e-5)), `[${end}]`)
  t.free(parP)
  t.free(ptP)
  t.free(lenP)
  t.free(closedP)
}
expectFail('make_arc with null outId -> ErrNullOut',
  x.smw_make_arc(0, 0, 0, 10, 0, 90, 0), Status.ErrNullOut)

// --- make_helix -----------------------------------------------------------------------

const helix = t.make(x.smw_make_helix, 0, 0, 0, 10, 2, 2, 2.5, 1, 1e-4)
{
  const typeP = t.allocU32(1)
  x.smw_curve_type(helix, typeP)
  t.check('helix curve_type == 3 (bspline)', t.readU32(typeP) === 3)

  const lenP = t.allocF64(1)
  x.smw_curve_length(helix, lenP)
  // Unrolled helix: sqrt((2*pi*r*turns)^2 + height^2) = sqrt(31.416^2 + 100)
  t.check('helix length == sqrt((2*pi*2*2.5)^2 + 10^2)',
    near(t.readF64(lenP), 32.969163244083776, 0.2), `len=${t.readF64(lenP)}`)

  const parP = t.allocF64(2)
  x.smw_curve_parameters(helix, parP)
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(helix, tmax, ptP)
  const end = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('helix ends at z == 10, radius 2 (2.5 turns from +X)',
    near(end[2], 10, 1e-2) && near(Math.hypot(end[0], end[1]), 2, 1e-2),
    `end=[${end}]`)
  t.free(parP)
  t.free(ptP)
  t.free(lenP)
  t.free(typeP)
}
expectFail('make_helix with null outId -> ErrNullOut',
  x.smw_make_helix(0, 0, 0, 10, 2, 2, 2.5, 1, 1e-4, 0), Status.ErrNullOut)

// --- curve_interp_points / curve_approx_points ------------------------------------------

const interpPts = [0, 0, 0, 5, 0, 0, 10, 5, 0, 15, 5, 0, 20, 0, 0]
{
  const ptsP = t.allocF64(interpPts.length)
  t.f64().set(interpPts, ptsP >>> 3)
  const interp = t.make(x.smw_curve_interp_points, ptsP, 5, 1)
  const typeP = t.allocU32(1)
  x.smw_curve_type(interp, typeP)
  t.check('interp curve_type == 3 (bspline)', t.readU32(typeP) === 3)
  let lenP = t.allocF64(1)
  x.smw_curve_length(interp, lenP)
  const len = t.readF64(lenP)
  // Chord path is 5 + sqrt(50) + 5 + sqrt(50) = 24.14; an interpolating cubic
  // through these points is longer than its chord path but stays smooth.
  t.check('interp curve length > chord path (24.14) and bounded',
    len > 24.14 && len < 30, `len=${len}`)
  t.free(lenP)
  t.free(typeP)

  expectFail('curve_interp_points with n=3 -> ErrBadArg',
    x.smw_curve_interp_points(ptsP, 3, 1, t.allocU32(1)), Status.ErrBadArg)
  expectFail('curve_interp_points with paramType=3 -> ErrBadArg',
    x.smw_curve_interp_points(ptsP, 5, 3, t.allocU32(1)), Status.ErrBadArg)

  const approx = t.make(x.smw_curve_approx_points, ptsP, 5)
  x.smw_curve_length(approx, lenP = t.allocF64(1))
  t.check('approx curve has positive length', t.readF64(lenP) > 0)
  t.free(lenP)
  expectFail('curve_approx_points with n=1 -> ErrBadArg',
    x.smw_curve_approx_points(ptsP, 1, t.allocU32(1)), Status.ErrBadArg)
  t.free(ptsP)
}

// --- make_canonical_curve -----------------------------------------------------------------

{
  // Degree-1 NURBS (polyline) over 4 control points: knot instances
  // [0,0,1,2,3,3] from knots [0,1,2,3] x mults [2,1,1,2].
  const ctrl = [0, 0, 0, 10, 0, 0, 10, 10, 0, 0, 10, 0]
  const knots = [0, 1, 2, 3]
  const mults = [2, 1, 1, 2]
  const ptsP = t.allocF64(ctrl.length)
  t.f64().set(ctrl, ptsP >>> 3)
  const knotsP = t.allocF64(4)
  t.f64().set(knots, knotsP >>> 3)
  const multsP = t.allocU32(4)
  t.u32().set(mults, multsP >>> 2)

  const canon = t.make(x.smw_make_canonical_curve,
    ptsP, 4, knotsP, 4, multsP, 4, 0, 0, 1, 0)
  let lenP = t.allocF64(1)
  x.smw_curve_length(canon, lenP)
  t.check('canonical degree-1 curve length == 30 (3 x 10)',
    near(t.readF64(lenP), 30, 1e-6), `len=${t.readF64(lenP)}`)

  const parP = t.allocF64(2)
  x.smw_curve_parameters(canon, parP)
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  t.check('canonical curve parameter range == knot span [0,3]',
    near(tmin, 0, 1e-9) && near(tmax, 3, 1e-9), `[${tmin}, ${tmax}]`)
  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(canon, 1.5, ptP)
  const mid = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('canonical curve: point(1.5) == (10,5,0) (2nd segment midpoint)',
    mid.every((v, i) => near(v, [10, 5, 0][i], 1e-9)), `[${mid}]`)
  t.free(parP)
  t.free(ptP)
  t.free(lenP)

  // Rational variant: same geometry with all weights 1.
  const wtsP = t.allocF64(4)
  t.f64().set([1, 1, 1, 1], wtsP >>> 3)
  const canonR = t.make(x.smw_make_canonical_curve,
    ptsP, 4, knotsP, 4, multsP, 4, wtsP, 4, 1, 0)
  x.smw_curve_length(canonR, lenP = t.allocF64(1))
  t.check('canonical rational variant has identical length 30',
    near(t.readF64(lenP), 30, 1e-6), `len=${t.readF64(lenP)}`)
  t.free(lenP)
  t.free(wtsP)

  expectFail('make_canonical_curve with form=7 -> ErrBadArg',
    x.smw_make_canonical_curve(ptsP, 4, knotsP, 4, multsP, 4, 0, 0, 1, 7,
      t.allocU32(1)), Status.ErrBadArg)
  expectFail('make_canonical_curve with null points -> ErrBadArg',
    x.smw_make_canonical_curve(0, 4, knotsP, 4, multsP, 4, 0, 0, 1, 0,
      t.allocU32(1)), Status.ErrBadArg)
  t.free(ptsP)
  t.free(knotsP)
  t.free(multsP)
}

// --- surface_from_points -------------------------------------------------------------------

{
  // 4x4 grid over the unit-scale XY plane with a mild z ramp.
  const rows = 4, cols = 4
  const pts = []
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      pts.push(i * 3, j * 3, i * 0.1 + j * 0.2)
    }
  }
  const ptsP = t.allocF64(rows * cols * 3)
  t.f64().set(pts, ptsP >>> 3)
  const srf = t.make(x.smw_surface_from_points, ptsP, rows * cols, rows, cols)
  t.check('surface_from_points stores a Surface slot (live Surface == 1)',
    x.smw_live_count(Kind.Surface) === 1,
    `live=${x.smw_live_count(Kind.Surface)}`)
  expectOk('surface release returns Ok', x.smw_release(srf))
  t.check('released surface leaves live Surface == 0',
    x.smw_live_count(Kind.Surface) === 0)
  expectFail('surface_from_points with rows*cols != n -> ErrBadArg',
    x.smw_surface_from_points(ptsP, rows * cols, 3, cols, t.allocU32(1)),
    Status.ErrBadArg)
  expectFail('surface_from_points with null points -> ErrBadArg',
    x.smw_surface_from_points(0, rows * cols, rows, cols, t.allocU32(1)),
    Status.ErrBadArg)
  t.free(ptsP)
}

// --- evaluators on Edge slots + edge_to_curve --------------------------------------------------

const box = t.make(x.smw_make_box, 0, 0, 0, 10, 20, 30)
{
  const edges = t.getEdges(box)
  t.check('box has 12 edges', edges.length === 12, `n=${edges.length}`)
  const e0 = edges[0]

  const v6 = t.edgeVertices(e0)
  const v0 = [v6[0], v6[1], v6[2]]
  const v1 = [v6[3], v6[4], v6[5]]
  const chord = Math.hypot(v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2])
  t.check('edge_vertices endpoints are box corners',
    [v0[0], v1[0]].every((c) => near(c, 0, 1e-9) || near(c, 10, 1e-9)) &&
    [v0[1], v1[1]].every((c) => near(c, 0, 1e-9) || near(c, 20, 1e-9)) &&
    [v0[2], v1[2]].every((c) => near(c, 0, 1e-9) || near(c, 30, 1e-9)),
    `v0=[${v0}] v1=[${v1}]`)

  const lenP = t.allocF64(1)
  expectOk('curve_length(edge) returns Ok', x.smw_curve_length(e0, lenP))
  t.check('edge length == endpoint distance (straight box edge)',
    near(t.readF64(lenP), chord, 1e-6), `len=${t.readF64(lenP)} chord=${chord}`)

  const parP = t.allocF64(2)
  x.smw_curve_parameters(e0, parP)
  const tmin = t.f64()[parP >>> 3]
  const tmax = t.f64()[(parP >>> 3) + 1]
  const ptP = t.allocF64(3)
  x.smw_curve_point_at_param(e0, tmin, ptP)
  const start = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  x.smw_curve_point_at_param(e0, tmax, ptP)
  const end = Array.from(t.f64().subarray(ptP >>> 3, (ptP >>> 3) + 3))
  t.check('edge: point(tmin) == start vertex',
    start.every((v, i) => near(v, v0[i], 1e-6)), `[${start}] vs [${v0}]`)
  t.check('edge: point(tmax) == end vertex',
    end.every((v, i) => near(v, v1[i], 1e-6)), `[${end}] vs [${v1}]`)

  const tanP = t.allocF64(3)
  x.smw_curve_tangent(e0, (tmin + tmax) / 2, tanP)
  const tan = Array.from(t.f64().subarray(tanP >>> 3, (tanP >>> 3) + 3))
  const tanLen = Math.hypot(...tan)
  const dir = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]]
  const dirLen = Math.hypot(...dir)
  const dot = (tan[0] * dir[0] + tan[1] * dir[1] + tan[2] * dir[2]) / (tanLen * dirLen)
  t.check('edge tangent is parallel to the endpoint direction',
    near(Math.abs(dot), 1, 1e-6), `dot=${dot}`)

  const closedP = t.allocU32(1)
  x.smw_curve_is_closed(e0, closedP)
  t.check('box edge is not closed', t.readU32(closedP) === 0)

  const typeP = t.allocU32(1)
  x.smw_curve_type(e0, typeP)
  t.check('box edge curve_type == 0 (line)', t.readU32(typeP) === 0)

  // edge_to_curve: edge -> borrowed curve slot, curve -> identity.
  const outP = t.allocU32(1)
  expectOk('edge_to_curve(edge) returns Ok', x.smw_edge_to_curve(e0, outP))
  const curveOfEdge = t.readU32(outP)
  t.check('edge_to_curve(edge) yields a different (Curve) id',
    curveOfEdge !== 0 && curveOfEdge !== e0, `edge=${e0} curve=${curveOfEdge}`)
  x.smw_curve_type(curveOfEdge, typeP)
  t.check('edge_to_curve result evaluates as a line', t.readU32(typeP) === 0)
  expectOk('edge_to_curve(curve) returns Ok', x.smw_edge_to_curve(curveOfEdge, outP))
  t.check('edge_to_curve(curve) is the identity',
    t.readU32(outP) === curveOfEdge)
  expectOk('edge_to_curve(line slot) returns Ok', x.smw_edge_to_curve(line, outP))
  t.check('edge_to_curve(owned line) is the identity', t.readU32(outP) === line)
  t.free(outP)

  // Evaluator failure paths.
  expectFail('curve_type on unknown id -> ErrBadId',
    x.smw_curve_type(999999, typeP), Status.ErrBadId)
  expectFail('curve_length on solid id -> ErrWrongKind',
    x.smw_curve_length(box, lenP), Status.ErrWrongKind)
  expectFail('curve_length on unknown id -> ErrBadId',
    x.smw_curve_length(999999, lenP), Status.ErrBadId)
  expectFail('curve_point_at_param on unknown id -> ErrBadId',
    x.smw_curve_point_at_param(999999, 0, ptP), Status.ErrBadId)
  expectFail('curve_tangent on unknown id -> ErrBadId',
    x.smw_curve_tangent(999999, 0, tanP), Status.ErrBadId)
  expectFail('curve_is_closed on unknown id -> ErrBadId',
    x.smw_curve_is_closed(999999, closedP), Status.ErrBadId)
  expectFail('curve_parameters on unknown id -> ErrBadId',
    x.smw_curve_parameters(999999, parP), Status.ErrBadId)
  expectFail('edge_to_curve on solid id -> ErrWrongKind',
    x.smw_edge_to_curve(box, t.allocU32(1)), Status.ErrWrongKind)
  expectFail('edge_to_curve on unknown id -> ErrBadId',
    x.smw_edge_to_curve(999999, t.allocU32(1)), Status.ErrBadId)

  t.free(typeP)
  t.free(closedP)
  t.free(tanP)
  t.free(ptP)
  t.free(parP)
  t.free(lenP)
}

t.finish('p2-curves')
