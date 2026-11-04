#!/usr/bin/env node
// Compile SMLib + SM_API to wasm objects for the smlib-wasm facade.
//
// Replaces faijs/packages/core/scripts/smlib-wasm/compile-all.ps1. Two
// deliberate differences:
//
//   1. The usd-brep root is a CLI parameter. The legacy script hardcoded
//      `C:\git\new\usd-brep`, which exists on no machine but the one it was
//      written on (plan §3 B11).
//
//   2. The exception model is an explicit choice (`--eh-model`), and the *same*
//      model is used at compile time and link time. They cannot be mixed:
//      objects built with `-fwasm-exceptions` reference the native-EH ABI, and
//      linking them into a JS-EH module fails with
//      `undefined symbol: __cpp_exception`.
//        * wasm (default) — `-fwasm-exceptions`. No env.invoke_* imports.
//          Default emcc 5.0.3 behaviour is already native wasm EH; the flag is
//          passed explicitly so a future emsdk downgrade cannot silently regress.
//          That legacy `-sDISABLE_EXCEPTION_CATCHING=0` is what forced the JS
//          model and produced the 237 `env.invoke_*` imports measured in the
//          shipped smlib_standalone.wasm (2026-10-29, scripts/dump-imports.mjs).
//        * js — `-sDISABLE_EXCEPTION_CATCHING=0`. Required for WeChat iOS:
//          WXWebAssembly rejects modules carrying a wasm `tag` section with
//          `CompileError: invalid wasm file`, and that only reproduces on a real
//          iOS device. See scripts/link.mjs JS-EH build.
//
// Windows PowerShell 5.1 has no `ForEach-Object -Parallel`, so parallelism is
// done here with plain node child processes. No npm dependencies.
//
// Usage:
//   node scripts/compile-smlib.mjs [--usd-brep <dir>] [--out <dir>]
//                                  [--jobs N] [--force] [--emcc <path>]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('../', import.meta.url)))

function parseArgs(argv) {
  const out = {
    usdBrep: 'C:\\my\\Faicad\\usd-brep',
    out: join(REPO, 'build', 'obj'),
    outGiven: false,
    jobs: 12,
    force: false,
    emcc: 'C:\\emsdk\\upstream\\emscripten\\emcc.bat',
    ehModel: 'wasm',
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--usd-brep') out.usdBrep = next()
    else if (a === '--out') {
      out.out = next()
      out.outGiven = true
    }
    else if (a === '--jobs') out.jobs = Number(next())
    else if (a === '--force') out.force = true
    else if (a === '--emcc') out.emcc = next()
    else if (a === '--eh-model') {
      const v = next()
      if (v !== 'wasm' && v !== 'js') throw new Error(`--eh-model must be wasm|js, got ${v}`)
      out.ehModel = v
    }
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/compile-smlib.mjs [--usd-brep <dir>] [--out <dir>] [--jobs N] [--force] [--emcc <path>]')
      process.exit(0)
    } else throw new Error(`unknown arg: ${a}`)
  }
  return out
}

const cfg = parseArgs(process.argv)

const INC_DIRS = ['source/SMLib/inc', 'source/SM_API/inc']
const SRC_DIRS = ['source/SMLib/src', 'source/SM_API/src']
// Platform build artifacts: dll entry point and the precompiled-header stub.
// NOTE: SmGraphicsExtern.cpp is deliberately NOT skipped. The legacy
// compile-all.ps1 skipped it, but the legacy link.rsp still linked its object;
// without it wasm-ld reports undefined SmDisplayParameters symbols from
// SmBrep.o and SmSAGObject.o.
const SKIP = new Set(['SmDllMain.cpp', 'StdAfx.cpp'])

const DEFINES = [
  '-DSM_NO_DEBUG_CODE',
  '-DSM_NO_GFX_OUTPUT_CODE',
  '-DSM_GRAPHICS_CALLBACKS=1',
  '-DNDEBUG',
  '-DNOMINMAX',
]
// `-include SmApiGeneral.h`: source/SM_API/src/SmApiImportExport.cpp calls
// SmApiGetOrCreateContext() without including the header that declares it, so
// it does not compile standalone. Fixing it in the build rather than patching
// upstream keeps the "never patch SMLib/SM_API" rule (plan §11) intact.
const FLAGS = [
  '-std=c++17',
  cfg.ehModel === 'js' ? '-sDISABLE_EXCEPTION_CATCHING=0' : '-fwasm-exceptions',
  '-include',
  'SmApiGeneral.h',
  '-O2',
  '-c',
]
// Object files for the two EH models are not interchangeable, so each model
// gets its own directory.
if (!cfg.outGiven) cfg.out = join(REPO, 'build', cfg.ehModel === 'js' ? 'obj-js-eh' : 'obj')

function mustExist(p, what) {
  if (!existsSync(p)) throw new Error(`${what} not found: ${p}`)
}

mustExist(cfg.usdBrep, 'usd-brep root')
mustExist(cfg.emcc, 'emcc')
for (const d of INC_DIRS) mustExist(join(cfg.usdBrep, d), 'include dir')

const sources = []
for (const d of SRC_DIRS) {
  const full = join(cfg.usdBrep, d)
  mustExist(full, 'source dir')
  for (const f of readdirSync(full).filter((n) => n.endsWith('.cpp'))) {
    if (!SKIP.has(f)) sources.push(join(full, f))
  }
}

mkdirSync(cfg.out, { recursive: true })

const pending = cfg.force
  ? sources.slice()
  : sources.filter((s) => {
      const o = join(cfg.out, s.replace(/^.*[\\/]/, '').replace(/\.cpp$/, '.o'))
      if (!existsSync(o)) return true
      return statSync(o).mtimeMs < statSync(s).mtimeMs
    })

console.log(`usd-brep : ${cfg.usdBrep}`)
console.log(`obj out  : ${cfg.out}`)
console.log(`emcc     : ${cfg.emcc}`)
console.log(`sources  : ${sources.length}  (pending ${pending.length}, jobs ${cfg.jobs})`)
console.log(`flags    : ${FLAGS.join(' ')} ${DEFINES.join(' ')}`)

const incArgs = INC_DIRS.flatMap((d) => ['-I', join(cfg.usdBrep, d)])

function runOne(src) {
  return new Promise((done) => {
    const o = join(cfg.out, src.replace(/^.*[\\/]/, '').replace(/\.cpp$/, '.o'))
    const args = [src, '-o', o, ...incArgs, ...DEFINES, ...FLAGS]
    const p = spawn(cfg.emcc, args, {
      shell: true,
      env: { ...process.env, EMSDK_QUIET: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let err = ''
    p.stderr.on('data', (c) => (err += c))
    p.stdout.on('data', (c) => (err += c))
    p.on('close', (code) => done({ src, code, err }))
    p.on('error', (e) => done({ src, code: -1, err: String(e) }))
  })
}

const failures = []
let done = 0
const queue = pending.slice()

async function worker() {
  while (queue.length) {
    const src = queue.shift()
    const r = await runOne(src)
    done++
    if (r.code !== 0) {
      failures.push(r)
      console.error(`FAIL(${r.code}) ${src}`)
      console.error(r.err.split('\n').slice(0, 8).join('\n'))
    } else if (done % 25 === 0 || done === pending.length) {
      console.log(`  ${done}/${pending.length}`)
    }
  }
}

const t0 = Date.now()
if (pending.length) {
  await Promise.all(
    Array.from({ length: Math.min(cfg.jobs, pending.length) }, worker),
  )
}
const secs = ((Date.now() - t0) / 1000).toFixed(1)

console.log(`elapsed  : ${secs}s`)
console.log(`failures : ${failures.length}`)
for (const f of failures) console.log(`  ${f.src}`)
if (failures.length) process.exit(1)

const objects = readdirSync(cfg.out).filter((n) => n.endsWith('.o'))
console.log(`objects  : ${objects.length}`)
