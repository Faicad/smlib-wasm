#!/usr/bin/env node
// P2 projection: smw_project_hlr + smw_proj_* through the typed wrapper.
// Run: node test/p2-projection.mjs (requires npm run build first)
import { readFileSync } from 'node:fs'
import { SmlibKernel, SmlibError, SmwStatus } from '../dist/index.js'

const wasmPath = new URL('../build/out/smlib_wasm.wasm', import.meta.url).pathname
  .replace(/^\/([A-Za-z]:)/, '$1')

let passed = 0
let failed = 0
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`PASS  ${name}`) }
  else { failed++; console.log(`FAIL  ${name}  -- ${detail}`) }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol

const k = await SmlibKernel.create({ kind: 'nodePath', path: wasmPath })
const front = { origin: [0, 0, 0], direction: [0, 0, 1], xAxis: [1, 0, 0] }
const iso = { origin: [0, 0, 0], direction: [1, 1, 1], xAxis: [1, 0, 0] }
const side = { origin: [0, 0, 0], direction: [1, 0, 0], xAxis: [0, 1, 0] }

// Box: all lines, 4 visible + 4 hidden.
{
  const box = k.makeBox(0, 0, 0, 10, 20, 30)
  const p = k.projectHlr(box, front, { tol3d: 1e-3 })
  check('box front: 8 curves', p.result.curves.length === 8, `n=${p.result.curves.length}`)
  check('box front: every curve is a native line',
    p.result.curves.every((c) => c.kind === 'line'))
  check('box front: visible=4 hidden=4',
    p.result.curves.filter((c) => c.visibility === 'visible').length === 4 &&
    p.result.curves.filter((c) => c.visibility === 'hidden').length === 4)
  const xs = p.result.curves.flatMap((c) => [c.start[0], c.end[0]])
  const ys = p.result.curves.flatMap((c) => [c.start[1], c.end[1]])
  check('box front: bbox [0,10]x[0,20]',
    near(Math.min(...xs), 0, 1e-6) && near(Math.max(...xs), 10, 1e-6) &&
    near(Math.min(...ys), 0, 1e-6) && near(Math.max(...ys), 20, 1e-6))
  k.release(p.id)
  k.release(box)
}

// Cylinder: top -> circle, oblique -> ellipse, side -> bspline silhouette.
{
  const cyl = k.makeCylinder(0, 0, 0, 5, 10)
  const top = k.projectHlr(cyl, front, { tol3d: 1e-3 })
  const circle = top.result.curves.find((c) => c.kind === 'circle')
  check('cylinder top: native circle', !!circle)
  check('cylinder top: radius 5', circle && near(circle.radius, 5, 1e-9))
  k.release(top.id)

  const oblique = k.projectHlr(cyl, iso, { tol3d: 1e-3 })
  const ell = oblique.result.curves.find((c) => c.kind === 'ellipse')
  check('cylinder oblique: native ellipse', !!ell)
  check('cylinder oblique: semi axes 5 and 5/sqrt(3)',
    ell && near(ell.majorRadius, 5, 1e-6) &&
    near(ell.minorRadius, 5 / Math.sqrt(3), 1e-6))
  k.release(oblique.id)

  const sv = k.projectHlr(cyl, side, { tol3d: 1e-3 })
  const bs = sv.result.curves.find((c) => c.kind === 'bspline')
  check('cylinder side: native bspline silhouette', !!bs && bs.degree === 3)
  k.release(sv.id)

  // Error handling: invalid inputs must not write out.
  let err = null
  try { k.projectHlr(cyl, { origin: [0, 0, 0], direction: [0, 0, 0], xAxis: [1, 0, 0] }) }
  catch (e) { err = e }
  check('zero view direction -> ErrBadArg',
    err instanceof SmlibError && err.status === SmwStatus.ErrBadArg, String(err))
  err = null
  try { k.projectHlr(cyl, front, { tol3d: -1 }) }
  catch (e) { err = e }
  check('non-positive tol -> ErrBadArg',
    err instanceof SmlibError && err.status === SmwStatus.ErrBadArg, String(err))
  k.release(cyl)
}

// Determinism.
{
  const box = k.makeBox(0, 0, 0, 4, 6, 8)
  const a = k.projectHlr(box, front, { tol3d: 1e-3 })
  const b = k.projectHlr(box, front, { tol3d: 1e-3 })
  check('deterministic output', JSON.stringify(a.result) === JSON.stringify(b.result))
  k.release(a.id); k.release(b.id); k.release(box)
}

// Cylinder oblique: 16 rim samples map onto native ellipse arcs with the
// original circle parameter (t -> ellipse parameter, <= 1e-9).
{
  const cyl = k.makeCylinder(0, 0, 0, 5, 10)
  const p = k.projectHlr(cyl, iso, { tol3d: 1e-3 })
  const len = Math.hypot(1, 1, 1)
  const d = [1 / len, 1 / len, 1 / len]
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const xAxis = [1, 0, 0]
  const xd = dot(xAxis, d)
  const uRaw = [xAxis[0] - xd * d[0], xAxis[1] - xd * d[1], xAxis[2] - xd * d[2]]
  const ul = Math.hypot(...uRaw)
  const u = uRaw.map((v) => v / ul)
  const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]]
  const proj3 = (pt) => [dot(pt, u), dot(pt, v)]
  const topCenter = proj3([0, 0, 10])
  const ells = p.result.curves.filter((c) =>
    c.kind === 'ellipse' &&
    near(c.center[0], topCenter[0], 1e-6) && near(c.center[1], topCenter[1], 1e-6))
  check('cylinder oblique: top rim ellipse arcs present', ells.length > 0, `n=${ells.length}`)
  let maxErr = 0
  let covered = true
  for (let i = 0; i < 16; i++) {
    const theta = 0.137 + (i * 2 * Math.PI) / 16
    const q = proj3([5 * Math.cos(theta), 5 * Math.sin(theta), 10])
    let best = Infinity
    for (const e of ells) {
      const ca = Math.cos(e.majorAxisAngle)
      const sa = Math.sin(e.majorAxisAngle)
      const dx = q[0] - e.center[0]
      const dy = q[1] - e.center[1]
      const lx = dx * ca + dy * sa
      const ly = -dx * sa + dy * ca
      const th = Math.atan2(ly / e.minorRadius, lx / e.majorRadius)
      for (let m = -2; m <= 2; m++) {
        const t = th + m * 2 * Math.PI
        if (t < e.startParam - 1e-7 || t > e.endParam + 1e-7) continue
        const px = e.center[0] + ca * e.majorRadius * Math.cos(t) - sa * e.minorRadius * Math.sin(t)
        const py = e.center[1] + sa * e.majorRadius * Math.cos(t) + ca * e.minorRadius * Math.sin(t)
        best = Math.min(best, Math.hypot(px - q[0], py - q[1]))
      }
    }
    if (!Number.isFinite(best)) covered = false
    else maxErr = Math.max(maxErr, best)
  }
  check('cylinder oblique: 16 rim points on projected ellipse <= 1e-9',
    covered && maxErr <= 1e-9, `covered=${covered} maxErr=${maxErr}`)
  k.release(p.id)
  k.release(cyl)
}

// Spline profile edge: degree/knots/mults/poles/weights survive verbatim.
{
  const poles = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 0, 0]]
  const weights = [1, 0.7, 0.7, 1]
  const c = k.makeCanonicalCurve(poles, [0, 1], [4, 4], weights, 3, 0)
  const s = k.linearSweep([c], [0, 0, 1], 5, true)
  const p = k.projectHlr(s, front, { tol3d: 1e-3 })
  const bs = p.result.curves.filter((x) => x.kind === 'bspline' && x.visibility === 'visible')
  const b = bs[0]
  const samePoles = b && b.poles.length === poles.length &&
    b.poles.every((pt, i) => near(pt[0], poles[i][0], 1e-9) && near(pt[1], poles[i][1], 1e-9))
  check('spline edge: rational cubic bspline preserved', !!b && b.rational === true && b.degree === 3)
  check('spline edge: knots [0,1] mults [4,4] unchanged',
    !!b && b.knots.length === 2 && near(b.knots[0], 0, 1e-12) && near(b.knots[1], 1, 1e-12) &&
    b.multiplicities.length === 2 && b.multiplicities[0] === 4 && b.multiplicities[1] === 4)
  check('spline edge: poles match source', samePoles === true)
  check('spline edge: weights match source',
    !!b && !!b.weights && b.weights.length === weights.length &&
    b.weights.every((w, i) => near(w, weights[i], 1e-12)))
  check('spline edge: first/last == [0,1]', !!b && near(b.first, 0, 1e-12) && near(b.last, 1, 1e-12))
  k.release(p.id); k.release(s); k.release(c)
}

// Reversed trim direction: sweeping the same loop in reverse order flips every
// projected line direction (endpoints swap) rather than re-normalizing it.
{
  const a = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]]
  const run = (pts) => {
    const ls = []
    for (let i = 0; i < pts.length; i++) ls.push(k.makeLineSegment(pts[i], pts[(i + 1) % pts.length]))
    const s = k.linearSweep(ls, [0, 0, 1], 5, true)
    const p = k.projectHlr(s, front, { tol3d: 1e-3 })
    const edges = p.result.curves.filter((c) => c.kind === 'line' && c.visibility === 'visible')
      .map((c) => [c.start, c.end])
    k.release(p.id); k.release(s); ls.forEach((l) => k.release(l))
    return edges
  }
  const fwd = run(a)
  const rev = run(a.slice().reverse())
  check('reversed loop: 4 visible edges in both runs', fwd.length === 4 && rev.length === 4,
    `fwd=${fwd.length} rev=${rev.length}`)
  const unused = rev.slice()
  let allReversed = true
  for (const e of fwd) {
    const idx = unused.findIndex((r) =>
      near(r[0][0], e[1][0], 1e-9) && near(r[0][1], e[1][1], 1e-9) &&
      near(r[1][0], e[0][0], 1e-9) && near(r[1][1], e[0][1], 1e-9))
    if (idx < 0) allReversed = false
    else unused.splice(idx, 1)
  }
  check('reversed loop: each projected line direction is reversed', allReversed)
}

// Arena hygiene: result release drops live count back; input solid untouched.
{
  const base = k.stats()
  const solid = k.makeBox(0, 0, 0, 10, 20, 30)
  const withSolid = k.stats()
  const p = k.projectHlr(solid, front, { tol3d: 1e-3 })
  const withProj = k.stats()
  check('arena: project_hlr adds only the Projection slot',
    withProj.liveTotal === withSolid.liveTotal + 1 &&
    withProj.liveSolids === withSolid.liveSolids &&
    withProj.liveSubshapes === withSolid.liveSubshapes,
    JSON.stringify({ before: withSolid, during: withProj }))
  const rid = p.id
  k.release(rid)
  const after = k.stats()
  check('arena: release(projection) restores live counts',
    after.liveTotal === withSolid.liveTotal && after.liveSolids === withSolid.liveSolids,
    JSON.stringify({ after, withSolid }))
  check('arena: projection id invalid after release', k.kindOf(rid) === 0)
  check('arena: input solid still valid and unchanged after projection',
    near(k.volume(solid), 6000, 1e-6), `V=${k.volume(solid)}`)
  k.release(solid)
  check('arena: back to baseline after releasing solid', k.stats().liveTotal === base.liveTotal)
}

// Error inputs: bad id and unmodified output on failure.
{
  let err = null
  try { k.projectHlr(999999, front) } catch (e) { err = e }
  check('invalid solid id -> ErrBadId',
    err instanceof SmlibError && err.status === SmwStatus.ErrBadId, String(err))
  const cyl = k.makeCylinder(0, 0, 0, 5, 10)
  const p = k.projectHlr(cyl, front, { tol3d: 1e-3 })
  check('invalid viewDir did not disturb later valid calls',
    p.result.curves.length > 0, `n=${p.result.curves.length}`)
  k.release(p.id); k.release(cyl)
}

// SmHCR link record: the release wasm has no name section, so presence is
// recorded through the SmHCR-only diagnostic string retained in the binary.
{
  const bytes = readFileSync(wasmPath)
  check('wasm retains SmHCR::ComputeGlobalVisibility diagnostic marker',
    bytes.includes(Buffer.from('SmHCR::ComputeGlobalVisibility failed')))
}

k.releaseAll()
console.log(`\np2-projection: ${passed}/${passed + failed} passed`)
process.exit(failed === 0 ? 0 : 1)

