import { connect, connectUnverified } from '../../../src/access/protocol/channel'
import {
  commitmentTo,
  mailboxForCode,
  newNonce,
  verificationDigits
} from '../../../src/access/protocol/pairing'
import { connectRelay } from '../../../src/access/protocol/relay-client'
import { AccessFault, relayUrl, type Invitation } from '../../../src/access/protocol/schema'
import { openDirectory, type Directory } from './network'
import type { Device, Paired } from './storage'

export type Way = { invitation: Invitation } | { code: string; relay: string }

export async function defaultRelay(): Promise<string | undefined> {
  try {
    const response = await fetch('/config.json', { credentials: 'omit' })
    const parsed = relayUrl.safeParse(((await response.json()) as { relay?: unknown }).relay)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

// Runs one attempt. The caller retries with the same device, which the owner recognises.
export async function pairOnce(
  way: Way,
  device: Device,
  name: string,
  show: (digits: string) => void,
  signal: AbortSignal
): Promise<{ paired: Paired; directory: Directory }> {
  const invitation = 'invitation' in way ? way.invitation : undefined
  const relay = 'invitation' in way ? way.invitation.relay : way.relay
  const mailbox = 'invitation' in way ? way.invitation.mailbox : await mailboxForCode(way.code)
  const link = await connectRelay({ url: relay, identity: device.me, mailbox, signal })
  const stop = () => link.close()
  signal.addEventListener('abort', stop, { once: true })
  try {
    const pipe = await link.open()
    const channel = invitation
      ? await connect(pipe, device.me, { surface: 'pairing', audience: invitation.owner })
      : await connectUnverified(pipe, device.me)
    const nonce = newNonce()
    const begun = await channel.call('pair.begin', {
      commitment: await commitmentTo(nonce),
      seal: device.seal,
      label: name,
      platform: platform(),
      secret: invitation?.secret
    })
    show(
      await verificationDigits({
        // With a typed code this is whoever answered. The person comparing the numbers decides.
        owner: channel.remote,
        device: device.me.key,
        seal: device.seal,
        deviceNonce: nonce,
        ownerNonce: begun.nonce
      })
    )
    const { owner, snapshot } = await channel.call(
      'pair.reveal',
      { nonce },
      { timeoutMs: 11 * 60_000 }
    )
    if (owner !== channel.remote) throw new AccessFault('unauthorized', 'Another computer answered')
    const directory = await openDirectory(snapshot, owner, device)
    return {
      directory,
      paired: { owner, network: directory.view.network, relay, pairedAt: Date.now(), name }
    }
  } finally {
    signal.removeEventListener('abort', stop)
    link.close()
  }
}
export function platform() {
  const agent = navigator.userAgent
  if (/iPhone|iPod/.test(agent)) return 'iPhone'
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return 'iPad'
  if (/Android/.test(agent)) return 'Android'
  return 'Browser'
}
export const installed = () =>
  matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true
