// Loading the module on three hosts: node, browser, and WeChat mini program.
//
// The WeChat path is the one that matters most and the one that was never
// verified for the previous module: WeChat has no JS glue file, so it uses
// WXWebAssembly against a path inside the package, and any unexpected import is
// a load-time failure rather than a runtime surprise.
//
// All hosts instantiate through compile + `new WebAssembly.Instance` instead of
// the `WebAssembly.instantiate` convenience overloads: their return type flips
// between Instance and {instance, module} depending on which overload wins, and
// getting that wrong is a compile-time surprise, not a runtime one.
import { bindSmlibRuntime, smwImports, type SmwRawExports } from './raw.js'

export interface WechatWebAssembly {
  instantiate(
    path: string,
    imports: WebAssembly.Imports,
  ): Promise<WebAssembly.Instance>
}

declare const WXWebAssembly: WechatWebAssembly | undefined

function wechatHost(): WechatWebAssembly | undefined {
  return typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : undefined
}

export type SmlibWasmSource =
  | { kind: 'bytes'; bytes: ArrayBuffer | Uint8Array }
  | { kind: 'url'; url: string }
  | { kind: 'nodePath'; path: string }
  | { kind: 'wechatPath'; path: string }

function instantiateExports(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
): SmwRawExports {
  const instance = new WebAssembly.Instance(module, imports)
  bindSmlibRuntime(instance.exports as SmwRawExports)
  return instance.exports as SmwRawExports
}

export async function loadSmlibWasm(
  source: SmlibWasmSource,
): Promise<SmwRawExports> {
  const imports = smwImports()

  switch (source.kind) {
    case 'bytes': {
      const src = source.bytes
      // Normalize to a plain ArrayBuffer-backed view: a caller-typed
      // Uint8Array may carry ArrayBufferLike, which compile() rejects.
      const bytes = src instanceof Uint8Array ? Uint8Array.from(src) : new Uint8Array(src)
      const module = await WebAssembly.compile(bytes)
      return instantiateExports(module, imports)
    }

    case 'url': {
      const res = await fetch(source.url)
      if (!res.ok) throw new Error(`fetch ${source.url} failed: ${res.status}`)
      const bytes = new Uint8Array(await res.arrayBuffer())
      const module = await WebAssembly.compile(bytes)
      return instantiateExports(module, imports)
    }

    case 'nodePath': {
      const { readFile } = await import('node:fs/promises')
      // Copy into a plain ArrayBuffer-backed view: readFile's Buffer type can
      // carry ArrayBufferLike, which WebAssembly.compile rejects.
      const buf = await readFile(source.path)
      const bytes = new Uint8Array(buf.byteLength)
      bytes.set(buf)
      const module = await WebAssembly.compile(bytes)
      return instantiateExports(module, imports)
    }

    case 'wechatPath': {
      const wx = wechatHost()
      if (!wx) {
        throw new Error('WXWebAssembly is not available on this host')
      }
      const instance = await wx.instantiate(source.path, imports)
      const exports = instance.exports as SmwRawExports
      bindSmlibRuntime(exports)
      return exports
    }
  }
}
