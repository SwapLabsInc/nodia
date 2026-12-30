import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { z } from 'zod'
import { durable } from '../local/files'
import { Links } from '../local/links'
import { accept, connect, type Channel } from '../protocol/channel'
import {
  exportKeys,
  generateKeys,
  identity,
  importKeys,
  publicSealKey,
  type Keys
} from '../protocol/keys'
import type { Pipe } from '../protocol/pipe'
import {
  AccessFault,
  key,
  networkId,
  relayed,
  snapshot,
  type Caller,
  type Payloads,
  type Snapshot
} from '../protocol/schema'
import {
  memberOf,
  openEnvelope,
  supersedes,
  verifySnapshot,
  versionOf,
  type Verified
} from '../protocol/snapshot'
import { Authority, type Policy } from './core'
import type { Provider } from './provider'
import { fileStore } from './store'

const saved = z.strictObject({
  version: z.literal(1),
  owner: key,
  network: networkId,
  keys: z.strictObject({ sign: z.string(), seal: z.string() })
})

export async function initialise(directory: string, owner: string, network: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'identity.json')
  // A second init with the same owner prints the same keys, so setup can be repeated.
  const existing = existsSync(path)
    ? saved.parse(JSON.parse(readFileSync(path, 'utf8')))
    : undefined
  if (existing && (existing.owner !== owner || existing.network !== network))
    throw new Error('This directory already belongs to another owner.')
  const stored = existing?.keys ?? (await exportKeys(await generateKeys(true)))
  if (!existing)
    durable(path, JSON.stringify(saved.parse({ version: 1, owner, network, keys: stored })))
  const keys = await importKeys(stored)
  return { key: (await identity(keys.sign)).key, seal: await publicSealKey(keys.seal) }
}

export type ServeOptions = {
  directory: string
  provider: Provider
  policy?: Partial<Policy>
  tickMs?: number
  // For a scheduler that calls in, where the host may stop this process between requests.
  http?: { host: string; port: number; tokenHash: string }
}
export async function serve({ directory, provider, policy, tickMs = 30_000, http }: ServeOptions) {
  const own = saved.parse(JSON.parse(readFileSync(join(directory, 'identity.json'), 'utf8')))
  const keys: Keys = await importKeys(own.keys)
  const me = await identity(keys.sign)
  const store = fileStore(directory)
  const authority = new Authority({
    provider,
    store,
    policy,
    // The error itself may quote a machine or an account, so only its kind is written down.
    trouble: (error) =>
      console.error('nodia-authority: a check failed and will be repeated:', (error as Error)?.name)
  })
  const path = join(directory, 'directory.json')
  const channels = new Set<{ channel: Channel<'authority'>; check: () => void }>()
  let current: Verified | undefined
  let mine: Payloads['authority'] | undefined

  async function use(next: Verified) {
    const listed = next.manifest.authority === me.key
    mine = listed ? await openEnvelope('authority', next, me.key, keys.seal) : undefined
    current = next
    // Losing the role ends every permission at once. The owner is told only after whatever was already
    // under way has finished, because from then on its own computer may change these machines.
    await authority.use(mine?.bindings ?? [])
    if (mine) links.set(relayed(mine.routes))
    // Leave time for that answer before hanging up for good.
    else setTimeout(() => mine || links.set([]), 2000).unref()
    for (const { check } of channels) check()
  }
  let queue: Promise<unknown> = Promise.resolve()
  function accepted(value: Snapshot): Promise<boolean> {
    const run = queue.then(async () => {
      const next = await verifySnapshot(value, own.owner)
      if (!supersedes(current, next)) return false
      durable(path, JSON.stringify(next.snapshot))
      await use(next)
      return true
    })
    queue = run.catch(() => {})
    return run
  }
  const version = () => {
    if (!current) throw new AccessFault('unavailable', 'No directory yet')
    return versionOf(current.manifest)
  }

  function incoming(pipe: Pipe) {
    void accept<'authority'>(pipe, me, (remote, hello) => {
      if (hello.surface !== 'authority') throw new AccessFault('invalid')
      if (hello.network !== undefined && hello.network !== own.network)
        throw new AccessFault('unauthorized')
      const callers = (): Caller[] => {
        if (remote === own.owner) return ['owner']
        if (!current) throw new AccessFault('unavailable', 'No directory yet')
        // Membership is checked against the newest signed directory at the moment of each request.
        const member = memberOf(current.manifest, remote, authority.now())
        return member.role === 'device' ? member.scopes : [member.role]
      }
      callers()
      return {
        welcome: { version: current && version(), software: 'nodia-authority/1' },
        callers,
        handlers: {
          status: (target) => authority.status(target),
          wake: (request) =>
            authority.wake(remote, request, () => {
              try {
                return callers().includes('wake')
              } catch {
                return false
              }
            }),
          operation: ({ operation }) => authority.operation(operation),
          activity: (report) =>
            authority.activity(remote === own.owner ? {} : { node: remote }, report),
          reclaim: ({ epoch: _epoch, fresh, ...target }) => authority.reclaim(target, fresh),
          publish: async ({ snapshot }) => {
            await accepted(snapshot)
            return version()
          }
        }
      }
    }).then(
      (channel) => {
        const entry = {
          channel,
          check: () => {
            if (channel.remote === own.owner) return
            try {
              memberOf(current!.manifest, channel.remote, authority.now())
            } catch {
              channel.close('revoked')
            }
          }
        }
        channels.add(entry)
        void channel.closed.then(() => channels.delete(entry))
      },
      () => {}
    )
  }
  // Learns of revocations and new bindings from any runtime while the owner is away.
  async function catchUp() {
    for (const link of links.live()) {
      const nodes = (await link.peers().catch(() => [])).filter((p) => p.role === 'node')
      for (const { peer } of nodes.sort(() => Math.random() - 0.5).slice(0, 3)) {
        try {
          const channel = await connect(await link.open(peer), me, {
            surface: 'runtime',
            audience: peer,
            network: own.network
          })
          try {
            const { snapshot: found } = await channel.call('directory.fetch', {
              have: current && version()
            })
            if (found) await accepted(found)
          } finally {
            channel.close()
          }
        } catch {
          /* Another runtime, or the next round. */
        }
      }
    }
  }
  const links = new Links(me, incoming, () => void catchUp())
  if (existsSync(path))
    await use(
      await verifySnapshot(snapshot.parse(JSON.parse(readFileSync(path, 'utf8'))), own.owner)
    )

  // A new handshake that names the exact target. Only the runtime holding that key can finish it.
  async function challenge() {
    for (const { target, node } of authority.unverified())
      for (const link of links.live()) {
        try {
          const hello = {
            surface: 'runtime' as const,
            audience: node,
            network: own.network,
            target
          }
          const channel = await connect(await link.open(node), me, hello)
          channel.close()
          authority.verified(target)
          break
        } catch {
          /* Not up yet, or not the machine that was asked for. */
        }
      }
  }
  let ticking: Promise<void> | undefined
  const tick = () =>
    (ticking ??= authority
      .tick()
      .then(challenge)
      .finally(() => (ticking = undefined)))
  const timers = [
    setInterval(() => void tick(), tickMs),
    setInterval(() => void catchUp(), 5 * 60_000)
  ]
  // The first thing after a crash is to find out what happened to anything left open.
  await tick()

  const server =
    http &&
    createServer((request, response) => {
      const token = request.headers.authorization?.replace(/^Bearer /, '') ?? ''
      const given = createHash('sha256').update(token).digest()
      const end = (status: number) => response.writeHead(status).end()
      if (request.url !== '/tick' || request.method !== 'POST') return end(404)
      if (!timingSafeEqual(given, Buffer.from(http.tokenHash, 'hex'))) return end(401)
      catchUp()
        .then(tick)
        .then(
          () => end(204),
          () => end(503)
        )
    })
  if (server && http)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(http.port, http.host, resolve)
    })
  return {
    key: me.key,
    authority,
    accepted,
    close() {
      for (const timer of timers) clearInterval(timer)
      for (const { channel } of channels) channel.close('stopping')
      links.close()
      server?.close()
    }
  }
}
