import { readCold } from '../../../src/access/cold/client'
import { connect, type Channel } from '../../../src/access/protocol/channel'
import { connectRelay, type RelayLink } from '../../../src/access/protocol/relay-client'
import type { PeerInfo } from '../../../src/access/protocol/relay-wire'
import {
  AccessFault,
  directly,
  relayed,
  type DirectoryView,
  type Endpoint,
  type Row,
  type Snapshot
} from '../../../src/access/protocol/schema'
import {
  openEnvelope,
  supersedes,
  verifySnapshot,
  type Verified
} from '../../../src/access/protocol/snapshot'
import type { Device, Paired } from './storage'

export type Directory = { verified: Verified; view: DirectoryView; checkedAt: number }

export async function openDirectory(
  value: unknown,
  owner: string,
  device: Device,
  checkedAt = Date.now()
): Promise<Directory> {
  const verified = await verifySnapshot(value, owner, device.me.key)
  const view = await openEnvelope('device', verified, device.me.key, device.keys.seal)
  return { verified, view, checkedAt }
}

// A paused machine refuses at once and a sleeping one says nothing. Neither may hold up the rest.
const limits = {
  sources: 4,
  roundMs: 6000,
  looks: 4,
  lookMs: 5000,
  openMs: 12_000,
  nextWayMs: 1500
}

const silent = () => new AccessFault('unavailable', 'No answer in time')
// Stops waiting when the signal fires. The task has to notice the signal itself and tidy up.
function within<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(silent())
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}
const shuffled = <T>(items: T[]) =>
  items
    .map((item) => ({ item, order: Math.random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item)
function slots(free: number) {
  const waiting: (() => void)[] = []
  return async <T>(task: () => Promise<T>) => {
    if (free > 0) free--
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await task()
    } finally {
      // A waiting task inherits the slot, so nothing can slip in between.
      const next = waiting.shift()
      if (next) next()
      else free++
    }
  }
}
const definite = (error: unknown) => error instanceof AccessFault && error.code !== 'unavailable'

// Tries each way in order and starts the next when one fails or stays quiet for a moment. The first
// channel wins and any other is closed.
function firstOf<T extends { close: () => void }>(
  ways: ((signal: AbortSignal) => Promise<T>)[],
  failure: AccessFault
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const over = new AbortController()
    let next = 0
    let running = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: { value: T } | { error: unknown }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(deadline)
      over.abort()
      if ('value' in outcome) resolve(outcome.value)
      else reject(outcome.error)
    }
    const deadline = setTimeout(() => finish({ error: failure }), limits.openMs)
    const start = () => {
      clearTimeout(timer)
      if (settled || next === ways.length) return
      const way = ways[next++]
      running++
      if (next < ways.length) timer = setTimeout(start, limits.nextWayMs)
      way(over.signal).then(
        (value) => (settled ? value.close() : finish({ value })),
        (error: unknown) => {
          running--
          // A workspace that answered and refused will refuse by any other way too.
          if (definite(error)) return finish({ error })
          start()
          if (!running) finish({ error: failure })
        }
      )
    }
    start()
    if (!ways.length) finish({ error: failure })
  })
}

type Round = { answered: boolean; trust?: AccessFault; revoked: boolean }
export const usesTailscale = (row: Row) =>
  (row.direct ?? []).some((url) => new URL(url).hostname.endsWith('.ts.net'))

// Every connection the app makes. Losing one workspace never affects the way to another.
export class Network {
  onchange?: () => void
  // Only relays are kept connected, because every workspace shares them. A workspace's own address is
  // connected for one question or one open terminal and closed again.
  private links = new Map<string, Promise<RelayLink>>()
  // Hosts that registered with a relay and proved their key to it. Only connecting proves more.
  private atRelay?: Set<string>
  // Whether a runtime was registered at an address of its own, the last time somebody looked.
  private atHome = new Map<string, boolean>()
  private looked = new Map<string, number>()
  private round = 0
  private queue = slots(limits.looks)
  private stop = new AbortController()
  constructor(
    private device: Device,
    private paired: Paired,
    private directory: () => Directory
  ) {}

  private link(url: string, ticket = this.directory().view.routes[0]?.ticket): Promise<RelayLink> {
    const id = url + ' ' + ticket?.body
    let link = this.links.get(id)
    if (!link) {
      link = connectRelay({ url, identity: this.device.me, ticket })
      this.links.set(id, link)
      link.then(
        (l) => (l.onclose = () => this.links.delete(id)),
        () => this.links.delete(id)
      )
    }
    return link
  }
  private own(row: Row): Endpoint[] {
    return (row.direct ?? []).flatMap((url) => directly(this.directory().view.routes, url))
  }
  // After the background every socket is suspect. Starting over is quicker than finding out.
  reset() {
    this.stop.abort()
    this.stop = new AbortController()
    for (const link of this.links.values()) link.then((l) => l.close()).catch(() => {})
    this.links.clear()
    this.atRelay = undefined
    this.atHome.clear()
    this.looked.clear()
  }

  // Undefined while nobody has looked yet. That is different from having looked and found nothing.
  reachable(row: Row): boolean | undefined {
    if (!row.node) return false
    if (this.atRelay?.has(row.node) || this.atHome.get(row.node)) return true
    const asking = relayed(this.directory().view.routes).length > 0 && !this.atRelay
    return asking || (this.own(row).length > 0 && !this.atHome.has(row.node)) ? undefined : false
  }

  // The first of a workspace's own addresses where its runtime is registered. The caller closes it.
  private async find(node: string, ways: Endpoint[], signal: AbortSignal): Promise<RelayLink> {
    const tries = ways.map(async ({ relay, ticket }) => {
      const link = await connectRelay({ url: relay, identity: this.device.me, ticket, signal })
      try {
        const hosts = await within(link.peers(), signal)
        if (!hosts.some((host) => host.peer === node)) throw silent()
        return link
      } catch (error) {
        link.close()
        throw error
      }
    })
    try {
      const found = await Promise.any(tries)
      for (const other of tries)
        other.then((link) => link !== found && link.close()).catch(() => {})
      return found
    } catch {
      // Whatever sits at an address is not the workspace until its key has been proven.
      throw silent()
    }
  }
  // Rows that somebody is looking at. Each is asked once a round, a few at a time, and let go again.
  look(rows: Row[]) {
    for (const row of rows) {
      const { node } = row
      const ways = this.own(row)
      if (!node || !ways.length || this.looked.get(node) === this.round) continue
      this.looked.set(node, this.round)
      const { signal: stop } = this.stop
      void this.queue(async () => {
        if (stop.aborted || this.atRelay?.has(node)) return
        const signal = AbortSignal.any([stop, AbortSignal.timeout(limits.lookMs)])
        const seen = await this.find(node, ways, signal).then(
          (link) => (link.close(), true),
          () => false
        )
        if (stop.aborted) return
        this.atHome.set(node, seen)
        this.onchange?.()
      })
    }
  }

  private async ask(link: RelayLink, peer: string, signal: AbortSignal) {
    const pipe = await link.open(peer)
    if (signal.aborted) {
      pipe.close()
      throw silent()
    }
    const channel = await connect(pipe, this.device.me, {
      surface: 'runtime',
      audience: peer,
      network: this.paired.network
    })
    const end = () => channel.close()
    signal.addEventListener('abort', end, { once: true })
    if (signal.aborted) end()
    try {
      const { epoch, revision } = this.directory().view
      return (await channel.call('directory.fetch', { have: { epoch, revision } })).snapshot
    } finally {
      signal.removeEventListener('abort', end)
      channel.close()
    }
  }
  // Where to ask this time: the address the owner keeps pointed at a running workspace, then relays,
  // then workspaces at their own addresses, those that answered last time before the others.
  private sources(view: DirectoryView) {
    const { routes, home, rows } = view
    const answered = (node: string) => (this.atHome.get(node) ? 1 : 0)
    const own = shuffled(rows)
      .flatMap((row) => (row.node && !row.direct?.includes(home ?? '') ? [row] : []))
      .map((row) => ({ kind: 'own' as const, node: row.node!, ways: this.own(row) }))
      .filter((source) => source.ways.length)
      .sort((a, b) => answered(b.node) - answered(a.node))
    const first = home ? directly(routes, home) : []
    return [
      ...first.map((way) => ({ kind: 'home' as const, way })),
      ...shuffled(relayed(routes)).map((way) => ({ kind: 'relay' as const, way })),
      ...own
    ].slice(0, limits.sources)
  }

  // Asks a few places side by side under one deadline and reports every answer as it arrives, so one
  // place that says nothing never delays another that answers.
  async refresh(progress: (found?: Directory) => void): Promise<Round> {
    const round = ++this.round
    const { signal: stop } = this.stop
    const signal = AbortSignal.any([stop, AbortSignal.timeout(limits.roundMs)])
    const { view } = this.directory()
    const result: Round = { answered: false, revoked: false }
    const refused = (error: unknown) => {
      if (error instanceof AccessFault && error.code === 'revoked') result.revoked = true
    }
    const consider = async (value: unknown) => {
      try {
        const next = await openDirectory(value, this.paired.owner, this.device)
        if (stop.aborted) return
        // Compared with what is on screen now, which another answer may have replaced meanwhile.
        const newer = supersedes(this.directory().verified, next.verified)
        result.answered = true
        progress(newer ? next : undefined)
      } catch (error) {
        // A damaged copy is one bad source. Two truths, or a new network, are a trust problem.
        if (error instanceof AccessFault && ['conflict', 'rollback'].includes(error.code))
          result.trust = error
      }
    }
    const from = (link: RelayLink, peer: string) =>
      within(this.ask(link, peer, signal), signal).then((snapshot) => {
        if (snapshot) return consider(snapshot)
        result.answered = true
        progress()
      }, refused)
    const chosen = this.sources(view)
    const listed = new Set<string>()
    let relays = chosen.filter((source) => source.kind === 'relay').length
    // One relay that answered is enough to show who is there. A failure waits for the others.
    const heard = (hosts?: PeerInfo[]) => {
      for (const { peer } of hosts ?? []) listed.add(peer)
      relays--
      if (stop.aborted || round !== this.round || (!hosts && relays)) return
      this.atRelay = new Set(listed)
      this.onchange?.()
    }
    await Promise.all(
      chosen.map(async (source) => {
        if (source.kind === 'relay') {
          const { relay, ticket } = source.way
          const link = await within(this.link(relay, ticket), signal).catch(refused)
          const hosts = link ? await within(link.peers(), signal).catch(() => undefined) : undefined
          heard(hosts)
          if (!link || !hosts) return
          const nodes = shuffled(hosts.filter((host) => host.role === 'node')).slice(0, 3)
          await Promise.all(nodes.map(({ peer }) => from(link, peer)))
          return
        }
        let link: RelayLink | undefined
        const end = () => link?.close()
        try {
          let peer: string | undefined
          if (source.kind === 'own') {
            this.looked.set(source.node, round)
            link = await this.find(source.node, source.ways, signal).catch(() => undefined)
            if (stop.aborted) return
            this.atHome.set(source.node, link !== undefined)
            this.onchange?.()
            peer = source.node
          } else {
            const { relay, ticket } = source.way
            link = await connectRelay({ url: relay, identity: this.device.me, ticket, signal })
            const hosts = await within(link.peers(), signal)
            peer = hosts.find((host) => host.role === 'node')?.peer
          }
          signal.addEventListener('abort', end, { once: true })
          if (signal.aborted) end()
          if (link && peer) await from(link, peer)
        } catch {
          /* Another place may do better. */
        } finally {
          signal.removeEventListener('abort', end)
          end()
        }
      })
    )
    const { cold } = view
    if (cold && !result.answered && !stop.aborted)
      await readCold(cold, this.paired.network, this.device.me.key).then(
        (v) => v && consider(v),
        () => {}
      )
    return result
  }

  // Goes straight to the runtime of this exact workspace: at its own address first, then by a relay.
  runtime(row: Row): Promise<Channel<'runtime'>> {
    const { node } = row
    if (!node)
      return Promise.reject(
        new AccessFault('unavailable', 'This workspace is not set up for phones yet')
      )
    const hello = {
      surface: 'runtime' as const,
      audience: node,
      network: this.paired.network,
      target: { workspace: row.workspace, incarnation: row.incarnation, generation: row.generation }
    }
    const me = this.device.me
    const own = this.own(row).map(({ relay, ticket }) => async (signal: AbortSignal) => {
      // Its server is whatever answers at that address. Only the workspace's own key can refuse.
      const link = await connectRelay({ url: relay, identity: me, ticket, signal }).catch(() => {
        throw silent()
      })
      const end = () => link.close()
      signal.addEventListener('abort', end, { once: true })
      try {
        const pipe = await link.open(node).catch(() => {
          throw silent()
        })
        // A handshake that fails proves nothing about the workspace. A refusal after it does.
        const channel = await connect(pipe, me, hello).catch((error: unknown) => {
          throw error instanceof AccessFault && error.code === 'unauthorized' ? silent() : error
        })
        // This socket exists for this one channel.
        void channel.closed.then(end)
        return channel
      } catch (error) {
        end()
        throw error
      } finally {
        signal.removeEventListener('abort', end)
      }
    })
    const shared = relayed(this.directory().view.routes).map(
      ({ relay, ticket }) =>
        async (signal: AbortSignal) => {
          const link = await within(this.link(relay, ticket), signal)
          const pipe = await link.open(node)
          if (signal.aborted) {
            pipe.close()
            throw silent()
          }
          return connect(pipe, me, hello)
        }
    )
    return firstOf(
      [...own, ...shared],
      new AccessFault(
        'unavailable',
        usesTailscale(row)
          ? 'This workspace cannot be reached. Check that Tailscale is on.'
          : 'This workspace cannot be reached right now'
      )
    )
  }
  // Only a relay carries the service that starts workspaces. It has no address of its own.
  canStart() {
    const { authority, routes } = this.directory().view
    return authority !== undefined && relayed(routes).length > 0
  }
  async authority(): Promise<Channel<'authority'>> {
    const { authority, routes } = this.directory().view
    for (const { relay, ticket } of authority ? relayed(routes) : [])
      try {
        const link = await this.link(relay, ticket)
        return await connect(await link.open(authority!.key), this.device.me, {
          surface: 'authority',
          audience: authority!.key,
          network: this.paired.network
        })
      } catch (error) {
        if (error instanceof AccessFault && error.code !== 'unavailable') throw error
      }
    throw new AccessFault('unavailable', 'The service that starts workspaces cannot be reached')
  }
}
export type { Snapshot }
