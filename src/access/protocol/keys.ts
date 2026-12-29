import { fromBase64, hex, sha256, toBase64, utf8, concat, type Bytes } from './bytes'

export type Identity = {
  key: string
  raw: Bytes
  sign: (message: Uint8Array) => Promise<Bytes>
}
export type StoredKeys = { sign: string; seal: string }

export async function identity(pair: CryptoKeyPair): Promise<Identity> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return {
    key: toBase64(raw),
    raw,
    sign: async (message) =>
      new Uint8Array(await crypto.subtle.sign('Ed25519', pair.privateKey, message as Bytes))
  }
}

export async function verify(key: string, message: Uint8Array, signature: Uint8Array) {
  const raw = fromBase64(key)
  if (raw.length !== 32 || signature.length !== 64) return false
  const imported = await crypto.subtle.importKey('raw', raw, 'Ed25519', false, ['verify'])
  return crypto.subtle.verify('Ed25519', imported, signature as Bytes, message as Bytes)
}

// Browsers keep extractable = false. Node persists PKCS#8 in an owner-only file.
export async function generateKeys(extractable: boolean) {
  const [sign, seal] = await Promise.all([
    crypto.subtle.generateKey('Ed25519', extractable, ['sign', 'verify']),
    crypto.subtle.generateKey('X25519', extractable, ['deriveBits'])
  ])
  return { sign: sign as CryptoKeyPair, seal: seal as CryptoKeyPair }
}
export type Keys = Awaited<ReturnType<typeof generateKeys>>

export async function publicSealKey(pair: CryptoKeyPair) {
  return toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
}

async function exportPair(pair: CryptoKeyPair) {
  const secret = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  const open = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  return toBase64(secret) + '.' + toBase64(open)
}
export async function exportKeys(keys: Keys): Promise<StoredKeys> {
  return { sign: await exportPair(keys.sign), seal: await exportPair(keys.seal) }
}
export async function importKeys(stored: StoredKeys): Promise<Keys> {
  async function pair(value: string, name: string, secret: KeyUsage[], open: KeyUsage[]) {
    const [privatePart, publicPart] = value.split('.').map(fromBase64)
    return {
      privateKey: await crypto.subtle.importKey('pkcs8', privatePart, name, false, secret),
      publicKey: await crypto.subtle.importKey('raw', publicPart, name, true, open)
    }
  }
  return {
    sign: await pair(stored.sign, 'Ed25519', ['sign'], ['verify']),
    seal: await pair(stored.seal, 'X25519', ['deriveBits'], [])
  }
}

async function derived(label: string, key: string) {
  return hex(await sha256(concat(utf8(label + '\0'), fromBase64(key)))).slice(0, 32)
}
// Both identifiers commit to a public key, so holding one is enough to check its signer.
export const networkId = async (owner: string) => 'net-' + (await derived('nodia/network/1', owner))
export const routeId = async (routing: string) => 'rt-' + (await derived('nodia/route/1', routing))
