// Shared harness for the p2 suite: loads the same build every p2 file tests,
// with the exact import stubs a browser or WeChat host would have to provide,
// and hands out check/alloc/geometry helpers so each per-method test stays a
// one-liner. p0/p1 keep their inline stubs on purpose: they document the
// standalone contract each new host must reproduce.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bindSmlibRuntime, createSmlibModuleImports } from '../dist/raw.js'

export const REPO = resolve(fileURLToPath(new URL('../', import.meta.url)))

export const Status = {
  Ok: 0,
  ErrNotInitialized: 1,
  ErrBadId: 2,
  ErrWrongKind: 3,
  ErrStaleSubshape: 4,
  ErrOom: 5,
  ErrInternal: 6,
  ErrUseAfterRelease: 7,
  ErrKernel: 8,
  ErrNullOut: 9,
  ErrBadArg: 10,
}
export const StatusName = Object.fromEntries(
  Object.entries(Status).map(([k, v]) => [v, k]),
)

export const Kind = { Solid: 1, Face: 2, Edge: 3, Mesh: 4, Curve: 5, Surface: 6 }

const jsEhInstances = new WeakSet()

export function loadWasm(wasmPath = join(REPO, 'build', 'out', 'smlib_wasm.wasm')) {
  const bytes = readFileSync(wasmPath)
  const mod = new WebAssembly.Module(bytes)
  // JS-EH modules carry env.invoke_*/__cxa_* imports: instantiate them through
  // the dist runtime (the same one the WeChat worker uses) instead of the
  // native-only stub set, so every p2 file can run against either EH model:
  //   node test/p2-ops.mjs --wasm wasm/smlib_wasm.js-eh.wasm
  if (WebAssembly.Module.imports(mod).some((i) => i.module === 'env')) {
    const inst = new WebAssembly.Instance(mod, createSmlibModuleImports(mod))
    bindSmlibRuntime(inst.exports)
    jsEhInstances.add(inst.exports)
    return inst.exports
  }
  let inst = null
  const wasi = {
    clock_time_get: () => 0,
    fd_close: () => 0,
    fd_read: () => 0,
    fd_seek: () => 0,
    fd_write: () => 0,
    proc_exit: () => 0,
    environ_get: () => 0,
    environ_sizes_get: (countPtr, bufSizePtr) => {
      const dv = new DataView(inst.exports.memory.buffer)
      dv.setUint32(countPtr >>> 0, 0, true)
      dv.setUint32(bufSizePtr >>> 0, 0, true)
      return 0
    },
  }
  inst = new WebAssembly.Instance(mod, {
    wasi_snapshot_preview1: wasi,
    env: {
      __syscall_dup3: () => 0,
      emscripten_notify_memory_growth: () => {},
    },
  })
  return inst.exports
}

// The dist runtime is a per-process singleton (same constraint as emcc's own
// glue), so a JS-EH instance only works while it is the bound one. Tests that
// instantiate a second JS-EH module (instance-isolation gates) must hand the
// binding back before touching the main instance again. No-op for native.
export function rebindRuntime(x) {
  if (jsEhInstances.has(x)) bindSmlibRuntime(x)
}

export function harness(x) {
  const checks = []
  const check = (name, cond, detail = '') => {
    const ok = !!cond
    checks.push({ name, ok })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? '  -- ' + detail : ''}`)
    return ok
  }

  // Typed-array views are rebuilt per call: malloc can grow the heap and
  // detach every previously created view.
  const u8 = () => new Uint8Array(x.memory.buffer)
  const u32 = () => new Uint32Array(x.memory.buffer)
  const f32 = () => new Float32Array(x.memory.buffer)
  const f64 = () => new Float64Array(x.memory.buffer)

  const alloc = (n) => {
    const p = x.malloc(n)
    if (p === 0) throw new Error('malloc failed')
    return p
  }
  const allocU32 = (n) => alloc(n * 4)
  const allocF64 = (n) => alloc(n * 8)
  const free = (p) => x.free(p)

  const readU32 = (p) => u32()[p >>> 2]
  const readF64 = (p) => f64()[p >>> 3]
  const readCStr = (p, n) => Buffer.from(u8().subarray(p, p + n)).toString('utf8')

  const readMessage = () => {
    const n = x.smw_last_message(0, 0)
    if (n === 0) return ''
    const p = alloc(n + 1)
    x.smw_last_message(p, n + 1)
    const s = readCStr(p, n)
    free(p)
    return s
  }

  // P2 acceptance rule: a failure branch must assert the returned status,
  // smw_last_status() and a non-empty message (no silent failures).
  const expectOk = (name, st) => {
    const ok = st === Status.Ok
    return check(name, ok, ok ? '' : `status=${StatusName[st] ?? st} msg="${readMessage()}"`)
  }
  const expectFail = (name, st, expected) => {
    const ok = st === expected && x.smw_last_status() === expected
    const msg = readMessage()
    return check(name, ok && msg.length > 0,
      `status=${StatusName[st] ?? st} want=${StatusName[expected]} msg="${msg}"`)
  }

  // Generic creator call: fn(...args, outId) -> id. Throws on failure so a
  // broken setup never silently produces id 0.
  const make = (fn, ...args) => {
    const p = allocU32(1)
    const st = fn(...args, p)
    if (st !== Status.Ok) {
      throw new Error(`${fn.name} failed: ${readMessage()}`)
    }
    const id = readU32(p)
    free(p)
    if (id === 0) throw new Error(`${fn.name} returned id 0`)
    return id
  }

  const volume = (id) => {
    const p = allocF64(1)
    const st = x.smw_brep_volume(id, p)
    if (st !== Status.Ok) throw new Error(`brep_volume(${id}) failed: ${readMessage()}`)
    const v = readF64(p)
    free(p)
    return v
  }
  const bbox = (id, tight = 1) => {
    const p = allocF64(6)
    const st = x.smw_brep_bbox(id, tight ? 1 : 0, p)
    if (st !== Status.Ok) throw new Error(`brep_bbox(${id}) failed: ${readMessage()}`)
    const b = Array.from(f64().subarray(p >>> 3, (p >>> 3) + 6))
    free(p)
    return b
  }
  const area = (id, acc = 1e-4) => {
    const p = allocF64(1)
    const st = x.smw_brep_area(id, acc, p)
    if (st !== Status.Ok) throw new Error(`brep_area(${id}) failed: ${readMessage()}`)
    const a = readF64(p)
    free(p)
    return a
  }

  const getFaces = (id) => {
    const outP = allocU32(64)
    const cntP = allocU32(1)
    const st = x.smw_get_faces(id, outP, 64, cntP)
    if (st !== Status.Ok) throw new Error(`get_faces(${id}) failed: ${readMessage()}`)
    const n = readU32(cntP)
    const ids = Array.from(u32().subarray(outP >>> 2, (outP >>> 2) + n))
    free(outP)
    free(cntP)
    return ids
  }
  const getEdges = (id) => {
    const outP = allocU32(64)
    const cntP = allocU32(1)
    const st = x.smw_get_edges(id, outP, 64, cntP)
    if (st !== Status.Ok) throw new Error(`get_edges(${id}) failed: ${readMessage()}`)
    const n = readU32(cntP)
    const ids = Array.from(u32().subarray(outP >>> 2, (outP >>> 2) + n))
    free(outP)
    free(cntP)
    return ids
  }
  const faceBbox = (faceId, tight = 1) => {
    const p = allocF64(6)
    const st = x.smw_face_bbox(faceId, tight ? 1 : 0, p)
    if (st !== Status.Ok) throw new Error(`face_bbox(${faceId}) failed: ${readMessage()}`)
    const b = Array.from(f64().subarray(p >>> 3, (p >>> 3) + 6))
    free(p)
    return b
  }
  const edgeVertices = (edgeId) => {
    const p = allocF64(6)
    const st = x.smw_edge_vertices(edgeId, p)
    if (st !== Status.Ok) throw new Error(`edge_vertices(${edgeId}) failed: ${readMessage()}`)
    const v = Array.from(f64().subarray(p >>> 3, (p >>> 3) + 6))
    free(p)
    return v
  }
  const faceLoops = (faceId) => {
    const needP = allocU32(1)
    let st = x.smw_face_loops(faceId, 0, 0, needP)
    if (st !== Status.Ok) throw new Error(`face_loops(${faceId}) size query failed: ${readMessage()}`)
    const need = readU32(needP)
    free(needP)
    const bufP = allocU32(need)
    const outP = allocU32(1)
    st = x.smw_face_loops(faceId, bufP, need, outP)
    if (st !== Status.Ok) throw new Error(`face_loops(${faceId}) failed: ${readMessage()}`)
    const w = u32()
    const base = bufP >>> 2
    const nL = w[base]
    const nO = w[base + 1]
    const counts = Array.from(w.subarray(base + 3, base + 3 + nL))
    const edges = Array.from(w.subarray(base + 3 + nL, base + 3 + nL + nO))
    const orients = Array.from(w.subarray(base + 3 + nL + nO, base + 3 + nL + 2 * nO))
    free(bufP)
    free(outP)
    return { need, nL, nO, counts, edges, orients }
  }

  const meshCounts = (meshId) => {
    const p = allocU32(5)
    const st = x.smw_mesh_counts(meshId, p)
    if (st !== Status.Ok) throw new Error(`mesh_counts(${meshId}) failed: ${readMessage()}`)
    const c = Array.from(u32().subarray(p >>> 2, (p >>> 2) + 5))
    free(p)
    return c
  }

  const near = (a, b, tol) => Math.abs(a - b) <= tol

  // Release everything and assert the arena is empty: the leak contract that
  // every p2 file ends on.
  const finish = (label) => {
    x.smw_release_all()
    const p = allocU32(4)
    const st = x.smw_stats(p)
    const stats = Array.from(u32().subarray(p >>> 2, (p >>> 2) + 4))
    free(p)
    const clean = st === Status.Ok && stats[3] === 0
    check(`${label}: arena empty after release_all`, clean, `stats=[${stats}]`)
    const failed = checks.filter((c) => !c.ok)
    console.log('')
    console.log(`${label}: ${checks.length - failed.length}/${checks.length} passed`)
    process.exitCode = failed.length ? 1 : 0
    return failed.length === 0
  }

  return {
    x, check, expectOk, expectFail, near,
    u8, u32, f32, f64, alloc, allocU32, allocF64, free,
    readU32, readF64, readCStr, readMessage,
    make, volume, bbox, area, getFaces, getEdges, faceBbox, edgeVertices,
    faceLoops, meshCounts, finish,
  }
}
