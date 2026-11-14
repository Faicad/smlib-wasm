#!/usr/bin/env node
// Compile the facade and link it against the SMLib/SM_API objects into a
// standalone wasm, then compress and gate on size.
//
// Differences from the legacy link (faijs/packages/core/scripts/smlib-wasm/
// link.rsp) that matter:
//   * no `-sDISABLE_EXCEPTION_CATCHING=0`  -> module uses native wasm EH and
//     therefore has no `env.invoke_*` imports. This is the whole point of P0-a.
//   * `-fwasm-exceptions` is passed explicitly so an emsdk change cannot
//     silently flip the EH model back.
//   * the object list is globbed, not a checked-in rsp file with absolute paths
//     from another machine.
//   * brotli quality/LGWIN match what the mini program ships (q11, lgwin 24),
//     and the size gate is asserted here rather than eyeballed.
//
// Usage:
//   node scripts/link.mjs [--out <dir>] [--obj <dir>] [--no-opt] [--size-limit N]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib'

const REPO = resolve(fileURLToPath(new URL('../', import.meta.url)))

// Plan §5.8: shipped smlib_standalone.wasm brotli q11 lgwin24 = 1,531,513 B and
// the main-package budget left 430,249 B under the 2 MiB WeChat limit.
const DEFAULT_SIZE_LIMIT = 1_531_513

function parseArgs(argv) {
  const out = {
    out: join(REPO, 'build', 'out'),
    obj: join(REPO, 'build', 'obj'),
    facadeObj: join(REPO, 'build', 'facade-obj'),
    usdBrep: 'C:\\my\\Faicad\\usd-brep',
    emcc: 'C:\\emsdk\\upstream\\emscripten\\emcc.bat',
    wasmOpt: 'C:\\emsdk\\upstream\\bin\\wasm-opt.exe',
    opt: true,
    sizeLimit: 1_531_513,
    ehModel: 'wasm',
    exports: join(REPO, 'facade', 'generated', 'exports.json'),
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--out') out.out = next()
    else if (a === '--obj') out.obj = next()
    else if (a === '--usd-brep') out.usdBrep = next()
    else if (a === '--emcc') out.emcc = next()
    else if (a === '--wasm-opt') out.wasmOpt = next()
    else if (a === '--exports') out.exports = next()
    else if (a === '--eh-model') {
      const v = next()
      if (v !== 'wasm' && v !== 'js') throw new Error(`--eh-model must be wasm|js, got ${v}`)
      out.ehModel = v
    }
    else if (a === '--no-opt') out.opt = false
    else if (a === '--size-limit') out.sizeLimit = Number(next())
    else throw new Error(`unknown arg: ${a}`)
  }
  return out
}

const cfg = parseArgs(process.argv)
if (cfg.ehModel === 'js') {
  cfg.out = join(REPO, 'build', 'out-js-eh')
  cfg.obj = join(REPO, 'build', 'obj-js-eh')
  cfg.facadeObj = join(REPO, 'build', 'facade-obj-js-eh')
  cfg.sizeLimit = 1_700_000
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    shell: true,
    encoding: 'utf8',
    env: { ...process.env, EMSDK_QUIET: '1' },
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  })
  return r
}

function mustExist(p, what) {
  if (!existsSync(p)) throw new Error(`${what} not found: ${p}`)
}

mustExist(cfg.emcc, 'emcc')
mustExist(cfg.exports, 'exports.json')
mustExist(cfg.obj, 'object dir (run compile-smlib.mjs first)')

mkdirSync(cfg.out, { recursive: true })
mkdirSync(cfg.facadeObj, { recursive: true })

const incArgs = [
  '-I',
  join(REPO, 'facade', 'include'),
  '-I',
  join(cfg.usdBrep, 'source/SMLib/inc'),
  '-I',
  join(cfg.usdBrep, 'source/SM_API/inc'),
]
const defArgs = [
  '-DSM_NO_DEBUG_CODE',
  '-DSM_NO_GFX_OUTPUT_CODE',
  '-DSM_GRAPHICS_CALLBACKS=1',
  '-DNDEBUG',
  '-DNOMINMAX',
]

// --- 1. compile facade sources ----------------------------------------------
const facadeSrcDir = join(REPO, 'facade', 'src')
const facadeSrcs = readdirSync(facadeSrcDir)
  .filter((n) => n.endsWith('.cpp'))
  .map((n) => join(facadeSrcDir, n))

console.log(`facade srcs: ${facadeSrcs.length}`)
for (const src of facadeSrcs) {
  const o = join(cfg.facadeObj, src.replace(/^.*[\\/]/, '').replace(/\.cpp$/, '.o'))
  const r = sh(cfg.emcc, [
    src, '-o', o, ...incArgs, ...defArgs,
    '-std=c++17',
    cfg.ehModel === 'js' ? '-sDISABLE_EXCEPTION_CATCHING=0' : '-fwasm-exceptions',
    '-include', 'SmApiGeneral.h', '-O2', '-c',
  ])
  if (r.status !== 0) {
    console.error(r.stdout || '')
    console.error(r.stderr || '')
    throw new Error(`facade compile failed: ${src}`)
  }
}

// --- 2. link -----------------------------------------------------------------
const objects = [
  ...readdirSync(cfg.obj).filter((n) => n.endsWith('.o')).map((n) => join(cfg.obj, n)),
  ...readdirSync(cfg.facadeObj).filter((n) => n.endsWith('.o')).map((n) => join(cfg.facadeObj, n)),
]
console.log(`objects    : ${objects.length}`)

const rawWasm = join(cfg.out, 'smlib_wasm.raw.wasm')
const linkArgs = [
  ...objects,
  '-o', rawWasm,
  '-msimd128',
  '-mtail-call',
  '-O3',
  // emsdk >= 4.x: linking only .o files defaults to the C runtime unless told
  // otherwise, which leaves undefined C++ symbols (operator new, __cxa_*...).
  '-sDEFAULT_TO_CXX',
  ...(cfg.ehModel === 'js'
    ? ['-sDISABLE_EXCEPTION_CATCHING=0']
    : ['-fwasm-exceptions']),
  '-sSTANDALONE_WASM=1',
  '-sALLOW_MEMORY_GROWTH=1',
  '-sINITIAL_MEMORY=134217728',
  '-sMAXIMUM_MEMORY=4294967296',
  '-sSTACK_SIZE=5242880',
  '--no-entry',
  '-Wl,--export-table',
  `-sEXPORTED_FUNCTIONS=@${cfg.exports}`,
]
// 238 object paths blow past the Windows 8191-character command line limit, so
// the argv goes through a response file instead.
const rspPath = join(cfg.out, 'link.rsp')
writeFileSync(rspPath, linkArgs.map((a) => `"${a}"`).join('\n') + '\n')

console.log('linking...')
const link = sh(cfg.emcc, [`@${rspPath}`])
if (link.status !== 0 || !existsSync(rawWasm)) {
  console.error(link.stdout || '')
  console.error(link.stderr || '')
  throw new Error('link failed')
}

// --- 3. wasm-opt -------------------------------------------------------------
// --translate-to-new-eh converts emscripten's EH instructions into the
// standardized wasm exception handling proposal, which is what removes the
// JS-shim imports entirely (same pass occt-wasm runs).
let wasmPath = rawWasm
if (cfg.opt && existsSync(cfg.wasmOpt)) {
  const optWasm = join(cfg.out, 'smlib_wasm.wasm')
  console.log('wasm-opt...')
  const commonFeatures = [
    '--enable-bulk-memory', '--enable-bulk-memory-opt', '--enable-sign-ext',
    '--enable-nontrapping-float-to-int', '--enable-mutable-globals',
    '--enable-reference-types', '--enable-multivalue', '--enable-simd', '--enable-tail-call',
  ]
  const optArgs = cfg.ehModel === 'js'
    ? [rawWasm, '-o', optWasm, '--strip-debug', '--strip-producers', ...commonFeatures]
    : [
        rawWasm, '-o', optWasm,
        '--translate-to-new-eh', '--experimental-new-eh',
        '--strip-debug', '--strip-producers',
        '--enable-exception-handling', ...commonFeatures,
      ]
  const o = sh(cfg.wasmOpt, optArgs)
  if (o.status !== 0 || !existsSync(optWasm)) {
    console.error(o.stdout || '')
    console.error(o.stderr || '')
    throw new Error('wasm-opt failed')
  }
  wasmPath = optWasm
} else {
  console.log('wasm-opt skipped')
  copyFileSync(rawWasm, join(cfg.out, 'smlib_wasm.wasm'))
  wasmPath = join(cfg.out, 'smlib_wasm.wasm')
}

// --- 4. brotli (q11, lgwin 24 = what the mini program ships) ----------------
const raw = readFileSync(wasmPath)
const br = brotliCompressSync(raw, {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
    [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
  },
})
const brPath = join(cfg.out, 'smlib_wasm.wasm.br')
writeFileSync(brPath, br)

// --- 5. imports gate (P0-a) --------------------------------------------------
const mod = new WebAssembly.Module(raw)
const imports = WebAssembly.Module.imports(mod)
const invoke = imports.filter((i) => i.name.startsWith('invoke_'))
const ehImports = imports.filter(
  (i) => i.name.includes('cxa') || i.name.includes('setThrew'),
)

// --- 6. report + manifest ----------------------------------------------------
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const emccVer = sh(cfg.emcc, ['--version']).stdout.split('\n')[0].trim()

const report = {
  generatedAt: new Date().toISOString(),
  ehModel: cfg.ehModel,
  emcc: emccVer,
  wasmBytes: raw.length,
  brotliBytes: br.length,
  sizeLimit: cfg.sizeLimit,
  sizeOk: br.length <= cfg.sizeLimit,
  importCount: imports.length,
  exportCount: WebAssembly.Module.exports(mod).length,
  invokeImports: invoke.length,
  ehRelatedImports: ehImports.length,
  sha256Wasm: sha256(raw),
  sha256Brotli: sha256(br),
  objectCount: objects.length,
}
writeFileSync(join(cfg.out, 'manifest.json'), JSON.stringify(report, null, 2))

if (cfg.ehModel === 'js') {
  const jsNames = imports
    .filter((i) => i.module === 'env' && i.name !== '__syscall_dup3' && i.name !== 'emscripten_notify_memory_growth')
    .map((i) => i.name)
    .sort()
  writeFileSync(
    join(REPO, 'ts', 'src', 'js-eh-import-names.ts'),
    '// Generated by scripts/link.mjs JS-EH gate: names required by the iOS/WeChat module.\n' +
      'export const jsEhImportNames: string[] = ' + JSON.stringify(jsNames, null, 2) + '\n',
  )
}

console.log('')
console.log(`wasm       : ${raw.length} B`)
console.log(`brotli q11 : ${br.length} B  (limit ${cfg.sizeLimit}, ${report.sizeOk ? 'OK' : 'OVER'})`)
console.log(`imports    : ${imports.length}  (invoke_* ${invoke.length}, cxa/setThrew ${ehImports.length})`)
console.log(`exports    : ${report.exportCount}`)
console.log(`sha256     : ${report.sha256Wasm}`)

const problems = []
if (cfg.ehModel === 'wasm') {
  if (invoke.length > 0) problems.push(`${invoke.length} env.invoke_* imports present (expected native EH)`)
  if (ehImports.length > 0) problems.push(`${ehImports.length} cxa/setThrew imports present (expected native EH)`)
} else {
  if (invoke.length === 0) problems.push('JS EH build has no invoke_* imports')
}
if (!report.sizeOk) {
  problems.push(`brotli ${br.length} B exceeds limit ${cfg.sizeLimit} B`)
}
if (problems.length) {
  for (const p of problems) console.error(`GATE FAIL: ${p}`)
  process.exit(1)
}
console.log('gates      : PASS')
