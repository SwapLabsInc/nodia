import { concat, fromBase64, hex, random, sha256, toBase64, utf8 } from './bytes'
import { AccessFault, invitation, type Invitation } from './schema'

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const labelled = (label: string, ...parts: Uint8Array[]) =>
  sha256(concat(utf8(label + '\0'), ...parts))

export const newNonce = () => toBase64(random(32))
export const commitmentTo = async (nonce: string) =>
  hex(await labelled('nodia/pair-commit/1', fromBase64(nonce)))

// Both screens show this. The candidate has committed to its nonce before it sees the owner's, so a
// party in the middle gets one blind guess in a million, not a search.
export async function verificationDigits(input: {
  owner: string
  device: string
  seal: string
  deviceNonce: string
  ownerNonce: string
}) {
  const { owner, device, seal, deviceNonce, ownerNonce } = input
  const digest = await labelled(
    'nodia/pair-digits/1',
    ...[owner, device, seal, deviceNonce, ownerNonce].map(fromBase64)
  )
  const value = new DataView(digest.buffer).getBigUint64(0) % 1_000_000n
  return value.toString().padStart(6, '0')
}

const mailbox = async (label: string, bytes: Uint8Array) =>
  'mb-' + toBase64((await labelled(label, bytes)).slice(0, 18))
// The relay learns only the mailbox. It cannot work back to the secret in the link.
export const mailboxForSecret = (secret: string) => mailbox('nodia/mailbox/1', fromBase64(secret))
export const mailboxForCode = (code: string) =>
  mailbox('nodia/mailbox-code/1', utf8(normalizeCode(code)))

export function newCode() {
  const letters = Array.from(random(8), (b) => alphabet[b % 32]).join('')
  return letters.slice(0, 4) + '-' + letters.slice(4)
}
export function normalizeCode(input: string) {
  const code = input.toUpperCase().replace(/[\s-]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1')
  if (code.length !== 8 || [...code].some((c) => !alphabet.includes(c)))
    throw new AccessFault('invalid', 'Enter the 8 characters shown on your computer')
  return code.slice(0, 4) + '-' + code.slice(4)
}

export const invitationLink = (app: string, value: Invitation) =>
  new URL(app).origin + '/#' + toBase64(utf8(JSON.stringify(invitation.parse(value))))

// Accepts only a link to this very app, so scanning a stranger's code cannot load or trust anything.
export function readInvitation(link: string, app: string, now = Date.now()): Invitation {
  let value: unknown
  try {
    const url = new URL(link)
    if (url.origin !== new URL(app).origin || url.pathname !== '/' || url.search) throw new Error()
    value = JSON.parse(new TextDecoder().decode(fromBase64(url.hash.slice(1))))
  } catch {
    throw new AccessFault('invalid', 'This is not a Nodia pairing code')
  }
  const parsed = invitation.safeParse(value)
  if (!parsed.success) throw new AccessFault('invalid', 'This is not a Nodia pairing code')
  if (parsed.data.expiresAt <= now) throw new AccessFault('expired', 'This pairing code expired')
  return parsed.data
}
