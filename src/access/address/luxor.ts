import {
  InboundDisabledError,
  PortLimitExceededError,
  PreviewUrlClient,
  QuotaExceededError,
  SessionNotFoundError,
  type ExposedPort,
  type Session
} from '@tenkicloud/sandbox'
import { withSession } from '../../ssh'
import { AccessFault, relayUrl } from '../protocol/schema'
import type { Address, Publisher } from '.'

// The part of the provider this module uses. Nothing here can start, stop or end a machine.
export type Luxor = {
  session: Pick<Session, 'workspaceId' | 'exposePort' | 'unexposePort' | 'listExposedPorts'>
  client: { previewUrls: Pick<PreviewUrlClient, 'list' | 'delete'> }
}
export type Connect = <T>(sandbox: string, task: (luxor: Luxor) => Promise<T>) => Promise<T>

const real: Connect = (sandbox, task) =>
  withSession(sandbox, (session) =>
    task({ session, client: { previewUrls: new PreviewUrlClient(session.rpcClient) } })
  )
let connect = real
// For tests, which stand in for the provider. Pass nothing to go back to the real one.
export function connectThrough(other?: Connect) {
  connect = other ?? real
}

const failed = 'Could not give this workspace an address. Check that it is running, then try again.'
const stuck = 'Could not take the address of this workspace away. Try again.'
const slow = 'The workspace provider did not answer in time. Try again.'
const full =
  'Your account has no room for another address. Delete one you no longer need, then try again.'
const closed =
  'This workspace was created without inbound connections, so it cannot have an address of its own. Create it again, or use a relay.'
const taken =
  'This port of the workspace already has an address that Nodia did not create. Nodia left it as it is.'
const preparing = 'The address of this workspace is still being prepared. Try again in a minute.'
const unusable = 'The workspace provider gave an address that phone access cannot use.'

const pollMs = 500

type Wanted = { sandbox: string; slug: string; port: number }
function check(input: { instance: string; slug: string; port: number }): Wanted {
  const { slug, port } = input
  // A slug becomes part of a host name.
  if (
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new AccessFault('invalid', 'Unknown address')
  return { sandbox: sandboxOf(input.instance), slug, port }
}
function sandboxOf(instance: string) {
  const match = /^[A-Za-z0-9_-]{1,128}\.([A-Za-z0-9_-]{1,128})$/.exec(instance)
  if (!match) throw new AccessFault('invalid', 'Unknown workspace')
  return match[1]
}

function alive(until: number) {
  if (Date.now() >= until) throw new AccessFault('unavailable', slow)
}
// One deadline for everything asked of one machine. The provider's calls cannot be cancelled, so
// the work behind them also stops at its next step.
function reach<T>(sandbox: string, until: number, task: (luxor: Luxor) => Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AccessFault('unavailable', slow)),
      Math.max(0, until - Date.now())
    )
    connect(sandbox, task)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer))
  })
}
// A provider's own words may quote an address, so none of them leave this module.
const plain = (error: unknown, message: string) =>
  error instanceof AccessFault ? error : new AccessFault('unavailable', message)

function origin(value: string) {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    /* Refused below. */
  }
  // An address with a path or a credential in it would be a secret, and is not an origin.
  if (url?.protocol !== 'https:' || !relayUrl.safeParse(value).success)
    throw new AccessFault('unavailable', unusable)
  return url.origin + '/'
}
const same = (known: string, url: string) => {
  try {
    return new URL(known).origin + '/' === url
  } catch {
    return false
  }
}

async function expose({ session }: Luxor, wanted: Wanted, until: number) {
  const look = async () => {
    const found = (await session.listExposedPorts()).find((p) => p.port === wanted.port)
    if (found && found.slug !== wanted.slug) throw new AccessFault('conflict', taken)
    return found
  }
  let found = await look()
  for (let attempt = 0; !found && attempt < 2; attempt++) {
    alive(until)
    try {
      await session.exposePort(wanted.port, { slug: wanted.slug })
    } catch (error) {
      if (error instanceof PortLimitExceededError || error instanceof QuotaExceededError)
        throw new AccessFault('limit', full)
      if (error instanceof InboundDisabledError) throw new AccessFault('unavailable', closed)
      // Anything else may be a reply lost after the address was made, so the list decides.
    }
    found = await look()
  }
  if (!found) throw new AccessFault('unavailable', failed)
  while (found.wildcard && found.wildcardStatus !== 'READY') {
    if (found.wildcardStatus === 'FAILED' || found.wildcardStatus === 'DISABLED')
      throw new AccessFault('unavailable', failed)
    if (Date.now() + pollMs >= until) throw new AccessFault('unavailable', preparing)
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    found = await look()
    if (!found) throw new AccessFault('unavailable', failed)
  }
  return origin(found.previewUrl)
}

const ours = (ports: ExposedPort[], wanted: Wanted) =>
  ports.find((p) => p.port === wanted.port && p.slug === wanted.slug)

async function remove({ session, client }: Luxor, wanted: Wanted, until: number) {
  const found = ours(await session.listExposedPorts(), wanted)
  if (found) {
    alive(until)
    // "Not exposed" is the result wanted, and the provider has no error of its own for it.
    await session.unexposePort(wanted.port).catch(() => {})
    if (ours(await session.listExposedPorts(), wanted)) throw new AccessFault('unavailable', stuck)
  }
  // Offline is not gone: the address counts toward the account's limit until it is deleted.
  const named = async () =>
    (await client.previewUrls.list({ workspaceId: session.workspaceId || undefined })).find(
      (u) => u.slug === wanted.slug
    )
  let id = found?.previewUrlId
  if (!id) {
    const record = await named()
    // In use by another machine means it was moved there, and is no longer this one's to delete.
    if (!record || (record.sessionId && record.sessionId !== wanted.sandbox)) return
    id = record.id
  }
  alive(until)
  try {
    await client.previewUrls.delete(id)
  } catch {
    if ((await named())?.id === id) throw new AccessFault('unavailable', stuck)
  }
}

export function publish(input: { instance: string; slug: string; port: number }): Publisher {
  const wanted = check(input)
  return {
    async ensure(): Promise<Address> {
      const until = Date.now() + 90_000
      const url = await reach(wanted.sandbox, until, (luxor) => expose(luxor, wanted, until)).catch(
        (error) => {
          throw plain(error, failed)
        }
      )
      // Whether the provider forwards to a loopback listener is not documented, so listen on all.
      return { url, listen: { host: '0.0.0.0', port: wanted.port } }
    },
    async withdraw() {
      const until = Date.now() + 45_000
      await reach(wanted.sandbox, until, (luxor) => remove(luxor, wanted, until)).catch((error) => {
        throw plain(error, stuck)
      })
    }
  }
}

export async function rehome(input: {
  instance: string
  slug: string
  port: number
  previous?: { instance: string; url: string }
}) {
  const wanted = check(input)
  const { previous } = input
  const until = Date.now() + 120_000
  if (previous && previous.instance !== input.instance) {
    const old = sandboxOf(previous.instance)
    // Only taken offline there. Deleting it would also delete the host name it may keep.
    await reach(old, until, async ({ session }) => {
      const held = (await session.listExposedPorts()).find((p) => p.slug === wanted.slug)
      if (!held) return
      alive(until)
      await session.unexposePort(held.port).catch(() => {})
      if ((await session.listExposedPorts()).some((p) => p.slug === wanted.slug))
        throw new AccessFault('unavailable', stuck)
    }).catch((error) => {
      // A machine that no longer exists holds nothing to take.
      if (!(error instanceof SessionNotFoundError)) throw plain(error, stuck)
    })
  }
  return reach(wanted.sandbox, until, async (luxor) => {
    const url = await expose(luxor, wanted, until)
    if (!previous || same(previous.url, url)) return url
    // Phones were told the old address. One that moved is of no use to them, so nothing stays.
    await remove(luxor, wanted, until)
    return undefined
  }).catch((error) => {
    throw plain(error, failed)
  })
}
