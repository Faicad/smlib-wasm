// TS wrapper smoke: exercises the public surface of dist/index.js against the
// linked wasm. Companion to the p2-* C-ABI tests: this file proves the typed
// layer (brands, copy-out buffers, two-call protocols, error translation), not
// the facade itself.
//
// Run: node test/ts-smoke.mjs   (requires `npm run build:ts` first)
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  SmlibError,
  SmlibKernel,
  smwImports,
  SmwKind,
  SmwStatus,
} from '../dist/index.js'

const wasmPath = fileURLToPath(
  new URL('../build/out/smlib_wasm.wasm', import.meta.url))

let passed = 0
let failed = 0
const failures = []

const near = (a, b, tol) => Math.abs(a - b) <= tol

const check = (name, cond, detail = '') => {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    failures.push(name)
    console.log(`FAIL  ${name}  -- ${detail}`)
  }
}

const throwsSmlib = (name, fn, wantStatus, wantName) => {
  try {
    fn()
    check(name, false, 'did not throw')
  } catch (e) {
    if (e instanceof SmlibError) {
      const okStatus = e.status === wantStatus
      const okName = wantName === undefined || e.statusName === wantName
      check(name, okStatus && okName,
        `status=${e.status}(${e.statusName}) want=${wantStatus} msg=${e.message}`)
    } else {
      check(name, false, `non-SmlibError: ${e}`)
    }
  }
}

const k = await SmlibKernel.create({ kind: 'nodePath', path: wasmPath })

// --- load / eh -------------------------------------------------------------------
check('kernel created, probeEh() === 0', k.probeEh() === 0, `probeEh=${k.probeEh()}`)

// --- primitives ------------------------------------------------------------------
const box = k.makeBox(0, 0, 0, 10, 10, 10)
check('makeBox volume 1000', near(k.volume(box), 1000, 1e-6), `V=${k.volume(box)}`)

const sphere = k.makeSphere(0, 0, 0, 5)
check('makeSphere r5 volume 4/3*pi*125',
  near(k.volume(sphere), 523.5987756, 0.01), `V=${k.volume(sphere)}`)

const cyl = k.makeCylinder(0, 0, 0, 3, 10)
check('makeCylinder r3 h10 volume 90*pi',
  near(k.volume(cyl), 282.7433388, 0.01), `V=${k.volume(cyl)}`)

const cone = k.makeCone(0, 0, 0, 4, 2, 10)
check('makeCone r4/r2 h10 volume 293.215',
  near(k.volume(cone), 293.2153732, 0.01), `V=${k.volume(cone)}`)

const torus = k.makeTorus(0, 0, 0, 5, 1)
check('makeTorus R5 r1 volume 98.696',
  near(k.volume(torus), 98.6960441, 0.01), `V=${k.volume(torus)}`)

const boxB = k.makeBox(5, 5, 5, 10, 10, 10)
check('fuse overlapping boxes 1875 (2000-125)', near(k.volume(k.fuse(box, boxB)), 1875, 0.5))
check('cut overlapping boxes 875', near(k.volume(k.cut(box, boxB)), 875, 1e-3))
check('common overlapping boxes 125', near(k.volume(k.common(box, boxB)), 125, 1e-3))
check('mergeBreps union 1875 (2000-125)',
  near(k.volume(k.mergeBreps([box, boxB], 1)), 1875, 0.5))

// --- transforms ------------------------------------------------------------------
k.translate(box, 5, 5, 5)
{
  const b = k.bbox(box)
  check('translate moved bbox to [5,5,5,15,15,15]',
    b.min.every((v, i) => near(v, [5, 5, 5][i], 1e-6)) &&
    b.max.every((v, i) => near(v, [15, 15, 15][i], 1e-6)), JSON.stringify(b))
}
k.translate(box, -5, -5, -5)

k.rotate(box, 0, 0, 0, 0, 0, 1, 90)
{
  const b = k.bbox(box)
  check('rotate 90 about Z maps bbox to [-10,0,0,0,10,10]',
    b.min.every((v, i) => near(v, [-10, 0, 0][i], 1e-6)) &&
    b.max.every((v, i) => near(v, [0, 10, 10][i], 1e-6)), JSON.stringify(b))
}
k.rotate(box, 0, 0, 0, 0, 0, 1, -90)

k.scaleByPoint(box, 0, 0, 0, 2)
check('scaleByPoint x2 volume 8000', near(k.volume(box), 8000, 1e-3), `V=${k.volume(box)}`)
k.scaleByPoint(box, 0, 0, 0, 0.5)

k.transformMatrix(box, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0])
check('identity transformMatrix keeps volume 1000', near(k.volume(box), 1000, 1e-6))

// --- curves ----------------------------------------------------------------------
const line = k.makeLineSegment([0, 0, 0], [10, 0, 0])
check('makeLineSegment length 10', near(k.curveLength(line), 10, 1e-9))
{
  const [t0, t1] = k.curveParameters(line)
  check('line parameter interval is non-degenerate', t0 < t1, `[${t0}, ${t1}]`)
  const start = k.curvePointAtParam(line, t0)
  const end = k.curvePointAtParam(line, t1)
  check('line: point(tmin) == (0,0,0)',
    start.every((v, i) => near(v, [0, 0, 0][i], 1e-6)), `[${start}]`)
  check('line: point(tmax) == (10,0,0)',
    end.every((v, i) => near(v, [10, 0, 0][i], 1e-6)), `[${end}]`)
  const tan = k.curveTangent(line, (t0 + t1) / 2)
  check('line tangent is parallel to +X (derivative dP/dt)',
    tan[0] > 0 && near(tan[1], 0, 1e-6) && near(tan[2], 0, 1e-6), `[${tan}]`)
}

const circle = k.makeCircle([0, 0, 0], 5)
check('circle length 10*pi', near(k.curveLength(circle), 31.41592653589793, 0.05),
  `len=${k.curveLength(circle)}`)
check('circle is closed', k.curveIsClosed(circle))
{
  const [t0, t1] = k.curveParameters(circle)
  const start = k.curvePointAtParam(circle, t0)
  const end = k.curvePointAtParam(circle, t1)
  const mid = k.curvePointAtParam(circle, (t0 + t1) / 2)
  check('circle: endpoints coincide (closed)',
    start.every((v, i) => near(v, end[i], 1e-6)), `start=[${start}] end=[${end}]`)
  check('circle: midpoint param stays on the radius-5 circle',
    near(Math.hypot(mid[0], mid[1], mid[2]), 5, 1e-6), `mid=[${mid}]`)
}

const arc = k.makeArc([0, 0, 0], 10, 0, 90)
check('quarter arc r10 length pi*10/2',
  near(k.curveLength(arc), 15.707963267948966, 0.05), `len=${k.curveLength(arc)}`)
{
  const [t0, t1] = k.curveParameters(arc)
  const start = k.curvePointAtParam(arc, t0)
  const end = k.curvePointAtParam(arc, t1)
  check('arc starts at (10,0,0)',
    start.every((v, i) => near(v, [10, 0, 0][i], 1e-5)), `[${start}]`)
  check('arc ends at (0,10,0)',
    end.every((v, i) => near(v, [0, 10, 0][i], 1e-5)), `[${end}]`)
}

const helix = k.makeHelix([0, 0, 0], 10, 2, 2, 2.5, true, 1e-4)
check('helix length ~32.969', near(k.curveLength(helix), 32.96902076025474, 1e-3),
  `len=${k.curveLength(helix)}`)

const square = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]]
const interp = k.curveInterpPoints(square, 1)
{
  const len = k.curveLength(interp)
  check('interpolated square-rim curve length covers the chord path (30) without running away',
    len >= 30 - 1e-6 && len < 45, `len=${len}`)
  check('interp curve through 4 distinct corners is open', !k.curveIsClosed(interp))
}

const approx = k.curveApproxPoints(square)
{
  const len = k.curveLength(approx)
  check('approximated curve length stays in a sane range (25..40)', len > 25 && len < 40,
    `len=${len}`)
}

const canon = k.makeCanonicalCurve(
  square, [0, 1, 2, 3], [2, 1, 1, 2], undefined, 1, 0)
check('canonical degree-1 curve length 30', near(k.curveLength(canon), 30, 1e-6),
  `len=${k.curveLength(canon)}`)
{
  const [t0, t1] = k.curveParameters(canon)
  check('canonical parameter interval is [0,3]',
    near(t0, 0, 1e-9) && near(t1, 3, 1e-9), `[${t0}, ${t1}]`)
  const p = k.curvePointAtParam(canon, 1.5)
  check('canonical point(1.5) == (10,5,0)',
    p.every((v, i) => near(v, [10, 5, 0][i], 1e-9)), `[${p}]`)
}

// --- planar_faces (consumes) -------------------------------------------------------
{
  const seg = [
    k.makeLineSegment([0, 0, 0], [10, 0, 0]),
    k.makeLineSegment([10, 0, 0], [10, 10, 0]),
    k.makeLineSegment([10, 10, 0], [0, 10, 0]),
    k.makeLineSegment([0, 10, 0], [0, 0, 0]),
  ]
  const sheet = k.planarFaces(seg)
  check('planarFaces sheet area 100', near(k.area(sheet), 100, 0.5), `A=${k.area(sheet)}`)
  check('planarFaces sheet has exactly one face', k.faces(sheet).length === 1,
    `n=${k.faces(sheet).length}`)
  throwsSmlib('consumed curve is gone (ErrBadId on release)',
    () => k.release(seg[0]), SmwStatus.ErrBadId, 'ErrBadId')

  const lone = k.makeLineSegment([0, 0, 0], [10, 0, 0])
  throwsSmlib('planarFaces of a single open line fails at the kernel',
    () => k.planarFaces([lone]), SmwStatus.ErrKernel, 'ErrKernel')
  check('failed planarFaces leaves the curve alive (length 10)',
    near(k.curveLength(lone), 10, 1e-9))
}

// --- sweeps / loft ------------------------------------------------------------------
{
  const c1 = k.makeCircle([0, 0, 0], 5)
  const solid = k.linearSweep([c1], [0, 0, 1], 10, true)
  check('linearSweep circle r5 h10 volume 250*pi',
    near(k.volume(solid), 785.3981633974483, 1), `V=${k.volume(solid)}`)
  check('linearSweep result is manifold', k.isManifold(solid))
  check('linearSweep copies its profile (curve survives)',
    near(k.curveLength(c1), 31.41592653589793, 0.05))

  const profile = k.makeLineSegment([5, 0, 0], [5, 0, 10])
  const tube = k.rotationalSweep([profile], [0, 0, 0], [0, 0, 1], 360, true)
  check('rotationalSweep of an open off-axis profile is an open tube (V=0)',
    near(k.volume(tube), 0, 1e-6), `V=${k.volume(tube)}`)
  check('tube side area 2*pi*r*h', near(k.area(tube), 314.1592653589793, 0.6),
    `A=${k.area(tube)}`)

  const lo1 = k.makeCircle([0, 0, 0], 5)
  const lo2 = k.makeCircle([0, 0, 10], 5)
  const lofted = k.loft([1, 1], [lo1, lo2], 3, true)
  check('loft (degree 3) two circles volume 250*pi',
    near(k.volume(lofted), 785.3981633974483, 5), `V=${k.volume(lofted)}`)
  const ruled = k.loft([1, 1], [lo1, lo2], 1, true)
  check('ruled loft (degree 1) has the same volume',
    near(k.volume(ruled), 785.3981633974483, 2), `V=${k.volume(ruled)}`)
}

// --- topology ------------------------------------------------------------------------
{
  const faces = k.faces(box)
  check('box has 6 faces', faces.length === 6, `n=${faces.length}`)
  const edges = k.edges(box)
  check('box has 12 edges', edges.length === 12, `n=${edges.length}`)

  const loops = k.faceLoops(faces[0])
  check('box face has 1 loop', loops.numLoops === 1 && loops.loops.length === 1,
    `nL=${loops.numLoops}`)
  check('box face loop has 4 edges',
    loops.loops[0].edges.length === 4 && loops.loops[0].edgeCount === 4,
    `n=${loops.loops[0]?.edges.length}`)
  check('face loop edges are shared with edges()',
    loops.loops[0].edges.every((e) => edges.includes(e)))
  check('face loop carries per-edge orientation flags',
    loops.loops[0].forward.length === 4 &&
    loops.loops[0].forward.every((f) => typeof f === 'boolean'))

  const [v0, v1] = k.edgeVertices(edges[0])
  check('edgeVertices returns 10-separated endpoints',
    near(Math.hypot(v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]), 10, 1e-6),
    `[${v0}] [${v1}]`)

  const eb = k.edgeBBox(edges[0])
  check('edgeBBox within the box extents',
    eb.min.every((v) => v >= -1e-6) && eb.max.every((v) => v <= 10 + 1e-6),
    JSON.stringify(eb))

  const curve = k.edgeToCurve(edges[0])
  check('edgeToCurve yields a usable curve (length 10)',
    near(k.curveLength(curve), 10, 1e-6), `len=${k.curveLength(curve)}`)
  check('curveLength accepts an EdgeId directly',
    near(k.curveLength(edges[0]), 10, 1e-6))
}

// --- face / surface queries --------------------------------------------------------------
{
  const faces = k.faces(box)
  const centroids = faces.map((f) => k.faceCentroid(f))
  check('all 6 box faces have area 100',
    centroids.every((c) => near(c.area, 100, 1e-6)),
    centroids.map((c) => c.area).join(','))
  check('face centroids sit on the box boundary',
    centroids.every((c) => c.centroid.every((v) => v >= -1e-6 && v <= 10 + 1e-6)))

  const fb = k.faceBBox(faces[0])
  check('faceBBox is flat (one dimension zero-sized)',
    near(fb.min[0], fb.max[0], 1e-9) || near(fb.min[1], fb.max[1], 1e-9) ||
    near(fb.min[2], fb.max[2], 1e-9), JSON.stringify(fb))

  const uv = k.faceUvBounds(faces[0])
  check('faceUvBounds returns a nonempty range',
    uv.u[1] > uv.u[0] && uv.v[1] > uv.v[0], JSON.stringify(uv))

  check('box face surfaceType is plane (0)',
    k.surfaceType(faces[0]) === 0, `type=${k.surfaceType(faces[0])}`)
  const um = 0.5 * (uv.u[0] + uv.u[1])
  const vm = 0.5 * (uv.v[0] + uv.v[1])
  const sp = k.surfacePoint(faces[0], um, vm)
  check('surfacePoint lies on the face inside the box',
    sp.every((v) => v >= -1e-6 && v <= 10 + 1e-6), `[${sp}]`)
  const sn = k.surfaceNormal(faces[0], um, vm)
  check('surfaceNormal is unit length', near(Math.hypot(...sn), 1, 1e-9), `[${sn}]`)

  const cylFaces = k.faces(cyl)
  check('cylinder side faces have cylinder surface (type 1)',
    cylFaces.filter((f) => k.surfaceType(f) === 1).length === 1,
    cylFaces.map((f) => k.surfaceType(f)).join(','))
  check('cylinder caps have plane surface (type 0)',
    cylFaces.filter((f) => k.surfaceType(f) === 0).length === 2,
    cylFaces.map((f) => k.surfaceType(f)).join(','))

  // SMLib models cylinder lateral surfaces as SmCone with semi-angle 0; the
  // facade must route IsCylinder() to 1 before the general SmCone branch (2).
  const coneFaces = k.faces(cone)
  check('cone side face stays cone (type 2), not cylinder (type 1)',
    coneFaces.filter((f) => k.surfaceType(f) === 2).length === 1 &&
    coneFaces.filter((f) => k.surfaceType(f) === 1).length === 0,
    coneFaces.map((f) => k.surfaceType(f)).join(','))

  const torusFaces = k.faces(torus)
  check('torus face surfaceType is torus (type 4)',
    torusFaces.length === 1 && k.surfaceType(torusFaces[0]) === 4,
    torusFaces.map((f) => k.surfaceType(f)).join(','))

  const cylEdgeTypes = k.edges(cyl).map((e) => k.curveType(e))
  check('cylinder circular edges are SmCircle (type 1), seam edge is line (type 0)',
    cylEdgeTypes.filter((t) => t === 1).length === 2 &&
    cylEdgeTypes.filter((t) => t === 0).length === 1,
    cylEdgeTypes.join(','))
  check('GOTCHA: standalone smw_make_circle builds a NURBS SmBSplineCurve (code 3, not 1)',
    k.curveType(circle) === 3, `type=${k.curveType(circle)}`)
  check('line segment curveType is line (code 0)', k.curveType(line) === 0)

  // Curve codes: 0=line 1=circle 2=ellipse 3=bspline 4=hyperbola 5=parabola 6=other 7=offset.
  // Surface codes: 0=plane 1=cylinder 2=cone 3=sphere 4=torus 5=bspline 6=other
  // 7=revolution 8=extrusion 9=offset. SMLib's native sectionPlane and sweep
  // builders produce NURBS curves/surfaces (codes 3 / 5), so codes 4/5/7 and
  // 7/8/9 only fire when an instance of those C++ classes exists in the arena.
}

// --- operations (pure) --------------------------------------------------------------------
{
  const edges = k.edges(box)
  const filleted = k.filletEdges(box, edges, 1)
  const fv = k.volume(filleted)
  check('filletEdges r1 reduces volume (850..1000)', fv > 850 && fv < 1000, `V=${fv}`)
  const filletedTypes = k.faces(filleted).map((f) => k.surfaceType(f))
  check('fillet cylinder patches have surfaceType 1 (cylinder), no false cone (2) faces',
    filletedTypes.filter((t) => t === 1).length > 0 &&
    filletedTypes.filter((t) => t === 2).length === 0,
    filletedTypes.join(','))

  const chamfered = k.chamferEdges(box, 1)
  const cv = k.volume(chamfered)
  check('chamferEdges w1 reduces volume (500..1000)', cv > 500 && cv < 1000, `V=${cv}`)

  const healed = k.healSolid(box)
  check('healSolid of a healthy box keeps volume 1000',
    near(k.volume(healed), 1000, 1e-6), `V=${k.volume(healed)}`)

  const cut = k.cutPlane(box, [5, 5, 5], [0, 0, 1])
  check('cutPlane keeps negative half (V 500)', near(k.volume(cut), 500, 1),
    `V=${k.volume(cut)}`)
  check('cutPlane result is closed manifold', k.isManifold(cut))
  {
    const b = k.bbox(cut)
    check('cutPlane bbox z max 5', near(b.max[2], 5, 1e-6), JSON.stringify(b))
  }
  check('cutPlane left the input untouched (V 1000)',
    near(k.volume(box), 1000, 1e-6))
  throwsSmlib('cutPlane entirely on the remove side -> ErrBadArg',
    () => k.cutPlane(box, [5, 5, -5], [0, 0, 1]), SmwStatus.ErrBadArg, 'ErrBadArg')
  throwsSmlib('cutPlane with zero normal -> ErrBadArg',
    () => k.cutPlane(box, [5, 5, 5], [0, 0, 0]), SmwStatus.ErrBadArg, 'ErrBadArg')

  const sections = k.sectionPlane(box, [5, 5, 5], [0, 0, 1])
  check('sectionPlane yields 1..4 section curves', sections.length >= 1 &&
    sections.length <= 4, `n=${sections.length}`)
  const perimeter = sections.reduce((s, id) => s + k.curveLength(id), 0)
  check('section curves cover the square perimeter 40',
    near(perimeter, 40, 0.5), `perimeter=${perimeter}`)

  const bottom = k.faces(box).find((f) => near(k.faceCentroid(f).centroid[2], 0, 1e-9))
  const shelled = k.shell(box, 1, bottom !== undefined ? [bottom] : [])
  const sv = k.volume(shelled)
  check('shell 1 with bottom open: V 424 (1000 - 8*8*9)', near(sv, 424, 1),
    `V=${sv}`)

  const copy = k.brepCopy(box)
  check('brepCopy volume matches (1000)', near(k.volume(copy), 1000, 1e-6))
  k.release(copy)
  check('releasing the copy leaves the original alive',
    near(k.volume(box), 1000, 1e-6))

  k.unifyNormals(box, 16)
  check('unifyNormals keeps volume 1000', near(k.volume(box), 1000, 1e-6))

  const stitch = k.stitchSolid(box)
  check('stitchSolid of a healthy box: solid, 0 stitched',
    stitch.solid && stitch.stitched === 0, JSON.stringify(stitch))
}

// --- mass properties -------------------------------------------------------------------------
{
  const mp = k.massProperties(box, { density: 2, origin: [0, 0, 0] })
  check('massProperties volume 1000', near(mp.volume, 1000, 1e-6), `V=${mp.volume}`)
  check('massProperties mass 2000 (density 2)', near(mp.mass, 2000, 1e-3), `m=${mp.mass}`)
  check('massProperties centroid (5,5,5)',
    mp.center.every((v) => near(v, 5, 1e-6)), `[${mp.center}]`)
  // Inertia is about the given origin (0,0,0), density 2, mass 2000:
  // Ixx = m*((dy^2+dz^2)/12 + cy^2+cz^2) = 2000*(200/12+50) = 133333.33
  check('massProperties Ixx about origin = 133333.33',
    near(mp.inertia.Ixx, 133333.333333, 1), `Ixx=${mp.inertia.Ixx}`)
  // Products about the origin: Iyz = m*cy*cz = 2000*25 = 50000 (same for Izx/Ixy).
  check('massProperties products about origin are 50000 each',
    near(mp.inertia.Iyz, 50000, 1) && near(mp.inertia.Izx, 50000, 1) &&
    near(mp.inertia.Ixy, 50000, 1))
  check('massProperties area 600', near(mp.area, 600, 1e-6), `A=${mp.area}`)
}

// --- mesh (tessellate + wireframe copy-out) ----------------------------------------------------
{
  const mesh = k.tessellate(box)
  const counts = k.meshCounts(mesh)
  check('tessellate counts: 36 verts / 12 tris / 12 poly faces',
    counts.primary === 36 && counts.secondary === 12 && counts.tertiary === 12 &&
    counts.variant === 0, JSON.stringify(counts))

  const data = k.tessellateData(mesh)
  check('tessellateData copies positions (108 floats)',
    data !== null && data.positions.length === 108 && data.positions instanceof Float32Array,
    data ? `${data.positions.length}` : 'null')
  check('tessellateData copies indices (36 u32)',
    data !== null && data.indices.length === 36 && data.indices instanceof Uint32Array,
    data ? `${data.indices.length}` : 'null')
  check('tessellateData copies groups (36 u32 = 3*12)',
    data !== null && data.groups.length === 36, data ? `${data.groups.length}` : 'null')
  check('tessellate groups carry 6 distinct brep face indices',
    data !== null &&
    new Set(Array.from(data.groups).filter((_, i) => i % 3 === 2)).size === 6)
  check('tessellate triangle indices stay in range',
    data !== null && Array.from(data.indices).every((i) => i < 36))

  const wf = k.wireframe(box)
  const wfc = k.meshCounts(wf)
  check('wireframe counts: 24 points / 12 edges (variant 1)',
    wfc.primary === 24 && wfc.secondary === 12 && wfc.variant === 1,
    JSON.stringify(wfc))
  const wfd = k.wireframeData(wf)
  check('wireframeData copies points (72 f64)',
    wfd !== null && wfd.points.length === 72 && wfd.points instanceof Float64Array,
    wfd ? `${wfd.points.length}` : 'null')
  check('wireframeData edge ids are shared with edges()',
    wfd !== null && wfd.edges.length === 12 &&
    wfd.edges.every((e) => k.edges(box).includes(e)),
    wfd ? `${wfd.edges.length}` : 'null')

  k.meshRelease(mesh)
  throwsSmlib('meshCounts on a released mesh -> ErrBadId',
    () => k.meshCounts(mesh), SmwStatus.ErrBadId, 'ErrBadId')
  check('tessellateData of a wireframe mesh returns null',
    k.tessellateData(wf) === null)
  check('wireframeData of a tessellate mesh returns null',
    k.wireframeData(k.tessellate(box)) === null)
}

// --- io ------------------------------------------------------------------------------------------
{
  const step = k.exportStep(box, 0)
  check('exportStep produces bytes', step instanceof Uint8Array && step.length > 100,
    `${step.length}`)
  const re = k.importStep(step, 0)
  check('importStep round-trip volume 1000', near(k.volume(re), 1000, 1e-6),
    `V=${k.volume(re)}`)
  k.release(re)

  // Tetra (0,0,0),(10,0,0),(0,10,0),(0,0,10): volume 1000/6, four outward-CCW
  // triangles, classic binary STL (80-byte header + u32 count + 50B per tri).
  const v = [[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 10]]
  const tris = [
    [v[0], v[2], v[1]], // base, normal (0,0,-1)
    [v[0], v[1], v[3]], // y=0 side, normal (0,-1,0)
    [v[0], v[3], v[2]], // x=0 side, normal (-1,0,0)
    [v[1], v[2], v[3]], // slant, normal (1,1,1)/sqrt(3)
  ]
  const stl = new Uint8Array(84 + 50 * tris.length)
  const dv = new DataView(stl.buffer)
  dv.setUint32(80, tris.length, true)
  let off = 84
  for (const tri of tris) {
    const [p0, p1, p2] = tri
    const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]
    const w = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]]
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    const len = Math.hypot(...n)
    for (const c of n) dv.setFloat32(off, c / len, true), (off += 4)
    for (const p of tri) for (const c of p) dv.setFloat32(off, c, true), (off += 4)
    dv.setUint16(off, 0, true)
    off += 2
  }
  const tet = k.importStl(stl, 0)
  check('importStl tetra volume 1000/6', near(k.volume(tet), 166.6666667, 1e-3),
    `V=${k.volume(tet)}`)
  k.release(tet)
}

// --- scopes / generational release -------------------------------------------------------------
{
  const before = k.liveCount('Solid')
  const scope = k.scope()
  scope.track(k.makeBox(0, 0, 0, 1, 1, 1))
  scope.track(k.makeBox(0, 0, 0, 1, 1, 1))
  check('scope tracks 2 live solids', k.liveCount('Solid') === before + 2,
    `${k.liveCount('Solid')} vs ${before + 2}`)
  const disposeSym = Symbol.dispose ?? Symbol.for('Symbol.dispose')
  check('Scope exposes the dispose symbol for `using` hosts',
    typeof scope[disposeSym] === 'function')
  scope.dispose()
  check('scope.dispose released its solids', k.liveCount('Solid') === before,
    `${k.liveCount('Solid')} vs ${before}`)
}

{
  // Sub-shape slots are created lazily (findOrCreate on first get_faces), so
  // three untouched boxes after a checkpoint release exactly 3 slots.
  const mark = k.checkpoint()
  const a = k.makeBox(0, 0, 0, 1, 1, 1)
  const b = k.makeBox(0, 0, 0, 1, 1, 1)
  const c = k.makeBox(0, 0, 0, 1, 1, 1)
  void a; void b; void c
  const released = k.releaseSince(mark)
  check('releaseSince frees the 3 boxes after the mark', released === 3, `n=${released}`)
}

// --- kindOf: the C++-side type truth through the wrapper -----------------------------------
{
  const probe = k.makeBox(0, 0, 0, 10, 10, 10)
  const face = k.faces(probe)[0]
  const edge = k.edges(probe)[0]
  const mesh = k.tessellate(probe)
  const curve = k.makeCircle([0, 0, 0], 5)
  const surf = k.surfaceFromPoints(
    Array.from({ length: 16 },
      (_, i) => [Math.floor(i / 4) * 3, (i % 4) * 3, Math.floor(i / 4) * 0.1 + (i % 4) * 0.2]),
    4, 4)
  check('kindOf(Solid) == 1', k.kindOf(probe) === SmwKind.Solid, String(k.kindOf(probe)))
  check('kindOf(Face) == 2', k.kindOf(face) === SmwKind.Face, String(k.kindOf(face)))
  check('kindOf(Edge) == 3', k.kindOf(edge) === SmwKind.Edge, String(k.kindOf(edge)))
  check('kindOf(Mesh) == 4', k.kindOf(mesh) === SmwKind.Mesh, String(k.kindOf(mesh)))
  check('kindOf(Curve) == 5', k.kindOf(curve) === SmwKind.Curve, String(k.kindOf(curve)))
  check('kindOf(Surface) == 6', k.kindOf(surf) === SmwKind.Surface, String(k.kindOf(surf)))
  check('kindOf(unknown id) == 0', k.kindOf(999999) === 0)
  k.release(curve)
  check('kindOf(released id) == 0', k.kindOf(curve) === 0, String(k.kindOf(curve)))
}

// --- observability + convergence -----------------------------------------------------------------
{
  const stats = k.stats()
  check('stats reports live objects', stats.liveTotal > 0 && stats.liveTotal >= stats.liveSolids,
    JSON.stringify(stats))
  const solids = k.liveCount('Solid')
  check('liveCount(Solid) matches stats', solids === stats.liveSolids,
    `${solids} vs ${stats.liveSolids}`)
  check('dumpLeaks is non-empty while objects are live',
    k.dumpLeaks().length > 0, k.dumpLeaks().slice(0, 80))
}

// --- error translation -----------------------------------------------------------------------------
throwsSmlib('volume on a face id -> ErrWrongKind',
  () => k.volume(k.faces(box)[0]), SmwStatus.ErrWrongKind, 'ErrWrongKind')
throwsSmlib('faceLoops on a solid -> ErrWrongKind',
  () => k.faceLoops(box), SmwStatus.ErrWrongKind, 'ErrWrongKind')
throwsSmlib('tessellate on a face id -> ErrWrongKind',
  () => k.tessellate(k.faces(box)[0]), SmwStatus.ErrWrongKind, 'ErrWrongKind')
throwsSmlib('transformMatrix with 11 entries -> ErrBadArg (wrapper guard)',
  () => k.transformMatrix(box, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  SmwStatus.ErrBadArg, 'ErrBadArg')
throwsSmlib('importStep with empty bytes -> ErrBadArg (wrapper guard)',
  () => k.importStep(new Uint8Array(0)), SmwStatus.ErrBadArg, 'ErrBadArg')

{
  let err = null
  try {
    k.volume(999999)
  } catch (e) {
    err = e
  }
  check('SmlibError carries status/statusName/message',
    err instanceof SmlibError && err.status === SmwStatus.ErrBadId &&
    err.statusName === 'ErrBadId' && err.message.length > 0, String(err))
}

// --- releaseAll convergence --------------------------------------------------------------------------
// --- projection wrapper smoke (projectHlr / release) ---------------------------
{
  const box = k.makeBox(0, 0, 0, 4, 5, 6)
  const p = k.projectHlr(box, { origin: [0, 0, 0], direction: [0, 0, 1], xAxis: [1, 0, 0] }, { tol3d: 1e-3 })
  check('projectHlr returns typed line curves',
    p.result.curves.length === 8 && p.result.curves.every((c) => c.kind === 'line'),
    `n=${p.result.curves.length}`)
  check('projectHlr visible=4 hidden=4',
    p.result.curves.filter((c) => c.visibility === 'visible').length === 4 &&
    p.result.curves.filter((c) => c.visibility === 'hidden').length === 4)
  k.release(p.id)
  check('release(projection) invalidates id', k.kindOf(p.id) === 0)
  k.release(box)
}

k.releaseAll()
check('releaseAll empties the arena (liveTotal 0)',
  k.stats().liveTotal === 0, JSON.stringify(k.stats()))
check('dumpLeaks empty after releaseAll', k.dumpLeaks() === '', k.dumpLeaks().slice(0, 80))

// --- releaseExcept: scoped release with a keep set ---------------------------------------------
{
  const keep = k.makeBox(0, 0, 0, 3, 3, 3)
  const lose1 = k.makeBox(10, 0, 0, 3, 3, 3)
  const lose2 = k.makeSphere(20, 0, 0, 2)
  const keepFace = k.faces(keep)[0]
  const released = k.releaseExcept([keep])
  check('releaseExcept reports 2 released owned slots', released === 2, `n=${released}`)
  check('kept box still queryable', near(k.volume(keep), 27, 1e-9), `V=${k.volume(keep)}`)
  throwsSmlib('unkept box -> ErrBadId after releaseExcept',
    () => k.volume(lose1), SmwStatus.ErrBadId, 'ErrBadId')
  check('released sphere kindOf == 0', k.kindOf(lose2) === 0)
  let faceOk = true
  try {
    k.faceBBox(keepFace)
  } catch {
    faceOk = false
  }
  check('kept owner face id stays valid (id stability)', faceOk)
  check('liveSolids == 1 after scoped releaseExcept',
    k.stats().liveSolids === 1, JSON.stringify(k.stats()))
  const releasedAll = k.releaseExcept([])
  check('releaseExcept([]) releases the last owned slot', releasedAll === 1, `n=${releasedAll}`)
  check('arena empty after empty-keep releaseExcept',
    k.stats().liveTotal === 0, JSON.stringify(k.stats()))
}

// --- SmlibKernel.init / memory getter (host-instantiated module path) --------------------------
{
  const bytes = readFileSync(wasmPath)
  const inst = new WebAssembly.Instance(
    new WebAssembly.Module(bytes), smwImports())
  const k2 = SmlibKernel.init(inst.exports)
  const b = k2.makeBox(0, 0, 0, 2, 2, 2)
  check('SmlibKernel.init wraps a host-instantiated module',
    near(k2.volume(b), 8, 1e-9), `V=${k2.volume(b)}`)
  check('memory getter exposes the wasm memory',
    k.memory instanceof WebAssembly.Memory && k.memory.buffer.byteLength > 0)
}

console.log(`\nts-smoke: ${passed}/${passed + failed} passed`)
if (failed > 0) {
  console.log(`failures: ${failures.join(' | ')}`)
  process.exit(1)
}
