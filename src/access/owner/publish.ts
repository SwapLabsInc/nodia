import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliver, install, remove } from '../enroll'
import { writeCold } from '../cold/client'
import { durable } from '../local/files'
import { connect, type Channel } from '../protocol/channel'
import { limits } from '../protocol/limits'
import { connectRelay, type RelayLink } from '../protocol/relay-client'
import {
  AccessFault,
  directly,
  relayed,
  snapshot as snapshotSchema,
  type Binding,
  type Endpoint,
  type Payloads,
  type Row,
  type Snapshot
} from '../protocol/schema'
import { checkSealKey, createSnapshot, forReader, verifySnapshot } from '../protocol/snapshot'
import type { AccessResult } from '../contract'
import { changeDelegations, delegations } from '../fence'
import { refreshLocal, wantedDelegations } from './authority'
import { ticketsFor } from './tickets'
import { discover, targetFor, type Candidate, type FleetReader, type Found } from './inventory'
import { endPairing, homeOf, lanes, reach, serving, within } from './reach'
import {
  change,
  included,
  abandoned,
  locked,
  ownerKeys,
  read,
  rotateRoute,
  root,
  type Node,
  type Served,
  type State
} from './state'

type Enrollment = AccessResult<'access.enroll'>['enrollment'][number]
type Replication = AccessResult<'access.sync'>['replication']
export const windowMs = limits.offlineWindowMs
// Renewed daily while the owner's computer is in use, long before the window could end.
const renewMs = 24 * 60 * 60_000
const directoryPath = join(root, 'directory.json')

// One runtime may take this long to answer at its own address, and this long to be told.
const dialMs = 6000
const visitMs = 20_000
// How long everybody else waits for a runtime that is given its first directory.
const newcomerMs = 5000

const nodeFor = (state: State, row: { workspace: string; incarnation: string }) =>
  state.nodes.find((n) => n.workspace === row.workspace && n.incarnation === row.incarnation)
// Runtimes the directory names. `state.nodes` also holds those that were left out and do not know yet.
export const active = (state: State): Node[] =>
  state.nodes.filter((n) => state.rows.some((r) => r.node === n.key))

export function replication(state: State): Replication {
  const { nodes } = state
  const done = active(state).filter((n) => n.acknowledged >= state.published)
  const elsewhere = (n: Node) => state.rows.find((r) => r.node === n.key)?.provider !== 'docker'
  return {
    revision: state.published,
    acknowledged: done.length,
    pending: nodes.length - done.length,
    independentCopy: done.some(elsewhere)
  }
}

export function enrollmentOf(state: State, found: Found): Enrollment[] {
  return [
    ...found.candidates.map((c): Enrollment => {
      const { workspace, label } = c
      if (!included(state, workspace))
        return { workspace, label, state: 'excluded', reason: 'Not selected for phone access.' }
      if (state.failures[workspace])
        return { workspace, label, state: 'failed', reason: state.failures[workspace] }
      const node = nodeFor(state, targetFor(state, c))
      if (node) return { workspace, label, state: 'enrolled' }
      return {
        workspace,
        label,
        state: 'deferred',
        reason: c.running ? 'Waiting to be set up.' : 'Joins the next time you start it.'
      }
    }),
    ...found.excluded.map((e): Enrollment => ({ ...e, state: 'excluded' }))
  ].slice(0, limits.rows)
}

// Applies a reading of the providers to the directory. A partial reading removes nothing.
export function reconcile(state: State, found: Found) {
  const now = Date.now()
  const rows: Row[] = []
  const delegated = new Set(delegations().map((d) => d.incarnation))
  for (const candidate of found.candidates) {
    const { workspace } = candidate
    const target = targetFor(state, candidate)
    const bound = state.bindings.find((b) => b.workspace === workspace)
    if (bound && bound.incarnation !== target.incarnation) {
      // Whoever still speaks for the old instance is retired with it.
      const { instance: _instance, ...old } = bound
      state.tombstones.push({ ...old, at: now, reason: 'replaced' })
      state.nodes = state.nodes.filter((n) => n.incarnation !== bound.incarnation)
    }
    state.bindings = [
      ...state.bindings.filter((b) => b.workspace !== workspace),
      { ...target, instance: candidate.instance }
    ]
    if (!included(state, workspace)) {
      if (state.rows.some((r) => r.workspace === workspace))
        state.tombstones.push({ ...target, at: now, reason: 'excluded' })
      continue
    }
    const node = nodeFor(state, target)
    const held = delegated.has(target.incarnation)
    const policy = held && state.authority?.policies.find((p) => p.workspace === workspace)
    const direct = serving(state, workspace)
    rows.push({
      ...target,
      label: candidate.label,
      provider: candidate.provider,
      origin: candidate.origin,
      node: node?.key,
      direct: direct && [direct.url],
      observed: candidate.observed,
      capabilities: {
        attach: node !== undefined,
        wake: policy ? policy.wake : false,
        idle: policy ? 'independent' : candidate.provider === 'luxor' ? 'provider-deadline' : 'none'
      },
      note: candidate.note,
      hourlyUsd: candidate.hourlyUsd
    })
  }
  const seen = new Set(found.candidates.map((c) => c.workspace))
  for (const row of state.rows) {
    if (seen.has(row.workspace)) continue
    const gone = found.excluded.some((e) => e.workspace === row.workspace)
    if (found.partial && !gone && row.provider === 'luxor') {
      rows.push(row)
      continue
    }
    const { workspace, incarnation, generation } = row
    state.tombstones.push({
      workspace,
      incarnation,
      generation,
      at: now,
      reason: gone || !included(state, workspace) ? 'excluded' : 'deleted'
    })
    // One that is only out of sight may still be running, and has to hear that it was left out.
    if (!gone) state.nodes = state.nodes.filter((n) => n.workspace !== workspace)
    state.bindings = state.bindings.filter((b) => b.workspace !== workspace)
    delete state.failures[workspace]
    delete state.direct[workspace]
  }
  state.rows = rows.slice(0, limits.rows)
  const named = new Set(active(state).map((n) => n.key))
  for (const node of state.nodes)
    if (named.has(node.key)) delete node.droppedAt
    else node.droppedAt ??= now
  state.tombstones = state.tombstones.slice(-limits.tombstones)
}

// Signs one new revision if anything a peer can see has changed, or if access is due for renewal.
export async function publish(force = false): Promise<Snapshot | undefined> {
  return locked('publish', async () => {
    const now = Date.now()
    const before = read()
    // Before the first phone only the workspace it will be paired through needs a directory, to
    // start with. Nothing else is signed for a network that nobody is in yet.
    if (!before.enabled && !before.pairings?.some((p) => p.workspace)) return
    const { nodes, rows, tombstones, authority, revoked, relay, cold } = before
    const people = before.devices.map(({ until: _until, ...d }) => d)
    const { owner, routing } = await ownerKeys()
    const visible = [
      people,
      nodes.map((n) => [n.key, n.incarnation]),
      // When something was last looked at is not a change worth a new revision.
      rows.map((r) => ({ ...r, observed: r.observed.value })),
      tombstones,
      authority && [authority.key, authority.policies, delegations()],
      revoked,
      relay,
      cold,
      routing.map((r) => r.route),
      homeOf(before)
    ]
    const digest = createHash('sha256').update(JSON.stringify(visible)).digest('hex')
    const current = latest()
    if (!force && current && digest === before.digest && now - before.publishedAt < renewMs)
      return current

    const expiresAt = now + windowMs
    const state = await change((s) => {
      s.revision++
      for (const d of s.devices) d.until = expiresAt
      return structuredClone(s)
    })
    const common = {
      network: state.network,
      epoch: state.epoch,
      revision: state.revision,
      issuedAt: now
    }
    const audience: { to: string; seal: string; payload: Payloads[keyof Payloads] }[] = []
    const route = (peer: string, role: 'device' | 'node' | 'authority') =>
      ticketsFor(peer, role, state.relay, routing, state, expiresAt)
    for (const d of state.devices)
      audience.push({
        to: d.key,
        seal: d.seal,
        payload: {
          kind: 'device',
          ...common,
          complete: true,
          scopes: d.scopes,
          until: d.until,
          rows: state.rows,
          tombstones: state.tombstones,
          routes: await route(d.key, 'device'),
          home: homeOf(state),
          authority: state.authority && { key: state.authority.key },
          cold: state.cold ? { url: state.cold, token: d.coldToken } : undefined
        }
      })
    const live = active(state)
    for (const n of live)
      audience.push({
        to: n.key,
        seal: n.seal,
        payload: {
          kind: 'node',
          ...common,
          target: { workspace: n.workspace, incarnation: n.incarnation, generation: n.generation },
          routes: await route(n.key, 'node'),
          siblings: live.flatMap((other) => {
            const direct = state.rows.find((r) => r.node === other.key)?.direct
            return other !== n && direct?.length ? [{ key: other.key, direct }] : []
          }),
          authority: state.authority?.key
        }
      })
    if (state.authority)
      audience.push({
        to: state.authority.key,
        seal: state.authority.seal,
        payload: {
          kind: 'authority',
          ...common,
          routes: await route(state.authority.key, 'authority'),
          bindings: bindingsFor(state, expiresAt)
        }
      })
    const snapshot = await createSnapshot(
      owner,
      {
        ...common,
        expiresAt,
        devices: state.devices.map((d) => ({ key: d.key, scopes: d.scopes, until: d.until })),
        nodes: live.map((n) => n.key),
        authority: state.authority?.key,
        revoked: state.revoked.map((r) => r.key)
      },
      audience
    )
    durable(directoryPath, JSON.stringify(snapshot))
    await change((s) => {
      s.published = state.revision
      s.publishedAt = now
      s.digest = digest
    })
    return snapshot
  })
}
function bindingsFor(state: State, until: number): Binding[] {
  const held = new Set(delegations().map((d) => d.instance))
  return (state.authority?.policies ?? []).flatMap((policy) => {
    const row = state.rows.find((r) => r.workspace === policy.workspace && r.node)
    const bound = state.bindings.find((b) => b.workspace === policy.workspace)
    const [provider, instance] = bound?.instance.split('\0') ?? []
    if (!row?.node || provider !== 'luxor' || !held.has(instance)) return []
    const { workspace, incarnation, generation } = row
    return [
      {
        workspace,
        incarnation,
        generation,
        node: row.node,
        provider: 'luxor' as const,
        instance,
        wake: policy.wake,
        maxLeaseMs: policy.maxLeaseMs,
        budgetMs: policy.budgetMs,
        until
      }
    ]
  })
}
export function latest(): Snapshot | undefined {
  return existsSync(directoryPath)
    ? snapshotSchema.parse(JSON.parse(readFileSync(directoryPath, 'utf8')))
    : undefined
}

const restored =
  'A workspace holds a newer directory than this computer. Its records were restored from an old backup. Run nodia access reset --confirm and pair again.'
// Only a version that the runtime itself returned after writing it counts as delivered.
async function acknowledge(node: string, revision: number) {
  if (revision > read().revision)
    // Anybody can say a number. Without the owner's signature on it, that is this workspace's problem.
    throw new AccessFault(
      'conflict',
      'This workspace claims a directory that was never written here.'
    )
  await change((s) => {
    if (s.authority?.key === node)
      s.authority.acknowledged = Math.max(s.authority.acknowledged, revision)
    // It has read a directory that no longer names it, and has stopped by the time it says so.
    if (revision >= s.published) s.retiring = s.retiring.filter((key) => key !== node)
    const found = s.nodes.find((n) => n.key === node)
    if (found) found.acknowledged = Math.max(found.acknowledged, revision)
    // One that was left out has now read so itself, and has stopped serving.
    const named = new Set(active(s).map((n) => n.key))
    s.nodes = s.nodes.filter((n) => named.has(n.key) || n.acknowledged < s.published)
  })
}

// A place where runtimes are told: a relay that many are registered with, or the address of one.
type Stop = { ways: Endpoint[]; only?: string }

// Tells those who are waiting, wherever they can be reached right now, and returns who was there.
// With a relay that is the relay. Without one it is every runtime's own address, side by side.
export async function tell(snapshot: Snapshot, waiting: Set<string>) {
  const online = new Set<string>()
  const state = read()
  if (!state.nodes.length && !waiting.size) return online
  const { owner, routing } = await ownerKeys()
  const routes = await ticketsFor(
    owner.key,
    'owner',
    state.relay,
    routing,
    state,
    Date.now() + 10 * 60_000
  )
  // Runtimes register on every route of a relay, so those are asked in turn. An address of its own
  // is one runtime, and a runtime that has not heard of the newest route still takes an older one.
  const lanes: Stop[][] = state.relay
    ? [relayed(routes).map((route) => ({ ways: [route] }))]
    : state.nodes.flatMap((n) =>
        waiting.has(n.key) && n.direct
          ? [[{ ways: routes.flatMap((r) => directly([r], n.direct!.url)), only: n.key }]]
          : []
      )
  async function reached({ ways, only }: Stop) {
    const giveUp = new AbortController()
    const dialling = only ? setTimeout(() => giveUp.abort(), dialMs) : undefined
    try {
      for (const { relay, ticket, denials } of ways)
        try {
          return await connectRelay({
            url: relay,
            identity: owner,
            ticket,
            denials,
            signal: only ? giveUp.signal : undefined
          })
        } catch (error) {
          const code = error instanceof AccessFault ? error.code : undefined
          if (!only || (code !== 'unauthorized' && code !== 'expired')) return
        }
    } finally {
      clearTimeout(dialling)
    }
  }
  async function visit(stop: Stop) {
    const link: RelayLink | undefined = await reached(stop)
    if (!link) return
    // One that stops answering half way gives up its turn too.
    const slow = stop.only ? setTimeout(() => link.close('slow'), visitMs) : undefined
    try {
      const all = stop.only ? [{ peer: stop.only, role: 'node' as const }] : await link.peers()
      if (!stop.only) for (const { peer } of all) online.add(peer)
      const peers = all.filter((p) => waiting.has(p.peer))
      // Side by side, so that one that hangs does not keep a revocation from the others.
      const hand = async ({ peer, role }: (typeof peers)[number]) => {
        const hello = { audience: peer, network: state.network }
        try {
          const pipe = await link.open(peer)
          const channel =
            role === 'authority'
              ? await connect(pipe, owner, { ...hello, surface: 'authority' as const })
              : await connect(pipe, owner, { ...hello, surface: 'runtime' as const })
          try {
            const { revision } =
              channel.hello?.surface === 'authority'
                ? await (channel as Channel<'authority'>).call('publish', { snapshot })
                : await (channel as Channel<'runtime'>).call('directory.publish', { snapshot })
            if (channel.hello?.surface === 'runtime' && revision > read().revision) {
              const newer = await (channel as Channel<'runtime'>).call('directory.fetch', {})
              const { manifest } = await verifySnapshot(newer.snapshot, owner.key)
              if (manifest.revision > read().revision) throw new AccessFault('rollback', restored)
            }
            await acknowledge(peer, revision)
            waiting.delete(peer)
            online.add(peer)
          } finally {
            channel.close()
          }
        } catch (error) {
          // Unreachable peers stay in the queue. A newer directory elsewhere must stop everything.
          if (error instanceof AccessFault && error.code === 'rollback') throw error
        }
      }
      const told = await Promise.allSettled(peers.map(hand))
      for (const result of told) if (result.status === 'rejected') throw result.reason
    } finally {
      clearTimeout(slow)
      link.close()
    }
  }
  const visited = await Promise.allSettled(
    lanes.map(async (lane) => {
      for (const stop of lane) await visit(stop)
    })
  )
  for (const result of visited) if (result.status === 'rejected') throw result.reason
  return online
}

// Every reader of the directory needs a key of its own.
export const isTaken = (state: State, key: string, owner: string) =>
  key === owner ||
  key === state.authority?.key ||
  state.nodes.some((n) => n.key === key) ||
  state.devices.some((d) => d.key === key) ||
  state.revoked.some((r) => r.key === key)

const problem = (error: unknown) =>
  (error instanceof AccessFault ? error.message : 'The workspace could not be reached.').slice(
    0,
    200
  )

const alike = (a?: Served, b?: Served) => {
  const plain = (d?: Served) => d && [d.listen.host, d.listen.port, d.url, d.also ?? [], d.origins]
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b))
}
// Installs the runtime of one workspace, or installs it again where it is to serve another address
// than the one it was last told. Open terminals are processes of their own and stay.
async function settle(candidate: Candidate, again: boolean) {
  const state = read()
  const { workspace } = candidate
  // Without a phone only the workspace that one is being paired through is set up.
  const wanted = state.enabled || state.pairings?.some((p) => p.workspace === workspace)
  if (!wanted || !included(state, workspace)) return
  const target = targetFor(state, candidate)
  const known = nodeFor(state, target)
  const direct = serving(state, workspace)
  if (known && !again && alike(known.direct, direct)) return
  try {
    const { owner } = await ownerKeys()
    const installed = await install(candidate.guest(), {
      network: state.network,
      owner: owner.key,
      target,
      direct
    })
    await checkSealKey(installed.seal)
    await change((s) => {
      const others = s.nodes.filter((n) => n.workspace !== workspace)
      if (isTaken({ ...s, nodes: others }, installed.node, owner.key))
        throw new AccessFault('conflict', 'This workspace answered with a key that is not its own.')
      s.nodes = [
        ...others,
        {
          ...target,
          key: installed.node,
          seal: installed.seal,
          software: installed.software,
          acknowledged: known?.key === installed.node ? known.acknowledged : 0,
          direct
        }
      ]
      delete s.failures[workspace]
    })
  } catch (error) {
    // The workspace itself is fine. Only phone access to it is missing, and says why.
    await change((s) => void (s.failures[workspace] = problem(error)))
  }
}
// Where no phone is paired and none is being paired, no runtime stays behind: an invitation that
// came to nothing, or a workspace that could not be reached when phone access was turned off.
// `orphans` are workspaces an invitation was setting up when it ended. Its process may have gone
// after the program was copied there and before that was written down here.
async function vacate(found: Found, orphans: string[]) {
  const state = read()
  if (state.enabled || state.pairings?.length) return
  const gone: string[] = []
  const running = (workspace: string) =>
    found.candidates.find((c) => c.workspace === workspace && c.running)
  await Promise.all([
    ...state.nodes.map(async (node) => {
      const candidate = found.candidates.find((c) => c.workspace === node.workspace)
      const { workspace, incarnation, generation, key } = node
      // One that is paused is asked when it runs again. One that no longer exists has nothing left.
      if (!candidate) return void (found.partial || gone.push(key))
      if (!candidate.running) return
      await remove(candidate.guest(), { workspace, incarnation, generation }).then(
        () => gone.push(key),
        () => {}
      )
    }),
    ...orphans.map(async (workspace) => {
      const candidate = running(workspace)
      if (candidate && !state.nodes.some((n) => n.workspace === workspace))
        await remove(candidate.guest(), targetFor(state, candidate)).catch(() => {})
    })
  ])
  if (gone.length)
    await change((s) => void (s.nodes = s.nodes.filter((n) => !gone.includes(n.key))))
}

export type SyncOptions = {
  fleet?: FleetReader
  workspaces?: string[]
  force?: boolean
  // What was found a moment ago, for a caller that has just looked.
  found?: Found
  // Workspaces that an invitation was setting up when it ended.
  orphans?: string[]
}
// One full pass: look, set up what is running, give it an address, publish, deliver, and note who
// confirmed it.
export async function sync(options: SyncOptions = {}) {
  return locked(
    'sync',
    async () => {
      const found = options.found ?? (await discover(read(), options.fleet))
      const orphans = [...(options.orphans ?? [])]
      await change((s) => {
        // The process of an invitation is gone. Nobody will be paired through what it set up.
        for (const { invitation, workspace } of abandoned(s)) {
          if (workspace) orphans.push(workspace)
          endPairing(s, invitation)
        }
        reconcile(s, found)
      })
      const asked = (c: Candidate) =>
        c.running && (!options.workspaces || options.workspaces.includes(c.workspace))
      const installed = (c: Candidate) => nodeFor(read(), targetFor(read(), c)) !== undefined
      const guests = new Map(found.candidates.map((c) => [c.workspace, c]))
      for (const candidate of found.candidates.filter(asked))
        await settle(candidate, options.workspaces !== undefined)
      await reach(found, installed)
      // A runtime listens where it was last told to. An address that is new, moved or gone is told
      // to it the same way, and one that cannot be told right now holds up nobody else.
      await lanes(
        new Map(
          found.candidates
            .filter((c) => c.running && installed(c))
            .map((c) => [c.workspace, [() => settle(c, false)]])
        )
      )
      await change((s) => reconcile(s, found))
      const snapshot = await publish(options.force)
      if (snapshot) await distribute(snapshot, guests)
      // Leases change hands only once somebody is paired, as they did before invitations published.
      if (snapshot && read().enabled) await delegate(found, guests)
      await vacate(found, orphans)
      const state = await change((s) => settleRevocations(s))
      return { enrollment: enrollmentOf(state, found), replication: replication(state) }
    },
    120_000
  )
}
// Hands leases over only to an authority that has just answered, takes them back only from one that has
// confirmed that it let go, and so never leaves two writers.
async function delegate(found: Found, guests: Map<string, Candidate>) {
  const state = read()
  const { authority, retiring, published } = state
  if (retiring.length || (authority && authority.acknowledged < published)) return
  const wanted = wantedDelegations(state)
  const current = delegations()
  const same = (all: typeof current) =>
    JSON.stringify(all.map((d) => [d.instance, d.incarnation, d.authority]).sort())
  if (same(wanted) === same(current)) return
  for (const { instance } of current)
    if (!wanted.some((d) => d.instance === instance)) refreshLocal(instance)
  await changeDelegations(() => wanted)
  await change((s) => reconcile(s, found))
  const snapshot = await publish()
  if (snapshot) await distribute(snapshot, guests)
}
async function distribute(snapshot: Snapshot, guests: Map<string, Candidate>) {
  const { published, authority, retiring, cold, devices, network } = read()
  const waiting = new Set(
    read()
      .nodes.filter((n) => n.acknowledged < published)
      .map((n) => n.key)
  )
  if (authority && authority.acknowledged < published) waiting.add(authority.key)
  for (const key of retiring) waiting.add(key)
  let online = new Set<string>()
  const hand = async (node: Node) => {
    const candidate = guests.get(node.workspace)
    // A restarted container or machine has lost its runtime process. Delivering starts it again.
    if (!candidate?.running || (online.has(node.key) && !waiting.has(node.key))) return
    const { workspace, incarnation, generation } = node
    try {
      const { revision } = await deliver(
        candidate.guest(),
        { workspace, incarnation, generation },
        snapshot
      )
      await acknowledge(node.key, revision)
    } catch (error) {
      if (error instanceof AccessFault && error.code === 'conflict')
        await change((s) => void (s.failures[workspace] = problem(error)))
    }
  }
  // A runtime without any directory turns everybody away, and nobody can tell it one over the
  // network. So it hears first, before a sibling tells a phone that it exists. It gets a moment
  // for that and no more: the others may be waiting for a revocation.
  const all = read().nodes
  const first = Promise.all(all.filter((n) => n.acknowledged === 0).map(hand))
  await within(newcomerMs, first)
  online = await tell(snapshot, waiting)
  await Promise.all([first, ...all.filter((n) => n.acknowledged > 0).map(hand)])
  const { coldWriteToken } = (await ownerKeys()).secrets
  if (cold && coldWriteToken)
    await Promise.allSettled(
      devices.map((d) =>
        writeCold({ url: cold, writeToken: coldWriteToken }, network, d.key, {
          readTokenHash: createHash('sha256').update(d.coldToken).digest('hex'),
          snapshot: forReader(snapshot, d.key),
          expiresAt: d.until
        })
      )
    )
}
export const revocationPending = (state: State, revision: number) =>
  state.nodes.some((n) => n.acknowledged < revision)
// A key stays on the list until no unexpired revision could still name it as a member.
function settleRevocations(state: State) {
  const now = Date.now()
  // What such a runtime last stored has run out by now, so it lets nobody in any more.
  state.nodes = state.nodes.filter((n) => !n.droppedAt || now - n.droppedAt < windowMs)
  state.revoked = state.revoked.filter(
    (r) => now - r.at < 2 * windowMs || revocationPending(state, r.revision)
  )
  return structuredClone(state)
}

export async function revoke(device: string) {
  const { cold, network, removed } = await change((s) => {
    const removed = s.devices.find((d) => d.key === device)
    if (removed) {
      s.devices = s.devices.filter((d) => d.key !== device)
      s.revoked.push({
        key: device,
        label: removed.label,
        platform: removed.platform,
        at: Date.now(),
        revision: s.revision + 1
      })
      s.denials++
    }
    return { cold: s.cold, network: s.network, removed }
  })
  if (!removed) return
  await rotateRoute(windowMs)
  const { coldWriteToken } = (await ownerKeys()).secrets
  if (cold && coldWriteToken)
    await writeCold({ url: cold, writeToken: coldWriteToken }, network, device, undefined).catch(
      () => {}
    )
}

// An invitation is over. Whatever was set up for it alone is undone, unless a phone is paired by now.
export async function conclude(invitation: string) {
  const workspace = await change((s) => {
    const over = s.pairings?.find((p) => p.invitation === invitation)
    endPairing(s, invitation)
    return over?.workspace
  })
  await sync({ orphans: workspace ? [workspace] : [] }).catch(() => {})
}
