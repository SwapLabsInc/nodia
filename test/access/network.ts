import {
  identity,
  generateKeys,
  networkId,
  publicSealKey,
  routeId,
  type Identity,
  type Keys
} from '../../src/access/protocol/keys'
import type {
  Bodies,
  Member,
  Payloads,
  Route,
  Row,
  Signed,
  Snapshot,
  Target
} from '../../src/access/protocol/schema'
import { sign } from '../../src/access/protocol/signed'
import { createSnapshot } from '../../src/access/protocol/snapshot'

export type Actor = { me: Identity; keys: Keys; seal: string }
export async function actor(): Promise<Actor> {
  const keys = await generateKeys(true)
  return { keys, me: await identity(keys.sign), seal: await publicSealKey(keys.seal) }
}
export const day = 24 * 60 * 60_000
export const targetOf = (n: number, generation = 1): Target => ({
  workspace: 'ws-' + n.toString(16).padStart(24, '0'),
  incarnation: 'inc-' + (n * 1000 + generation).toString(16).padStart(24, '0'),
  generation
})

// An in-memory owner for tests that only need correct signatures and envelopes.
export async function network(relays: string[]) {
  const owner = await actor()
  const routing = await actor()
  const id = await networkId(owner.me.key)
  const route = await routeId(routing.me.key)
  const ticket = (
    peer: string,
    role: Bodies['route-ticket']['role'],
    expiresAt = Date.now() + day
  ): Promise<Signed> =>
    sign('route-ticket', { route, peer, role, issuedAt: Date.now(), expiresAt }, routing.me)
  const denials = (revision: number, peers: string[]) =>
    sign('route-denials', { route, revision, peers }, routing.me)
  const routes = async (peer: string, role: Bodies['route-ticket']['role']): Promise<Route[]> => {
    const value = await ticket(peer, role)
    return relays.map((relay) => ({ relay, ticket: value }))
  }
  async function snapshot(
    revision: number,
    input: {
      devices?: (Actor & { scopes?: Member['scopes']; until?: number })[]
      nodes?: (Actor & { target: Target; label?: string })[]
      rows?: Row[]
      revoked?: string[]
      epoch?: number
      expiresAt?: number
      authority?: { key: string; seal: string; bindings: Payloads['authority']['bindings'] }
    }
  ): Promise<Snapshot> {
    const { devices = [], nodes = [], revoked = [], epoch = 1, authority } = input
    const issuedAt = Date.now()
    const expiresAt = input.expiresAt ?? issuedAt + day
    const common = { network: id, epoch, revision, issuedAt }
    const rows =
      input.rows ??
      nodes.map(
        (n): Row => ({
          ...n.target,
          label: n.label ?? 'demo',
          provider: 'docker',
          origin: 'cli',
          node: n.me.key,
          observed: { value: 'running', source: 'registry', at: issuedAt },
          capabilities: { attach: true, wake: false, idle: 'none' }
        })
      )
    const audience: { to: string; seal: string; payload: Payloads[keyof Payloads] }[] = []
    for (const d of devices)
      audience.push({
        to: d.me.key,
        seal: d.seal,
        payload: {
          kind: 'device',
          ...common,
          complete: true,
          scopes: d.scopes ?? ['inventory', 'attach'],
          until: d.until ?? expiresAt,
          rows,
          tombstones: [],
          routes: await routes(d.me.key, 'device'),
          authority: authority && { key: authority.key }
        }
      })
    for (const n of nodes)
      audience.push({
        to: n.me.key,
        seal: n.seal,
        payload: {
          kind: 'node',
          ...common,
          target: n.target,
          authority: authority?.key,
          routes: await routes(n.me.key, 'node'),
          siblings: []
        }
      })
    if (authority)
      audience.push({
        to: authority.key,
        seal: authority.seal,
        payload: {
          kind: 'authority',
          ...common,
          routes: await routes(authority.key, 'authority'),
          bindings: authority.bindings
        }
      })
    return createSnapshot(
      owner.me,
      {
        ...common,
        expiresAt,
        devices: devices.map((d) => ({
          key: d.me.key,
          scopes: d.scopes ?? ['inventory', 'attach'],
          until: d.until ?? expiresAt
        })),
        nodes: nodes.map((n) => n.me.key),
        authority: authority?.key,
        revoked
      },
      audience
    )
  }
  return { id, route, owner, routing, ticket, denials, routes, snapshot }
}
