// Dump a wasm module's imports/exports so CI can assert on the EH shape.
// Usage: node scripts/dump-imports.mjs <file.wasm> [--json]
//
// The property under test (plan §8 P0-a): a `-fwasm-exceptions` + wasm-opt
// `--translate-to-new-eh` build must contain NO `env.invoke_*` imports. Those
// imports are the JS-exception shims that emscripten emits for call_indirect;
// they are the top suspect for the unexplained WeChat crashes.
import { readFileSync } from 'node:fs'

const path = process.argv[2]
if (!path) {
  console.error('usage: node scripts/dump-imports.mjs <file.wasm> [--json]')
  process.exit(2)
}
const asJson = process.argv.includes('--json')

const mod = new WebAssembly.Module(readFileSync(path))
const imports = WebAssembly.Module.imports(mod)
const exports = WebAssembly.Module.exports(mod)

const grouped = new Map()
for (const im of imports) {
  const key = `${im.module}`
  if (!grouped.has(key)) grouped.set(key, [])
  grouped.get(key).push(im.name)
}

const invoke = imports.filter((i) => i.name.startsWith('invoke_'))
const ehRelated = imports.filter(
  (i) =>
    i.name.startsWith('invoke_') ||
    i.name.includes('exception') ||
    i.name.includes('cxa') ||
    i.name.includes('setThrew') ||
    i.name.includes('getTempRet'),
)

const summary = {
  file: path,
  importCount: imports.length,
  exportCount: exports.length,
  invokeImports: invoke.map((i) => `${i.module}.${i.name}`),
  ehRelatedImports: ehRelated.map((i) => `${i.module}.${i.name}`),
  importsByModule: Object.fromEntries(
    [...grouped].map(([k, v]) => [k, v.sort()]),
  ),
}

if (asJson) {
  console.log(JSON.stringify(summary, null, 2))
} else {
  console.log(`file           : ${summary.file}`)
  console.log(`imports        : ${summary.importCount}`)
  console.log(`exports        : ${summary.exportCount}`)
  console.log(`invoke_*       : ${summary.invokeImports.length}`)
  for (const n of summary.invokeImports) console.log(`   ${n}`)
  for (const [m, names] of Object.entries(summary.importsByModule)) {
    console.log(`  [${m}] (${names.length})`)
    for (const n of names) console.log(`     ${n}`)
  }
}

// Exit code is the gate: 0 = clean (no invoke_*), 1 = JS-EH shims present.
process.exit(invoke.length === 0 ? 0 : 1)
