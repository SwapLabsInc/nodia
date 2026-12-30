import { readCold } from '../../../src/access/cold/client'
import { connect, type Channel } from '../../../src/access/protocol/channel'
import { connectRelay, type RelayLink } from '../../../src/access/protocol/relay-client'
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

// Every connection the app makes. Losing one workspace never affects the way to another.
export class Network {
  // Hosts that registered with a relay and proved their key to it. Only connecting proves more.
  live = new Set<string>()
  onlive?: () => void
  private links = new Map<string, Promise<RelayLink>>()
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
  private async everyLink(): Promise<RelayLink[]> {
    const { routes } = this.directory().view
    const found = await Promise.allSettled(relayed(routes).map((r) => this.link(r.relay, r.ticket)))
    const refusal = found.find(
      (f) =>
        f.status === 'rejected' &&
        f.reason instanceof AccessFault &&
        f.reason.code !== 'unavailable'
    )
    const links = found.flatMap((f) => (f.status === 'fulfilled' ? [f.value] : []))
    if (!links.length && refusal) throw (refusal as PromiseRejectedResult).reason
    return links
  }
  // After the background every socket is suspect. Starting over is quicker than finding out.
  reset() {
    for (const link of this.links.values()) link.then((l) => l.close()).catch(() => {})
    this.links.clear()
  }

  // Asks a few runtimes, picked at random, and keeps the newest directory that verifies.
  async refresh(): Promise<{ found?: Directory; answered: boolean; trust?: AccessFault }> {
    const current = this.directory()
    let best = current
    let answered = false
    let trust: AccessFault | undefined
    const consider = async (value: unknown) => {
      try {
        const next = await openDirectory(value, this.paired.owner, this.device)
        if (supersedes(best.verified, next.verified)) best = next
        answered = true
      } catch (error) {
        // A damaged copy is one bad source. Two truths, or a new network, are a trust problem.
        if (error instanceof AccessFault && ['conflict', 'rollback'].includes(error.code))
          trust = error
      }
    }
    const links = await this.everyLink()
    const seen = new Set<string>()
    for (const link of links) {
      const peers = await link.peers().catch(() => [])
      for (const { peer } of peers) seen.add(peer)
      const nodes = peers
        .filter((p) => p.role === 'node')
        .sort(() => Math.random() - 0.5)
        .slice(0, 3)
      await Promise.all(
        nodes.map(async ({ peer }) => {
          const channel = await connect(await link.open(peer), this.device.me, {
            surface: 'runtime',
            audience: peer,
            network: this.paired.network
          }).catch((error: unknown) => {
            if (error instanceof AccessFault && error.code === 'revoked') throw error
          })
          if (!channel) return
          try {
            const { epoch, revision } = current.view
            const { snapshot } = await channel.call('directory.fetch', {
              have: { epoch, revision }
            })
            if (snapshot) await consider(snapshot)
            else answered = true
          } catch {
            /* The other two may do better. */
          } finally {
            channel.close()
          }
        })
      )
    }
    this.live = seen
    this.onlive?.()
    const { cold } = current.view
    if (cold && !answered)
      await readCold(cold, this.paired.network, this.device.me.key).then(
        (v) => v && consider(v),
        () => {}
      )
    if (best !== current) return { found: best, answered, trust }
    return { answered, trust }
  }

  // Goes straight to the runtime of this exact workspace, by its relay or its own address.
  async runtime(row: Row): Promise<Channel<'runtime'>> {
    if (!row.node)
      throw new AccessFault('unavailable', 'This workspace is not set up for phones yet')
    const hello = {
      surface: 'runtime' as const,
      audience: row.node,
      network: this.paired.network,
      target: { workspace: row.workspace, incarnation: row.incarnation, generation: row.generation }
    }
    const { routes } = this.directory().view
    const ways = [...(row.direct ?? []).flatMap((url) => directly(routes, url)), ...relayed(routes)]
    let failure: unknown = new AccessFault(
      'unavailable',
      'This workspace cannot be reached right now'
    )
    for (const { relay, ticket } of ways) {
      try {
        return await connect(
          await (await this.link(relay, ticket)).open(row.node),
          this.device.me,
          hello
        )
      } catch (error) {
        failure = error
        if (error instanceof AccessFault && error.code !== 'unavailable') throw error
      }
    }
    throw failure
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
