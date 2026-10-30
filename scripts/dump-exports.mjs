// Dumps the export names of a wasm module, one per line (sorted).
//
// Used as the parity gate for the "raw" build target: the drop-in replacement
// for faijs's vendored smlib_standalone.wasm must export every symbol the
// current one does, or faijs's loader (`find(fragment)`) silently binds nothing.
import { readFileSync } from 'node:fs'

const path = process.argv[2]
if (!path) {
  console.error('usage: dump-exports.mjs <file.wasm>')
  process.exit(2)
}

const bytes = new Uint8Array(readFileSync(path))
const mod = new WebAssembly.Module(bytes)
const names = WebAssembly.Module.exports(mod).map((e) => e.name).sort()

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(names, null, 2))
} else {
  for (const n of names) process.stdout.write(n + '\n')
}
console.error(`exports: ${names.length}`)
