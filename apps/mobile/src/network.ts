import { readCold } from '../../../src/access/cold/client'
import { connect, type Channel } from '../../../src/access/protocol/channel'
import type { Pipe } from '../../../src/access/protocol/pipe'
import { connectRelay, type RelayLink } from '../../../src/access/protocol/relay-client'
import type { PeerInfo } from '../../../src/access/protocol/relay-wire'
import {
  AccessFault,
  directly,
  relayed,
  type DirectoryView,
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
// An address turned this phone away before anybody there had proven a key. Whoever answers at an
// address can say that, so it is a hint and never a fact: nothing is forgotten, and trying goes on.
export class Refused extends AccessFault {
  constructor() {
    super(
      'unavailable',
      'This workspace refused this phone. It may have been removed on your computer.'
    )
  }
}
const hint = (error: unknown) => error instanceof AccessFault && error.code === 'revoked'
// What a peer said after proving a key that the signed directory names. Only this counts as a fact.
class Said extends Error {
  constructor(readonly fault: AccessFault) {
    super()
  }
}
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

// Tries each way in order and starts the next when one fails or stays quiet for a moment. One way
// failing never ends another: there is an error only when all have failed, or when the workspace
// itself has answered and refused. The first channel wins and any other is closed. `stop` ends all
// of it at once, also a way that has not begun.
function firstOf<T extends { close: () => void }>(
  ways: ((signal: AbortSignal) => Promise<T>)[],
  failure: AccessFault,
  stop?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const over = new AbortController()
    let next = 0
    let running = 0
    let settled = false
    let refused = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: { value: T } | { error: unknown }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(deadline)
      stop?.removeEventListener('abort', stopped)
      over.abort()
      if ('value' in outcome) resolve(outcome.value)
      else reject(outcome.error)
    }
    const giveUp = () => finish({ error: refused ? new Refused() : failure })
    const deadline = setTimeout(giveUp, limits.openMs)
    const stopped = () => finish({ error: silent() })
    stop?.addEventListener('abort', stopped, { once: true })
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
          if (error instanceof Said) return finish({ error: error.fault })
          refused ||= hint(error)
          start()
          if (!running) giveUp()
        }
      )
    }
    if (stop?.aborted) return stopped()
    start()
    if (!ways.length) giveUp()
  })
}

// `refused` means that an address answered and turned this phone away without proving who it is.
export type Reach = 'online' | 'refused' | 'silent'
// `accepted`: a workspace that the signed list names let this phone in. A copy that only lies
// somewhere answers what the list is, and says nothing about whether the phone is still welcome.
type Round = {
  answered: boolean
  accepted: boolean
  refused: boolean
  revoked: boolean
  trust?: AccessFault
}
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
  // What happened at each workspace's own address, the last time somebody looked.
  private own = new Map<string, Reach>()
  private looked = new Map<string, number>()
  // When each workspace last answered, and whether at an address of its own. Only for showing.
  private heard = new Map<string, { at: number; own: boolean }>()
  // Workspaces that have let this phone in, and in which round. That counts until the next look
  // and no longer: one that is reached only through a relay may have stopped since.
  private greeted = new Map<string, number>()
  private round = 0
  private waiting: { node: string; ways: string[] }[] = []
  private looking = 0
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
      const made = connectRelay({ url, identity: this.device.me, ticket })
      link = made
      this.links.set(id, made)
      // An old one can end after the next has taken its place.
      const over = () => void (this.links.get(id) === made && this.links.delete(id))
      made.then((l) => (l.onclose = over), over)
    }
    return link
  }
  // Connects to an address that serves one workspace. After a phone has been removed the owner
  // puts a new route first and keeps the older ones for a while. A workspace that has not stored
  // that list yet refuses the newest ticket, so the older ones of this phone are tried there too.
  // Only an address that answers is asked again, and a refusal remains whatever it was: a hint.
  private async dial(url: string, signal: AbortSignal): Promise<RelayLink> {
    const { routes } = this.directory().view
    let refusal: unknown = silent()
    for (let older = 0; older < routes.length; older++)
      for (const { relay, ticket } of directly(routes.slice(older), url))
        try {
          return await connectRelay({ url: relay, identity: this.device.me, ticket, signal })
        } catch (error) {
          if (signal.aborted || !(error instanceof AccessFault) || error.code === 'unavailable')
            throw error
          if (!hint(refusal)) refusal = error
        }
    throw refusal
  }
  private ways(row: Row): string[] {
    return this.directory().view.routes.length ? (row.direct ?? []) : []
  }
  // Ends at once whatever is being asked: the round and every row check, queued or under way. Rows
  // are asked again the next time somebody looks at them. Connections that are in use stay.
  rest() {
    this.stop.abort()
    this.stop = new AbortController()
    this.waiting = []
    this.round++
  }
  // After the background every socket is suspect. Starting over is quicker than finding out.
  reset() {
    this.rest()
    for (const link of this.links.values()) link.then((l) => l.close()).catch(() => {})
    this.links.clear()
    this.atRelay = undefined
    this.own.clear()
    this.greeted.clear()
    this.looked.clear()
  }

  answered(row: Row) {
    return row.node ? this.heard.get(row.node) : undefined
  }
  // Undefined while nobody has looked yet. That is different from having looked and found nothing.
  reach(row: Row): Reach | undefined {
    if (!row.node) return 'silent'
    const own = this.own.get(row.node)
    if (this.atRelay?.has(row.node) || own === 'online') return 'online'
    if (own === 'refused') return own
    // Nobody has looked since, and it let this phone in.
    if (!own && this.greeted.get(row.node) === this.round) return 'online'
    const asking = relayed(this.directory().view.routes).length > 0 && !this.atRelay
    return asking || (this.ways(row).length > 0 && !own) ? undefined : 'silent'
  }

  // The first of a workspace's own addresses where its runtime is registered. The caller closes it.
  private async find(
    node: string,
    ways: string[],
    signal: AbortSignal
  ): Promise<{ link: RelayLink; url: string } | 'refused' | 'silent'> {
    let refused = false
    const tries = ways.map(async (url) => {
      const link = await this.dial(url, signal)
      try {
        const hosts = await within(link.peers(), signal)
        if (!hosts.some((host) => host.peer === node)) throw silent()
        return { link, url }
      } catch (error) {
        link.close()
        throw error
      }
    })
    for (const attempt of tries) attempt.catch((error: unknown) => (refused ||= hint(error)))
    try {
      const found = await Promise.any(tries)
      for (const other of tries)
        other.then((lost) => lost !== found && lost.link.close()).catch(() => {})
      return found
    } catch {
      return refused ? 'refused' : 'silent'
    }
  }
  // The rows that are on screen now. Each is asked once a round, a few at a time, and let go again.
  // A row that was scrolled away keeps its turn, behind those somebody is looking at.
  look(rows: Row[]) {
    const onScreen = new Set<string>()
    for (const row of rows) {
      const ways = this.ways(row)
      if (!row.node || !ways.length) continue
      onScreen.add(row.node)
      if (this.looked.get(row.node) === this.round) continue
      this.looked.set(row.node, this.round)
      this.waiting.push({ node: row.node, ways })
    }
    this.waiting.sort((a, b) => Number(onScreen.has(b.node)) - Number(onScreen.has(a.node)))
    this.lookNext()
  }
  private lookNext() {
    while (this.looking < limits.looks && this.waiting.length) {
      const { node, ways } = this.waiting.shift()!
      if (this.atRelay?.has(node)) continue
      const { signal: stop } = this.stop
      this.looking++
      const signal = AbortSignal.any([stop, AbortSignal.timeout(limits.lookMs)])
      void this.find(node, ways, signal).then((found) => {
        this.looking--
        if (typeof found !== 'string') found.link.close()
        if (!stop.aborted) {
          this.own.set(node, typeof found === 'string' ? found : 'online')
          if (typeof found !== 'string') this.heard.set(node, { at: Date.now(), own: true })
          this.onchange?.()
        }
        this.lookNext()
      })
    }
  }

  // A refusal counts as a fact only from a peer that has proven a key which the signed directory
  // names. `unauthorized` is also what a failed handshake looks like, so it never proves anything.
  private fact(error: unknown, key: string) {
    return error instanceof AccessFault &&
      !['unauthorized', 'unavailable'].includes(error.code) &&
      this.named(key)
      ? new Said(error)
      : error
  }
  private named(key: string) {
    const { nodes, authority } = this.directory().verified.manifest
    return nodes.includes(key) || authority === key
  }
  private async ask(link: RelayLink, peer: string, signal: AbortSignal) {
    const pipe = await link.open(peer)
    if (signal.aborted) {
      pipe.close()
      throw silent()
    }
    try {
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
    } catch (error) {
      throw this.fact(error, peer)
    }
  }
  // Where to ask this time: the address the owner keeps pointed at a running workspace, then relays,
  // then workspaces at their own addresses, those that answered last time before the others.
  private sources(view: DirectoryView) {
    const { routes, home, rows } = view
    const answered = (node: string) => (this.own.get(node) === 'online' ? 1 : 0)
    const own = shuffled(rows)
      .flatMap((row) => (row.node && !row.direct?.includes(home ?? '') ? [row] : []))
      .map((row) => ({ kind: 'own' as const, node: row.node!, ways: this.ways(row) }))
      .filter((source) => source.ways.length)
      .sort((a, b) => answered(b.node) - answered(a.node))
    return [
      ...(home && routes.length ? [{ kind: 'home' as const, url: home }] : []),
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
    const result: Round = { answered: false, accepted: false, refused: false, revoked: false }
    // `vouched`: brought by a key that the signed list names, or kept where the owner said. Anybody
    // else can hold a copy of an old list, so from them only a newer one is an answer.
    const consider = async (value: unknown, vouched: boolean) => {
      try {
        const next = await openDirectory(value, this.paired.owner, this.device)
        if (stop.aborted) return
        // Compared with what is on screen now, which another answer may have replaced meanwhile.
        const newer = supersedes(this.directory().verified, next.verified)
        if (!newer && !vouched) return
        result.answered = true
        progress(newer ? next : undefined)
      } catch (error) {
        // A damaged copy is one bad source. Two truths, or a new network, are a trust problem.
        if (error instanceof AccessFault && ['conflict', 'rollback'].includes(error.code))
          result.trust = error
      }
    }
    // Resolves to whether this place turned the phone away without proving anything.
    const from = (link: RelayLink, peer: string) =>
      within(this.ask(link, peer, signal), signal).then(
        async (snapshot) => {
          const named = this.named(peer)
          if (snapshot) await consider(snapshot, named)
          // "Nothing newer" from a key that no list names says nothing about this list.
          else if (named) {
            result.answered = true
            progress()
          }
          // A list that it brought may be the first to name it.
          result.accepted ||= this.named(peer)
          return false
        },
        (error: unknown) => {
          if (error instanceof Said) result.revoked ||= error.fault.code === 'revoked'
          return hint(error)
        }
      )
    const chosen = this.sources(view)
    const listed = new Set<string>()
    let relays = chosen.filter((source) => source.kind === 'relay').length
    // One relay that answered is enough to show who is there. A failure waits for the others.
    const heard = (hosts?: PeerInfo[]) => {
      for (const { peer } of hosts ?? []) listed.add(peer)
      relays--
      if (stop.aborted || round !== this.round || (!hosts && relays)) return
      this.atRelay = new Set(listed)
      for (const peer of listed)
        if (this.own.get(peer) !== 'online') this.heard.set(peer, { at: Date.now(), own: false })
      this.onchange?.()
    }
    const seen = (node: string, reach: Reach) => {
      if (stop.aborted) return
      this.own.set(node, reach)
      if (reach === 'online') this.heard.set(node, { at: Date.now(), own: true })
      this.onchange?.()
    }
    await Promise.all(
      chosen.map(async (source) => {
        if (source.kind === 'relay') {
          const { relay, ticket } = source.way
          const link = await within(this.link(relay, ticket), signal).catch((error: unknown) => {
            result.refused ||= hint(error)
          })
          const hosts = link ? await within(link.peers(), signal).catch(() => undefined) : undefined
          heard(hosts)
          if (!link || !hosts) return
          const nodes = shuffled(hosts.filter((host) => host.role === 'node')).slice(0, 3)
          const refusals = await Promise.all(nodes.map(({ peer }) => from(link, peer)))
          result.refused ||= refusals.some(Boolean)
          return
        }
        let link: RelayLink | undefined
        const end = () => link?.close()
        signal.addEventListener('abort', end, { once: true })
        try {
          if (source.kind === 'home') {
            link = await this.dial(source.url, signal)
            const hosts = await within(link.peers(), signal)
            // Whoever is there may be newer than this list, so it is asked. What it says counts
            // only as far as the list names it.
            const peer = hosts.find((host) => host.role === 'node')?.peer
            // Awaited first: another place may record a refusal while this one is still answering.
            const turnedAway = peer !== undefined && (await from(link, peer))
            result.refused ||= turnedAway
            return
          }
          const { node } = source
          this.looked.set(node, round)
          // One address that works is enough. An address that lists the workspace and then turns
          // the phone away is set aside, and the others get their turn before that counts.
          let refused = false
          for (let ways = source.ways; ; ) {
            const found = await this.find(node, ways, signal)
            if (typeof found === 'string') {
              refused ||= found === 'refused'
              seen(node, refused ? 'refused' : found)
              result.refused ||= refused
              return
            }
            link = found.link
            if (signal.aborted) return
            seen(node, 'online')
            if (!(await from(link, node))) return
            end()
            refused = true
            ways = ways.filter((url) => url !== found.url)
          }
        } catch (error) {
          result.refused ||= hint(error)
        } finally {
          signal.removeEventListener('abort', end)
          end()
        }
      })
    )
    const { cold } = view
    if (cold && !result.answered && !stop.aborted)
      await readCold(cold, this.paired.network, this.device.me.key).then(
        (v) => v && consider(v, true),
        () => {}
      )
    return result
  }

  // Goes straight to the runtime of this exact workspace: at its own address first, then by a relay.
  // `stop` gives up at once, whatever was under way, and closes a channel that was already there.
  runtime(row: Row, stop?: AbortSignal): Promise<Channel<'runtime'>> {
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
    const greet = (pipe: Pipe) =>
      connect(pipe, this.device.me, hello).catch((error: unknown) => {
        throw this.fact(error, node)
      })
    const own = this.ways(row).map((url) => async (signal: AbortSignal) => {
      const link = await this.dial(url, signal)
      const end = () => link.close()
      signal.addEventListener('abort', end, { once: true })
      try {
        const channel = await greet(await link.open(node))
        // This socket exists for this one channel.
        void channel.closed.then(end)
        return { channel, own: true, close: () => channel.close() }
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
          const channel = await greet(pipe)
          return { channel, own: false, close: () => channel.close() }
        }
    )
    return firstOf(
      [...own, ...shared],
      new AccessFault(
        'unavailable',
        usesTailscale(row)
          ? 'This workspace cannot be reached. Check that Tailscale is on.'
          : 'This workspace cannot be reached right now'
      ),
      stop
    ).then(({ channel, own }) => {
      // Nothing says more surely that a workspace answers than its own greeting.
      this.greeted.set(node, this.round)
      this.heard.set(node, { at: Date.now(), own })
      this.onchange?.()
      stop?.addEventListener('abort', () => channel.close(), { once: true })
      if (stop?.aborted) channel.close()
      return channel
    })
  }
  // Only a relay carries the service that starts workspaces. It has no address of its own.
  canStart() {
    const { authority, routes } = this.directory().view
    return authority !== undefined && relayed(routes).length > 0
  }
  async authority(): Promise<Channel<'authority'>> {
    const { authority, routes } = this.directory().view
    for (const { relay, ticket } of authority ? relayed(routes) : []) {
      const pipe = await this.link(relay, ticket)
        .then((link) => link.open(authority!.key))
        .catch(() => undefined)
      if (!pipe) continue
      try {
        return await connect(pipe, this.device.me, {
          surface: 'authority',
          audience: authority!.key,
          network: this.paired.network
        })
      } catch (error) {
        // Only the service itself can refuse. A relay that does is one way that did not work.
        const said = this.fact(error, authority!.key)
        if (said instanceof Said) throw said.fault
      }
    }
    throw new AccessFault('unavailable', 'The service that starts workspaces cannot be reached')
  }
}
export type { Snapshot }
