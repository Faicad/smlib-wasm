// Scratch: what does planar_faces do with a single open line? (delete after)
import { harness, loadWasm, Status } from './lib.mjs'

const x = loadWasm()
const t = harness(x)
x.smw_init()

const lone = t.make(x.smw_make_line_segment, 0, 0, 0, 10, 0, 0)
const idsP = t.allocU32(1)
t.u32().set([lone], idsP >>> 2)
const outP = t.allocU32(1)
const st = x.smw_planar_faces(idsP, 1, outP)
console.log('planar_faces(lone line): status =', st, `(${Status[st]})`, 'msg =', JSON.stringify(t.readMessage()))
console.log('out id =', t.readU32(outP), 'live curves =', x.smw_live_count(5))
const lenP = t.allocF64(1)
const st2 = x.smw_curve_length(lone, lenP)
console.log('curve_length(lone) after: status =', st2, 'len =', t.readF64(lenP))

// also: negative-radius sphere
const st3 = x.smw_make_sphere(0, 0, 0, -1, t.allocU32(1))
console.log('make_sphere(-1): status =', st3, `(${Status[st3]})`, 'msg =', JSON.stringify(t.readMessage()))
