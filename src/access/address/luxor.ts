import {
  InboundDisabledError,
  LuxorSandbox,
  PortLimitExceededError,
  QuotaExceededError,
  SessionNotFoundError,
  SessionTerminatedError,
  type PreviewUrl,
  type PreviewUrlClient,
  type Session
} from '@tenkicloud/sandbox'
import { credentials } from '../../auth'
import { AccessFault, relayUrl } from '../protocol/schema'
import type { Address, Publisher } from '.'

// The part of the provider this module uses. Nothing in it can start, stop or end a machine.
export type Client = {
  get: (
    sandbox: string
  ) => Promise<Pick<Session, 'id' | 'state' | 'workspaceId' | 'exposePort' | 'release'>>
  getBaseImageDefaults: () => Promise<{ workspaceId?: string }>
  previewUrls: Pick<PreviewUrlClient, 'list' | 'bind' | 'unbind' | 'delete'>
  close: () => void
}
// Not `withSession`: an address outlives its machine, and that needs a client without a session.
const real = (): Client =>
  new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
let open = real
// For tests, which stand in for the provider. Pass nothing to go back to the real one.
export function luxorThrough(other?: () => Client) {
  open = other ?? real
}
// How long each operation may take, and how often an address that is not ready is read again.
export const limits = { ensureMs: 90_000, withdrawMs: 45_000, moveMs: 120_000, pollMs: 500 }

const failed = 'Could not give this workspace an address. Check that it is running, then try again.'
const stuck = 'Could not take the address of this workspace away. Try again.'
const slow = 'The workspace provider did not answer in time. Try again.'
const full =
  'Your account has no room for another address. Delete one you no longer need, then try again.'
const closed =
  'This workspace was created without inbound connections, so it cannot have an address of its own. Create it again, or use a relay.'
const away = 'This address is in use by another workspace. Take it away there first.'
const crowded =
  'This port of the workspace already has another address, and the provider would not add one. Remove that one, or choose another port.'
const preparing = 'The address of this workspace is still being prepared. Try again in a minute.'
const unusable = 'The workspace provider gave an address that phone access cannot use.'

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

type Luxor = {
  // Undefined once the machine is gone. Its addresses are still there, and still count.
  session?: Pick<Session, 'exposePort'>
  workspace?: string
  previews: Client['previewUrls']
}
function alive(until: number) {
  if (Date.now() >= until) throw new AccessFault('unavailable', slow)
}
// One deadline for everything asked about one machine.
async function reach<T>(
  sandbox: string,
  ms: number,
  message: string,
  task: (luxor: Luxor, until: number) => Promise<T>
) {
  const until = Date.now() + ms
  const client = open()
  let session: Awaited<ReturnType<Client['get']>> | undefined
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AccessFault('unavailable', slow)), ms)
  })
  const work = (async () => {
    try {
      session = await client.get(sandbox)
    } catch (error) {
      if (!(error instanceof SessionNotFoundError || error instanceof SessionTerminatedError))
        throw error
    }
    if (session && session.id !== sandbox) throw new AccessFault('unavailable', message)
    // Without a machine to ask, the account itself says which workspace the credential is for.
    const workspace =
      session?.workspaceId ||
      (await client.getBaseImageDefaults().catch(() => undefined))?.workspaceId
    // The provider may still know a machine that has ended. It will never serve again.
    const ended = session?.state === 'TERMINATED' || session?.state === 'TERMINATING'
    return task(
      {
        session: ended ? undefined : session,
        workspace: workspace || undefined,
        previews: client.previewUrls
      },
      until
    )
  })()
  try {
    return await Promise.race([work, late])
  } catch (error) {
    // A provider's own words may quote an address, so none of them leave this module.
    throw error instanceof AccessFault ? error : new AccessFault('unavailable', message)
  } finally {
    clearTimeout(timer)
    work.catch(() => {})
    session?.release()
    // The provider's calls have no timeout. This ends the connection under any that still waits,
    // which would otherwise keep the process alive. It closes the client, never a machine.
    client.close()
  }
}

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

// Binds the address with this slug to this machine and port, and returns it once it serves. A port
// carries any number of addresses, so those under other slugs matter only if the provider refuses.
// `take` allows taking the address from another machine.
async function place(luxor: Luxor, wanted: Wanted, until: number, take: boolean) {
  const { session, previews } = luxor
  const { sandbox, slug, port } = wanted
  if (!session) throw new AccessFault('unavailable', failed)
  const look = async () => {
    const all = await previews.list({ workspaceId: luxor.workspace })
    return {
      url: all.find((u) => u.slug === slug),
      shared: all.some((u) => u.slug !== slug && u.sessionId === sandbox && u.port === port)
    }
  }
  const here = (u?: PreviewUrl) => (u?.sessionId === sandbox && u.port === port ? u : undefined)
  let { url, shared } = await look()
  let placed = here(url)
  // The provider may move an address in one call. Only if it will not is the address taken offline
  // first, so that a machine which cannot have it leaves it serving where it was.
  let direct = true
  for (let tries = 0; !placed; tries++) {
    if (tries === 4)
      throw shared ? new AccessFault('conflict', crowded) : new AccessFault('unavailable', failed)
    alive(until)
    const bound = Boolean(url?.sessionId)
    if (bound && url?.sessionId !== sandbox && !take) throw new AccessFault('conflict', away)
    try {
      if (!url) await session.exposePort(port, { slug })
      else if (bound && !direct) await previews.unbind(url.id)
      else await previews.bind(url.id, sandbox, port)
    } catch (error) {
      if (error instanceof PortLimitExceededError || error instanceof QuotaExceededError)
        throw new AccessFault('limit', full)
      if (error instanceof InboundDisabledError) throw new AccessFault('unavailable', closed)
      // Anything else may be a reply lost after the work was done, so the list decides.
    }
    if (bound) direct = false
    ;({ url, shared } = await look())
    placed = here(url)
  }
  while (placed.wildcard && placed.wildcardStatus !== 'READY') {
    if (placed.wildcardStatus === 'FAILED' || placed.wildcardStatus === 'DISABLED')
      throw new AccessFault('unavailable', failed)
    if (Date.now() + limits.pollMs >= until) throw new AccessFault('unavailable', preparing)
    await new Promise((resolve) => setTimeout(resolve, limits.pollMs))
    placed = here((await look()).url)
    if (!placed) throw new AccessFault('unavailable', failed)
  }
  return origin(placed.previewUrl)
}

// Needs no machine: the owner also takes away the addresses of machines that were deleted.
async function remove({ workspace, previews }: Luxor, { sandbox, slug }: Wanted, until: number) {
  const find = async () =>
    (await previews.list({ workspaceId: workspace })).find((u) => u.slug === slug)
  // On another machine means it was moved there, and is no longer this one's to delete.
  const ours = (u?: PreviewUrl): u is PreviewUrl => !!u && (!u.sessionId || u.sessionId === sandbox)
  let url = await find()
  if (ours(url) && url.sessionId) {
    alive(until)
    // This one address only. Unexposing the port would take every address on it offline.
    await previews.unbind(url.id).catch(() => {})
    url = await find()
  }
  if (!ours(url)) return
  alive(until)
  // Offline is not gone: the address counts toward the account's limit until it is deleted.
  // "Already deleted" is the result wanted, and the provider has no error of its own for it.
  await previews.delete(url.id).catch(() => {})
  if ((await find())?.id === url.id) throw new AccessFault('unavailable', stuck)
}

export function publish(input: { instance: string; slug: string; port: number }): Publisher {
  const wanted = check(input)
  return {
    async ensure(): Promise<Address> {
      const url = await reach(wanted.sandbox, limits.ensureMs, failed, (luxor, until) =>
        place(luxor, wanted, until, false)
      )
      // Whether the provider forwards to a loopback listener is not documented, so listen on all.
      return { url, listen: { host: '0.0.0.0', port: wanted.port } }
    },
    withdraw: () =>
      reach(wanted.sandbox, limits.withdrawMs, stuck, (luxor, until) =>
        remove(luxor, wanted, until)
      )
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
  // The address is found by its slug wherever it is, so the previous machine is only checked.
  if (previous) sandboxOf(previous.instance)
  return reach(wanted.sandbox, limits.moveMs, failed, async (luxor, until) => {
    const url = await place(luxor, wanted, until, true)
    if (!previous || same(previous.url, url)) return url
    // Phones were told the old address. One that moved is of no use to them, so nothing stays.
    await remove(luxor, wanted, until)
    return undefined
  })
}
