#!/usr/bin/env node
// P2 projection: smw_project_hlr + smw_proj_* through the typed wrapper.
// Run: node test/p2-projection.mjs (requires npm run build first)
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

k.releaseAll()
console.log(`\np2-projection: ${passed}/${passed + failed} passed`)
process.exit(failed === 0 ? 0 : 1)
