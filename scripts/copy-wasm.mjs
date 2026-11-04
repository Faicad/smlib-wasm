// Stage the linked wasm for packaging: build/out -> wasm/. The npm package
// ships native EH at @faicad/smlib-wasm/wasm so node/web resolve one path;
// JS EH is staged separately for WeChat/iOS consumers that reject wasm tags.
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ehModel = process.argv.includes('--eh-model')
  ? process.argv[process.argv.indexOf('--eh-model') + 1]
  : 'wasm'
const src = join(
  REPO,
  'build',
  ehModel === 'js' ? 'out-js-eh' : 'out',
  'smlib_wasm.wasm',
)
const dstName = ehModel === 'js' ? 'smlib_wasm.js-eh.wasm' : 'smlib_wasm.wasm'
const dstDir = join(REPO, 'wasm')
mkdirSync(dstDir, { recursive: true })
copyFileSync(src, join(dstDir, dstName))
console.log(`wasm       : staged wasm/${dstName} (eh=${ehModel})`)
