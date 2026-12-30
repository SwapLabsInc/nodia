import { z } from 'zod'
import { limits } from './limits'
import { key, mailboxId, signed } from './schema'

const ref = z.number().int().nonnegative().max(0xffffffff)
const reason = z.string().max(40)
export const hosts = z.enum(['node', 'authority', 'owner'])
export const peerInfo = z.strictObject({ peer: key, role: hosts })
export type PeerInfo = z.infer<typeof peerInfo>

export const toRelay = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    ticket: signed.optional(),
    denials: signed.optional(),
    mailbox: mailboxId.optional(),
    // Only for a server that is embedded in a workspace, which otherwise refuses foreign routes.
    pass: signed.optional(),
    proof: signed.optional()
  }),
  // Swaps in a newer ticket without dropping live circuits.
  z.strictObject({ t: z.literal('renew'), ticket: signed, denials: signed.optional() }),
  z.strictObject({ t: z.literal('list'), ref, after: key.optional() }),
  z.strictObject({ t: z.literal('open'), ref, peer: key.optional() }),
  z.strictObject({ t: z.literal('close'), circuit: ref, reason }),
  z.strictObject({ t: z.literal('pong') })
])
export const fromRelay = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('challenge'), nonce: key }),
  z.strictObject({ t: z.literal('welcome'), expiresAt: z.number() }),
  z.strictObject({
    t: z.literal('peers'),
    ref,
    peers: z.array(peerInfo).max(limits.peersPerReply)
  }),
  z.strictObject({ t: z.literal('opened'), ref, circuit: ref }),
  z.strictObject({ t: z.literal('refused'), ref: ref.optional(), reason }),
  z.strictObject({
    t: z.literal('incoming'),
    circuit: ref,
    role: z.enum(['device', 'node', 'authority', 'owner', 'candidate'])
  }),
  z.strictObject({ t: z.literal('closed'), circuit: ref, reason }),
  z.strictObject({ t: z.literal('ping') })
])
export type ToRelay = z.infer<typeof toRelay>
export type FromRelay = z.infer<typeof fromRelay>

export type Frame = string | Uint8Array
// A circuit number followed by ciphertext.
export function pack(circuit: number, bytes: Uint8Array) {
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, circuit)
  out.set(bytes, 4)
  return out
}
export function unpack(frame: Uint8Array) {
  if (frame.length < 5 || frame.length > limits.frameBytes + 4) throw new Error('Invalid frame')
  return {
    circuit: new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0),
    bytes: frame.subarray(4)
  }
}
