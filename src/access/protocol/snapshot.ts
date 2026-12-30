import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core'
import { concat, fromBase64, hex, sha256, text, toBase64, utf8, type Bytes } from './bytes'
import { networkId, type Identity } from './keys'
import { limits } from './limits'
import {
  AccessFault,
  payloads,
  snapshot as snapshotSchema,
  type Bodies,
  type Payloads,
  type Snapshot,
  type Version
} from './schema'
import { open, sign } from './signed'

export type Manifest = Bodies['manifest'] & { signer: string }
export type Verified = { snapshot: Snapshot; manifest: Manifest }
type Revision = Pick<Manifest, 'network' | 'epoch' | 'revision'>

const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm()
})
const info = (r: Revision, to: string) =>
  utf8(['nodia/envelope/1', r.network, r.epoch, r.revision, to].join('\0'))

async function seal(payload: Payloads[keyof Payloads], to: string, sealKey: string) {
  const json = JSON.stringify(payload)
  // Trailing spaces hide how many workspaces a device can see. JSON.parse ignores them.
  const padded = utf8(json.padEnd(Math.ceil(json.length / 2048) * 2048))
  const recipientPublicKey = await suite.kem.deserializePublicKey(fromBase64(sealKey))
  const { enc, ct } = await suite.seal({ recipientPublicKey, info: info(payload, to) }, padded)
  return concat(new Uint8Array(enc), new Uint8Array(ct))
}

// A key that nothing can be sealed to would stop every later directory from being signed.
export async function checkSealKey(sealKey: string) {
  try {
    const recipientPublicKey = await suite.kem.deserializePublicKey(fromBase64(sealKey))
    await suite.seal({ recipientPublicKey }, new Uint8Array(1))
  } catch {
    throw new AccessFault('invalid', 'Unusable encryption key')
  }
}

export async function createSnapshot(
  owner: Identity,
  manifest: Omit<Bodies['manifest'], 'envelopes'>,
  audience: { to: string; seal: string; payload: Payloads[keyof Payloads] }[]
): Promise<Snapshot> {
  const envelopes: Record<string, string> = {}
  const index: Bodies['manifest']['envelopes'] = []
  for (const { to, seal: sealKey, payload } of audience) {
    payloads[payload.kind].parse(payload)
    const bytes = await seal(payload, to, sealKey)
    if (bytes.length > limits.envelopeBytes) throw new AccessFault('limit', 'Directory too large')
    envelopes[to] = toBase64(bytes)
    index.push({ to, digest: hex(await sha256(bytes)), bytes: bytes.length })
  }
  const snapshot = {
    manifest: await sign('manifest', { ...manifest, envelopes: index }, owner),
    envelopes
  }
  await verifySnapshot(snapshot, owner.key)
  return snapshot
}

// `reader` limits the check to one envelope, for a device that is only given its own.
export async function verifySnapshot(
  value: unknown,
  owner: string,
  reader?: string
): Promise<Verified> {
  const parsed = snapshotSchema.safeParse(value)
  if (!parsed.success) throw new AccessFault('invalid', 'Malformed directory snapshot')
  const manifest = await open('manifest', parsed.data.manifest, owner)
  if (manifest.network !== (await networkId(owner)))
    throw new AccessFault('unauthorized', 'Directory belongs to another network')
  const listed = new Set(manifest.envelopes.map((e) => e.to))
  const given = Object.keys(parsed.data.envelopes)
  if (
    listed.size !== manifest.envelopes.length ||
    given.some((to) => !listed.has(to)) ||
    (reader === undefined ? given.length !== listed.size : given.some((to) => to !== reader))
  )
    throw new AccessFault('invalid', 'Incomplete directory snapshot')
  let total = 0
  for (const { to, digest, bytes } of manifest.envelopes) {
    const value = parsed.data.envelopes[to]
    if (value === undefined) continue
    const raw = fromBase64(value)
    total += raw.length
    if (raw.length !== bytes || hex(await sha256(raw)) !== digest)
      throw new AccessFault('invalid', 'Corrupt directory envelope')
  }
  if (total > limits.snapshotBytes) throw new AccessFault('limit', 'Directory snapshot too large')
  return { snapshot: parsed.data, manifest }
}

export function forReader(snapshot: Snapshot, reader: string): Snapshot {
  const own = snapshot.envelopes[reader]
  return { manifest: snapshot.manifest, envelopes: own === undefined ? {} : { [reader]: own } }
}

export async function openEnvelope<K extends keyof Payloads>(
  kind: K,
  { snapshot, manifest }: Verified,
  reader: string,
  sealPair: CryptoKeyPair
): Promise<Payloads[K]> {
  const value = snapshot.envelopes[reader]
  if (value === undefined) throw new AccessFault('unauthorized', 'No envelope for this key')
  const raw = fromBase64(value)
  let plain: Bytes
  try {
    plain = new Uint8Array(
      await suite.open(
        { recipientKey: sealPair, enc: raw.slice(0, 32), info: info(manifest, reader) },
        raw.slice(32)
      )
    )
  } catch {
    throw new AccessFault('unauthorized', 'Could not open the directory envelope')
  }
  const result = payloads[kind].safeParse(JSON.parse(text(plain)))
  if (!result.success) throw new AccessFault('invalid', 'Unsupported directory payload')
  const payload = result.data as Payloads[K]
  if (
    payload.network !== manifest.network ||
    payload.epoch !== manifest.epoch ||
    payload.revision !== manifest.revision
  )
    throw new AccessFault('invalid', 'Directory payload does not match its manifest')
  return payload
}

export const versionOf = ({ epoch, revision }: Version): Version => ({ epoch, revision })

// A replica only ever moves forward inside one epoch. A new epoch needs explicit re-enrollment.
export function supersedes(current: Verified | undefined, next: Verified): boolean {
  if (!current) return true
  const a = current.manifest
  const b = next.manifest
  if (a.network !== b.network) throw new AccessFault('unauthorized', 'Another network')
  if (a.epoch !== b.epoch) throw new AccessFault('rollback', 'The owner reset trust. Pair again.')
  if (a.revision > b.revision) return false
  if (a.revision === b.revision) {
    if (current.snapshot.manifest.body !== next.snapshot.manifest.body)
      throw new AccessFault('conflict', 'Two directories claim the same revision')
    return false
  }
  return true
}

// Expiry is checked by whoever grants access, against a clock that never runs backwards.
export function memberOf(manifest: Manifest, key: string, now: number) {
  if (manifest.revoked.includes(key)) throw new AccessFault('revoked')
  if (now >= manifest.expiresAt) throw new AccessFault('expired', 'The offline access window ended')
  if (key === manifest.signer) return { role: 'owner' as const }
  // The authority replicates the directory like any runtime, and may do nothing else with one.
  if (manifest.nodes.includes(key) || manifest.authority === key) return { role: 'node' as const }
  const device = manifest.devices.find((d) => d.key === key)
  if (!device) throw new AccessFault('unauthorized')
  if (now >= device.until) throw new AccessFault('expired', 'Access for this device ended')
  return { role: 'device' as const, scopes: device.scopes }
}
export type Membership = ReturnType<typeof memberOf>
