#!/usr/bin/env node
// Build target "raw": a drop-in replacement for faijs's vendored
// smlib_standalone.wasm.
//
// Why this target exists. The shipped module was linked with
// `-sDISABLE_EXCEPTION_CATCHING=0`, which forces emscripten back into the JS
// exception model and gives the module 237 `env.invoke_*` imports. Those
// imports must be forwarded by the host through __indirect_function_table; a
// wrong forward is a silent no-op or a trap, and on WeChat that shows up as a
// process kill with no stack. Recompiling the *same* object set and the *same*
// export list without that flag yields native wasm EH: zero invoke_* imports,
// and any remaining host-support problem surfaces as a load-time validation
// failure instead of a random crash.
//
// The export list is generated from the shipped module itself
// (facade/generated/vendor-exports-baseline.json), so parity is guaranteed by
// construction rather than by keeping a hand-maintained list in sync. Only the
// runtime helpers tied to the JS EH model are dropped: __cxa_*, setThrew,
// _emscripten_stack_restore, _emscripten_tempret_set,
// emscripten_stack_get_current. Nothing in faijs calls those directly; they are
// used only by the invoke_* forwarding path, which no longer exists.
//
// Two EH models, because the two consumers have opposite constraints:
//
//   wasm (default) — native wasm EH. No env.invoke_* imports, ~2x faster in
//     node, and any host-support gap surfaces at load time. Correct for node
//     and for the browser/web host (V8 supports the EH proposal everywhere).
//
//   js — `-sDISABLE_EXCEPTION_CATCHING=0`, emscripten's JS exception model.
//     Emits no `tag` section, which is what WeChat iOS requires: WXWebAssembly
//     rejects exception-handling modules at compile time with
//     `CompileError: invalid wasm file`, and this only reproduces on a real
//     iOS device (simulator, Android and node all accept them). Confirmed
//     2026-10-29; see 3d_editor's audit gate ⑦ and probe-wasm-features.mjs.
//
// The two models come out of the same object files and the same export list, so
// they differ in exactly one respect.
//
// Usage:
//   node scripts/build-raw.mjs [--out <dir>] [--obj <dir>] [--usd-brep <dir>]
//                              [--eh-model wasm|js] [--size-limit N]
//                              [--baseline <file>]
import { spawn, spawnSync } from 'node:child_process'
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

// Size budget. Measured q11/lgwin24 on the shipped 6,936,012-byte module:
// 1,564,555 B. (An earlier figure of 1,531,513 B was recorded in the plan
// document; it does not reproduce with these parameters, so the gate uses the
// measured value.) The WeChat main package has ~430 KB of headroom under the
// 2 MiB limit, so the bound here is "same class as what already ships" with
// room for a slightly newer toolchain, not the hard package budget.
const DEFAULT_SIZE_LIMIT = 1_600_000

// Runtime exports that exist only because of the JS exception model.
const EH_RUNTIME_EXPORTS = new Set([
  '__cxa_can_catch',
  '__cxa_decrement_exception_refcount',
  '__cxa_get_exception_ptr',
  '__cxa_increment_exception_refcount',
  'setThrew',
  '_emscripten_stack_restore',
  '_emscripten_tempret_set',
  'emscripten_stack_get_current',
  '_initialize',
])

// Exports faijs requires but that emscripten emits itself in STANDALONE_WASM
// mode. Naming them in EXPORTED_FUNCTIONS makes wasm-ld look for a *symbol*
// called `memory`, which does not exist, so they are parity-checked only.
const AUTO_EXPORTED = new Set(['memory', '__indirect_function_table'])

function parseArgs(argv) {
  const out = {
    out: join(REPO, 'build', 'raw'),
    outGiven: false,
    obj: join(REPO, 'build', 'obj'),
    objGiven: false,
    probeObj: join(REPO, 'build', 'probe-obj'),
    usdBrep: 'C:\\my\\Faicad\\usd-brep',
    emcc: 'C:\\emsdk\\upstream\\emscripten\\emcc.bat',
    wasmOpt: 'C:\\emsdk\\upstream\\bin\\wasm-opt.exe',
    baseline: join(REPO, 'facade', 'generated', 'vendor-exports-baseline.json'),
    sizeLimit: DEFAULT_SIZE_LIMIT,
    ehModel: 'wasm',
    iosProbe: 'C:\\my\\Faicad\\3d_editor\\packages\\weapp\\scripts\\probe-wasm-features.mjs',
    opt: true,
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--out') {
      out.out = next()
      out.outGiven = true
    }
    else if (a === '--obj') {
      out.obj = next()
      out.objGiven = true
    }
    else if (a === '--usd-brep') out.usdBrep = next()
    else if (a === '--emcc') out.emcc = next()
    else if (a === '--wasm-opt') out.wasmOpt = next()
    else if (a === '--baseline') out.baseline = next()
    else if (a === '--eh-model') {
      const v = next()
      if (v !== 'wasm' && v !== 'js') throw new Error(`--eh-model must be wasm|js, got ${v}`)
      out.ehModel = v
    } else if (a === '--ios-probe') out.iosProbe = next()
    else if (a === '--size-limit') out.sizeLimit = Number(next())
    else if (a === '--no-opt') out.opt = false
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/build-raw.mjs [--out <dir>] [--obj <dir>] [--usd-brep <dir>] [--size-limit N]')
      process.exit(0)
    } else throw new Error(`unknown arg: ${a}`)
  }
  return out
}

const cfg = parseArgs(process.argv)
// Default output directory is per EH model so both variants can coexist and be
// diffed; an explicit --out always wins.
if (!cfg.outGiven) cfg.out = join(REPO, 'build', cfg.ehModel === 'js' ? 'raw-ios' : 'raw')
if (!cfg.objGiven) cfg.obj = join(REPO, 'build', cfg.ehModel === 'js' ? 'obj-js-eh' : 'obj')
console.log(`eh model         : ${cfg.ehModel}`)

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    shell: true,
    encoding: 'utf8',
    env: { ...process.env, EMSDK_QUIET: '1' },
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  })
}

function mustExist(p, what) {
  if (!existsSync(p)) throw new Error(`${what} not found: ${p}`)
}

mustExist(cfg.emcc, 'emcc')
mustExist(cfg.baseline, 'export baseline')
mustExist(cfg.obj, 'object dir (run compile-smlib.mjs first)')

mkdirSync(cfg.out, { recursive: true })
mkdirSync(cfg.probeObj, { recursive: true })

const incArgs = [
  '-I', join(cfg.usdBrep, 'source/SMLib/inc'),
  '-I', join(cfg.usdBrep, 'source/SM_API/inc'),
]
const defArgs = [
  '-DSM_NO_DEBUG_CODE',
  '-DSM_NO_GFX_OUTPUT_CODE',
  '-DSM_GRAPHICS_CALLBACKS=1',
  '-DNDEBUG',
  '-DNOMINMAX',
]

// --- 1. export list ----------------------------------------------------------
// Baseline minus the JS-EH runtime helpers. `malloc`/`free`/`memory`/
// `__indirect_function_table` are kept because faijs's loader requires them.
const baseline = JSON.parse(readFileSync(cfg.baseline, 'utf8'))
const wanted = baseline.filter((n) => !EH_RUNTIME_EXPORTS.has(n))
const exportedFunctions = wanted.filter((n) => !AUTO_EXPORTED.has(n)).map((n) => `_${n}`)
const exportsPath = join(cfg.out, 'raw-exports.json')
writeFileSync(exportsPath, JSON.stringify(exportedFunctions, null, 2))
console.log(`baseline exports : ${baseline.length}`)
console.log(`dropped (JS EH)  : ${baseline.length - wanted.length}`)
console.log(`auto-exported    : ${wanted.filter((n) => AUTO_EXPORTED.has(n)).length}`)
console.log(`exported funcs   : ${exportedFunctions.length}`)

// --- 2. compile wasm-probe bridge sources ------------------------------------
// SmApiBridgeEx.cpp / SmApiTessellateEx.cpp provide the `*Ex` C entry points
// faijs binds. They live outside SMLib/SM_API on purpose (no upstream patch).
const probeSrcDir = join(cfg.usdBrep, 'wasm-probe', 'src')
mustExist(probeSrcDir, 'wasm-probe/src')
const probeSrcs = readdirSync(probeSrcDir).filter((n) => n.endsWith('.cpp'))
console.log(`probe srcs       : ${probeSrcs.length}`)

await Promise.all(
  probeSrcs.map(
    (n) =>
      new Promise((done, reject) => {
        const src = join(probeSrcDir, n)
        const o = join(cfg.probeObj, n.replace(/\.cpp$/, '.o'))
        const p = spawn(
          cfg.emcc,
          [src, '-o', o, ...incArgs, ...defArgs,
            '-std=c++17', '-fwasm-exceptions', '-include', 'SmApiGeneral.h', '-O2', '-c'],
          { shell: true, env: { ...process.env, EMSDK_QUIET: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
        )
        let err = ''
        p.stderr.on('data', (c) => (err += c))
        p.stdout.on('data', (c) => (err += c))
        p.on('close', (code) => {
          if (code !== 0) {
            console.error(`FAIL(${code}) ${src}`)
            console.error(err.split('\n').slice(0, 10).join('\n'))
            reject(new Error(`probe compile failed: ${n}`))
          } else done()
        })
      }),
  ),
)

// --- 3. link -----------------------------------------------------------------
const objects = [
  ...readdirSync(cfg.obj).filter((n) => n.endsWith('.o')).map((n) => join(cfg.obj, n)),
  ...readdirSync(cfg.probeObj).filter((n) => n.endsWith('.o')).map((n) => join(cfg.probeObj, n)),
]
console.log(`objects          : ${objects.length}`)

const rawWasm = join(cfg.out, 'smlib_standalone.raw.wasm')
const linkArgs = [
  ...objects,
  '-o', rawWasm,
  '-msimd128',
  '-mtail-call',
  '-O3',
  ...(cfg.ehModel === 'js'
    ? // JS exception model: no `tag` section, which is the WeChat iOS
      // requirement. The cost is the env.invoke_* imports the host must forward.
      ['-sDISABLE_EXCEPTION_CATCHING=0']
    : ['-fwasm-exceptions']),
  '-sSTANDALONE_WASM=1',
  '-sALLOW_MEMORY_GROWTH=1',
  '-sINITIAL_MEMORY=134217728',
  '-sMAXIMUM_MEMORY=4294967296',
  '-sSTACK_SIZE=5242880',
  '--no-entry',
  '-Wl,--export-table',
  `-sEXPORTED_FUNCTIONS=@${exportsPath}`,
]
const rspPath = join(cfg.out, 'link.rsp')
writeFileSync(rspPath, linkArgs.map((a) => `"${a}"`).join('\n') + '\n')

console.log('linking...')
const link = sh(cfg.emcc, [`@${rspPath}`])
if (link.status !== 0 || !existsSync(rawWasm)) {
  console.error(link.stdout || '')
  console.error(link.stderr || '')
  throw new Error('link failed')
}

// --- 4. wasm-opt -------------------------------------------------------------
let wasmPath = rawWasm
if (cfg.opt && existsSync(cfg.wasmOpt)) {
  const optWasm = join(cfg.out, 'smlib_standalone.wasm')
  console.log('wasm-opt...')
  const o = sh(cfg.wasmOpt, [
    rawWasm, '-o', optWasm,
    // --translate-to-new-eh only applies to native wasm EH input; running it on
    // a JS-EH module (which has no EH instructions) is a no-op at best.
    ...(cfg.ehModel === 'js' ? [] : ['--translate-to-new-eh', '--experimental-new-eh']),
    '--strip-debug', '--strip-producers',
    '--enable-bulk-memory', '--enable-bulk-memory-opt', '--enable-sign-ext',
    '--enable-nontrapping-float-to-int', '--enable-mutable-globals',
    '--enable-exception-handling', '--enable-reference-types',
    '--enable-multivalue', '--enable-simd', '--enable-tail-call',
  ])
  if (o.status !== 0 || !existsSync(optWasm)) {
    console.error(o.stdout || '')
    console.error(o.stderr || '')
    throw new Error('wasm-opt failed')
  }
  wasmPath = optWasm
} else {
  wasmPath = join(cfg.out, 'smlib_standalone.wasm')
  copyFileSync(rawWasm, wasmPath)
}

// --- 5. brotli ---------------------------------------------------------------
const raw = readFileSync(wasmPath)
const br = brotliCompressSync(raw, {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
    [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
  },
})
writeFileSync(join(cfg.out, 'smlib_standalone.wasm.br'), br)

// --- 6. gates ----------------------------------------------------------------
const mod = new WebAssembly.Module(raw)
const imports = WebAssembly.Module.imports(mod)
const newExports = new Set(WebAssembly.Module.exports(mod).map((e) => e.name))
const invoke = imports.filter((i) => i.name.startsWith('invoke_'))
const ehImports = imports.filter((i) => i.name.includes('cxa') || i.name.includes('setThrew'))
const missing = wanted.filter((n) => !newExports.has(n))

// iOS-safety evidence. The tag section (id 13) is what WXWebAssembly rejects
// with `CompileError: invalid wasm file`; parsing it here keeps the verdict in
// this repo, and the authoritative probe in 3d_editor is run as well when it is
// present so the two cannot drift apart.
const hasTagSection = (() => {
  const b = new Uint8Array(raw)
  let p = 8 // skip magic + version
  while (p < b.length) {
    const id = b[p++]
    let size = 0
    let shift = 0
    let byte
    do {
      byte = b[p++]
      size |= (byte & 0x7f) << shift
      shift += 7
    } while (byte & 0x80)
    if (id === 13) return true
    p += size
  }
  return false
})()

let iosProbeVerdict = 'skipped (probe not found)'
if (existsSync(cfg.iosProbe)) {
  // Two Windows traps here, both of which produce a *false* FAIL:
  //   * `shell: false` — the system node lives in "C:\Program Files\...", and
  //     cmd.exe splits that on the space ("'C:\PROGRAM' is not recognized").
  //   * stdin must be 'ignore' explicitly, because `encoding` implies
  //     stdio='pipe' and creating a stdin pipe for the child makes
  //     CreateProcess fail with EBUSY. Same trap 3d_editor's audit.mjs records.
  const pr = sh(process.execPath, [cfg.iosProbe, wasmPath], {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  iosProbeVerdict = pr.status === 0 ? 'PASS' : `FAIL (status=${pr.status})`
  if (pr.status !== 0 && pr.stderr) {
    console.error(`  probe stderr: ${String(pr.stderr).split('\n')[0]}`)
  }
}

const emccVer = sh(cfg.emcc, ['--version']).stdout.split('\n')[0].trim()
console.log('')
console.log(`emcc             : ${emccVer}`)
console.log(`wasm             : ${raw.length} B`)
console.log(`brotli q11       : ${br.length} B  (limit ${cfg.sizeLimit})`)
console.log(`imports          : ${imports.length}  (invoke_* ${invoke.length}, cxa/setThrew ${ehImports.length})`)
console.log(`exports          : ${newExports.size}  (missing vs baseline ${missing.length})`)
console.log(`tag section      : ${hasTagSection ? 'present (exception-handling)' : 'absent'}`)
console.log(`iOS feature probe: ${iosProbeVerdict}`)
if (imports.length) {
  console.log(`  import list    : ${imports.map((i) => `${i.module}.${i.name}`).join(', ')}`)
}

const problems = []
// The two models are gated on different things, because each model's whole
// point is the property the other one lacks.
if (cfg.ehModel === 'wasm') {
  if (invoke.length > 0) problems.push(`${invoke.length} env.invoke_* imports (JS EH model)`)
  if (ehImports.length > 0) problems.push(`${ehImports.length} cxa/setThrew imports`)
  if (!hasTagSection) problems.push('no tag section: expected native wasm EH')
} else {
  if (hasTagSection) problems.push('tag section present: WeChat iOS rejects this at load time')
  if (iosProbeVerdict.startsWith('FAIL')) problems.push(`3d_editor iOS feature probe: ${iosProbeVerdict}`)
}
if (missing.length > 0) {
  problems.push(`${missing.length} baseline exports missing: ${missing.slice(0, 5).join(', ')}`)
}
if (br.length > cfg.sizeLimit) problems.push(`brotli ${br.length} B > limit ${cfg.sizeLimit} B`)
if (problems.length) {
  for (const p of problems) console.error(`GATE FAIL: ${p}`)
  process.exit(1)
}
console.log('gates            : PASS')
