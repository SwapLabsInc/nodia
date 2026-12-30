import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Fault } from '../../errors'
import { deliver, install, remove, status, type Guest } from '../enroll'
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
  target as targetSchema,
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
import { finish } from './approval'
import {
  discover,
  machine,
  targetFor,
  type Candidate,
  type FleetReader,
  type Found
} from './inventory'
import {
  alone,
  attempt,
  expose,
  disown,
  holds,
  idle,
  homeOf,
  keeps,
  laneOf,
  lanes,
  Missing,
  rehome,
  retire,
  roundMs,
  serving,
  skipped,
  slow,
  withdrawAll,
  withdrawals,
  within,
  words,
  type Task
} from './reach'
import {
  abandoned,
  change,
  erase,
  included,
  locked,
  ownerKeys,
  read,
  rotateRoute,
  root,
  type Node,
  type Served,
  type State
} from './state'

type Pairing = NonNullable<State['pairings']>[number]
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

// A workspace is spoken to through its own shell by one thing at a time. A delivery starts its
// runtime and an installation starts it again, and the two would trip over each other.
const turns = new Map<string, Promise<unknown>>()
function inTurn<T>(workspace: string, task: () => Promise<T>): Promise<T> {
  const mine = (turns.get(workspace) ?? Promise.resolve()).then(task, task)
  turns.set(
    workspace,
    mine.catch(() => {})
  )
  return mine
}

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

// Applies a reading of the providers to the directory. A partial reading removes nothing, and
// neither does one that was taken while a pass may have been at work (`removes` false): only a look
// under the lock of a pass knows that nothing newer was written down meanwhile.
export function reconcile(state: State, found: Found, removes = true) {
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
    // Nor is anything taken for deleted that came to be known after the look began.
    const newer = found.at < row.observed.at
    if (!removes || newer || (found.partial && !gone && row.provider === 'luxor')) {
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
    if (!before.enabled) return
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
// than the one it was last told. Open terminals are processes of their own and stay. Says when
// the workspace could not be asked at all, which is not a refusal of its own.
async function settle(candidate: Candidate, again: boolean): Promise<'unreached' | undefined> {
  const state = read()
  const { workspace } = candidate
  if (!state.enabled || !included(state, workspace)) return
  const target = targetFor(state, candidate)
  const known = nodeFor(state, target)
  const direct = serving(state, workspace)
  if (known && !again && alike(known.direct, direct)) return
  try {
    const { owner } = await ownerKeys()
    const installed = await inTurn(workspace, () =>
      install(candidate.guest(), { network: state.network, owner: owner.key, target, direct })
    )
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
    if (!(error instanceof AccessFault)) return 'unreached'
  }
}

// Starts a runtime that has no directory. Until it is given one it knows no route and no member,
// so it lets in nobody but whoever comes with the owner's pass or with an invitation.
async function wake(guest: Guest, workspace: string) {
  const id = targetSchema.shape.workspace.parse(workspace)
  const script = `node=$(command -v node) && exec "$node" "$HOME/.nodia-runtime/${id}/runtime.cjs" start ${id} >/dev/null`
  await guest.run(script, undefined, 30_000).catch(() => {
    throw new AccessFault(
      'unavailable',
      'The workspace runtime did not start. Run nodia pair again.'
    )
  })
}
// Sets up a workspace that paired phones do not see as the place where a new phone meets this
// computer. Its runtime is installed, given an address and started without a directory. It becomes
// a reader of the directory when that phone is let in, and not before.
async function apart(candidate: Candidate, found: Found, invitation: string) {
  const { workspace } = candidate
  const state = read()
  const target = targetFor(state, candidate)
  const guest = candidate.guest()
  const { owner } = await ownerKeys()
  const input = { network: state.network, owner: owner.key, target }
  const note = (meeting: NonNullable<Pairing['meeting']>) =>
    change((s) => {
      const mine = s.pairings?.find((p) => p.invitation === invitation)
      if (!mine) throw new Fault('invitation')
      mine.meeting = meeting
    })
  // Another invitation may be meeting there already, with the same runtime.
  if (!state.pairings?.some((p) => p.workspace === workspace && p.meeting)) {
    // A program left there from another time may hold a directory that leaves this workspace out,
    // and would end itself as soon as it is started.
    const before = await status(guest, target).catch(() => undefined)
    if (before?.version) await remove(guest, target)
  }
  const { node, seal, software } = await install(guest, input)
  await checkSealKey(seal)
  const others = state.nodes.filter((n) => n.workspace !== workspace)
  if (isTaken({ ...state, nodes: others }, node, owner.key))
    throw new AccessFault('conflict', 'This workspace answered with a key that is not its own.')
  const meeting = {
    incarnation: target.incarnation,
    generation: target.generation,
    key: node,
    seal,
    software
  }
  await note(meeting)
  await expose(candidate)
  await alone('home', () => rehome(found))
  const direct = serving(read(), workspace)
  if (!direct) throw new AccessFault('unavailable', 'Could not give that workspace an address.')
  await install(guest, { ...input, direct })
  await wake(guest, workspace)
  await note({ ...meeting, direct })
  return direct.url
}
// Makes one running workspace ready for a phone to meet this computer in, and returns its address.
// Where everything on record says that it is served already, that is the answer, and nobody is
// asked: `again` is for when it then turned out not to answer. Otherwise only its own machine is
// worked on, so a pass that waits for something else keeps nobody from pairing.
export async function meetAt(invitation: string, workspace: string, again = false) {
  const served = () => {
    const state = read()
    const node = active(state).find((n) => n.workspace === workspace)
    const direct = serving(state, workspace)
    return node && node.acknowledged > 0 && direct && alike(node.direct, direct)
      ? direct.url
      : undefined
  }
  const known = again ? undefined : served()
  if (known) return known
  const found = await discover(read())
  const candidate = found.candidates.find((c) => c.workspace === workspace && c.running)
  if (!candidate)
    throw new Fault('access', 'That workspace is not running any more. Start it, then pair.')
  // Additions only: this look was not taken under the lock of a pass.
  await change((s) => reconcile(s, found, false))
  const work = async () => {
    const state = read()
    if (!state.enabled || !included(state, workspace)) return apart(candidate, found, invitation)
    // Phones that are paired see this workspace already. It only has to have an address, and its
    // runtime has to be there to answer at it. Everybody else hears of the address with the next
    // pass: none of them is waited for here.
    await settle(candidate, false)
    if (nodeFor(read(), targetFor(read(), candidate))) await attempt(candidate)
    await settle(candidate, false)
    await change((s) => reconcile(s, found, false))
    const snapshot = await publish()
    if (snapshot) await inform(snapshot, workspace, found, true)
    const url = served()
    if (!url)
      throw new Fault(
        'access',
        read().failures[workspace] ??
          'Could not set up that workspace for pairing. Run nodia access status, then try again.'
      )
    return url
  }
  try {
    return await alone(laneOf(candidate.place, workspace), work, 120_000)
  } catch (error) {
    if (error instanceof Fault) throw error
    throw new Fault(
      'access',
      error instanceof AccessFault || error instanceof Missing ? words(error) : problem(error)
    )
  }
}
// What phones may do has changed. That goes out at once to everybody who can be told over what is
// already known, whatever else is going on: no pass has to end first, and none has to begin.
export async function hasten() {
  const snapshot = await publish()
  if (!snapshot) return
  const { nodes, published } = read()
  const waiting = new Set(nodes.filter((n) => n.acknowledged < published).map((n) => n.key))
  await tell(snapshot, waiting).catch(() => {})
}
// Brings one directory to the runtime of one workspace before anybody else hears it: at its own
// address, and where it has none that it answers at yet, through the workspace itself.
// `anyway` also goes in where it has confirmed, to start a runtime that may have ended.
export async function inform(snapshot: Snapshot, workspace: string, found?: Found, anyway = false) {
  const node = read().nodes.find((n) => n.workspace === workspace)
  if (!node) return
  let told = node.acknowledged >= read().published
  if (!told) {
    const waiting = new Set([node.key])
    await tell(snapshot, waiting).catch(() => {})
    told = !waiting.has(node.key)
  }
  const candidate = found?.candidates.find((c) => c.workspace === workspace && c.running)
  if ((told && !anyway) || !candidate) return
  const { incarnation, generation } = node
  const { revision } = await inTurn(workspace, () =>
    deliver(candidate.guest(), { workspace, incarnation, generation }, snapshot)
  )
  await acknowledge(node.key, revision)
}

// Takes away the runtimes that no reader of the directory stands for: what an invitation set up
// and never used, and, where no phone is paired and none is being paired, every one that is left.
// What cannot be asked now stays on record and is asked by the next pass.
async function vacate(found: Found) {
  const state = read()
  const cleared: string[] = []
  const gone: string[] = []
  const strays = (state.strays ?? []).map(async (workspace) => {
    // A reader of the directory is there by now: it was let in through it after all.
    if (state.nodes.some((n) => n.workspace === workspace)) return void cleared.push(workspace)
    // Another invitation still meets in it.
    if (state.pairings?.some((p) => p.workspace === workspace)) return
    const candidate = found.candidates.find((c) => c.workspace === workspace)
    if (!candidate) return void (found.partial || cleared.push(workspace))
    if (!candidate.running) return
    // In the turn of its machine, and only if no invitation came to meet there meanwhile.
    await alone(laneOf(candidate.place, workspace), async () => {
      if (read().pairings?.some((p) => p.workspace === workspace)) return
      await remove(candidate.guest(), targetFor(state, candidate))
      cleared.push(workspace)
    }).catch(() => {})
  })
  const off = state.enabled || state.pairings?.length ? [] : state.nodes
  const left = off.map(async (node) => {
    const candidate = found.candidates.find((c) => c.workspace === node.workspace)
    const { workspace, incarnation, generation, key } = node
    // One that is paused is asked when it runs again. One that no longer exists has nothing left.
    if (!candidate) return void (found.partial || gone.push(key))
    if (!candidate.running) return
    await remove(candidate.guest(), { workspace, incarnation, generation }).then(
      () => gone.push(key),
      () => {}
    )
  })
  await Promise.all([...strays, ...left])
  if (gone.length || cleared.length)
    await change((s) => {
      s.nodes = s.nodes.filter((n) => !gone.includes(n.key))
      s.strays = s.strays?.filter((w) => !cleared.includes(w))
    })
}

type Guests = Map<string, Candidate>
// Publishes whenever something changed and starts delivering it, one publication at a time.
// Nothing waits for a delivery except the end of the pass, so a machine that does not answer keeps
// no news from the others. What stops everything, such as a newer directory elsewhere, stops the
// publishing here and is thrown at the end.
function announcer(looking: Promise<Guests>) {
  const deliveries: Promise<void>[] = []
  // Runtimes that were looked in on through their workspace once in this pass.
  const visited = new Set<string>()
  let stopped: { error: unknown } | undefined
  let told = -1
  let queue: Promise<void> = Promise.resolve()
  const stop = (error: unknown) => void (stopped ??= { error })
  type Saying = { force?: boolean; first?: () => Promise<unknown>; patient?: boolean }
  const say = ({ force, first, patient = true }: Saying = {}) =>
    (queue = queue
      .then(async () => {
        if (stopped) return
        await first?.()
        const snapshot = await publish(force)
        const { published } = read()
        if (!snapshot || published === told) return
        told = published
        deliveries.push(distribute(snapshot, looking, patient, visited).catch(stop))
      })
      .catch(stop))
  return {
    say,
    async done() {
      await queue
      await Promise.all(deliveries)
      if (stopped) throw stopped.error
    }
  }
}

export type SyncOptions = { fleet?: FleetReader; workspaces?: string[]; force?: boolean }
// One full pass. Who may do what goes out first, over what is already known: a revocation waits
// for no machine and no provider. Then each workspace is set up by itself, machines side by side:
// installed, given an address, installed again where that changed what it serves. Whatever becomes
// visible is published as it happens. `looked` is a look that was taken under this same lock.
async function pass(options: SyncOptions, looked?: Found) {
  const seen = Promise.withResolvers<Guests>()
  seen.promise.catch(() => {})
  const telling = announcer(seen.promise)
  try {
    // The process of an invitation is gone. A phone that was half let in never came in.
    await change((s) => {
      for (const { invitation } of abandoned(s)) finish(s, invitation)
    })
    await telling.say({ force: options.force, patient: false })
    const found = looked ?? (await discover(read(), options.fleet))
    seen.resolve(new Map(found.candidates.map((c) => [c.workspace, c])))
    const news = () => telling.say({ first: () => change((s) => reconcile(s, found)) })
    await change((s) => {
      reconcile(s, found)
      retire(s, found)
    })
    await telling.say()

    const installed = (c: Candidate) => nodeFor(read(), targetFor(read(), c)) !== undefined
    const wanting = (c: Candidate) => {
      const state = read()
      const { workspace } = c
      return {
        runtime: state.enabled && included(state, workspace) && !installed(c),
        address: installed(c) && keeps(state, workspace, state.addresses?.[workspace] !== undefined)
      }
    }
    const pending = new Set<string>()
    const one =
      (c: Candidate): Task =>
      async (away) => {
        const { workspace, place } = c
        const forced = options.workspaces !== undefined
        if (away) {
          const { runtime, address } = wanting(c)
          if (runtime || address || forced) await skipped(workspace)
          return 'away'
        }
        pending.add(workspace)
        try {
          if ((await settle(c, forced)) === 'unreached')
            // One more question, to the machine alone, saves asking it once for every workspace.
            return place.kind === 'machine' &&
              (await machine(place.host)
                .run(':', undefined, 20_000)
                .then(
                  () => false,
                  () => true
                ))
              ? 'away'
              : undefined
          if (wanting(c).address && (await attempt(c)) === 'away') return 'away'
          await settle(c, false)
          await news()
        } finally {
          pending.delete(workspace)
        }
      }
    // What is to be taken away from a machine and what is to be made there take turns.
    const work = withdrawals()
    const luxor = new Map<string, Task[]>()
    const asked = (c: Candidate) =>
      c.running && (!options.workspaces || options.workspaces.includes(c.workspace))
    for (const c of found.candidates.filter(asked)) {
      const into = c.place.kind === 'luxor' ? luxor : work
      const key = laneOf(c.place, c.workspace)
      into.set(key, [...(into.get(key) ?? []), one(c)])
    }
    // The shared address follows once every machine that could have it has its own.
    const shared = lanes(luxor).then(async () => {
      const before = [homeOf(read()), read().home?.instance]
      await alone('home', () => rehome(found))
      const now = read()
      if (homeOf(now) === before[0] && now.home?.instance === before[1]) return
      const again = found.candidates.filter(
        (c) => c.place.kind === 'luxor' && c.running && installed(c)
      )
      await lanes(
        new Map(again.map((c) => [c.workspace, [async () => void (await settle(c, false))]]))
      )
      await news()
    })
    if ((await within(roundMs, Promise.all([lanes(work), shared]))) === 'late')
      await change((s) => {
        for (const workspace of pending) s.failures[workspace] = slow
      })
    await news()
    await telling.done()
    // Leases change hands only once somebody is paired, as they did before invitations existed.
    if (read().enabled) await delegate(found, seen.promise)
    await vacate(found)
    const state = await change((s) => settleRevocations(s))
    return { enrollment: enrollmentOf(state, found), replication: replication(state) }
  } catch (error) {
    seen.reject(error)
    throw error
  }
}
export const sync = (options: SyncOptions = {}) => locked('sync', () => pass(options), 120_000)

// Hands leases over only to an authority that has just answered, takes them back only from one that has
// confirmed that it let go, and so never leaves two writers.
async function delegate(found: Found, guests: Promise<Guests>) {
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
// Delivers one publication to whoever has not confirmed it. `patient` gives a runtime that has no
// directory yet a moment to be told before the others are. A revocation is not kept waiting for
// that: nothing new is announced with it. `visited` is for a pass that publishes more than once:
// a runtime that has confirmed is looked in on through its workspace once, not every time.
async function distribute(
  snapshot: Snapshot,
  looking: Promise<Guests>,
  patient = true,
  visited = new Set<string>()
) {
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
    // Through the workspace itself, which takes knowing where it is.
    const candidate = (await looking.catch(() => undefined))?.get(node.workspace)
    // A restarted container or machine has lost its runtime process. Delivering starts it again.
    if (!candidate?.running || (online.has(node.key) && !waiting.has(node.key))) return
    if (visited.has(node.key) && !waiting.has(node.key)) return
    visited.add(node.key)
    const { workspace, incarnation, generation } = node
    try {
      const { revision } = await inTurn(workspace, () =>
        deliver(candidate.guest(), { workspace, incarnation, generation }, snapshot)
      )
      await acknowledge(node.key, revision)
    } catch (error) {
      if (error instanceof AccessFault && error.code === 'conflict')
        await change((s) => void (s.failures[workspace] = problem(error)))
    }
  }
  // A runtime without any directory turns everybody away, and nobody can tell it one over the
  // network. So it hears first, before a sibling tells a phone that it exists. It gets a moment
  // for that and no more.
  const all = read().nodes
  const newcomers = patient ? all.filter((n) => n.acknowledged === 0) : []
  const first = Promise.all(newcomers.map(hand))
  await within(newcomerMs, first)
  online = await tell(snapshot, waiting)
  await Promise.all([first, ...all.filter((n) => !newcomers.includes(n)).map(hand)])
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
      s.unanswered = s.unanswered?.filter((key) => key !== device)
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

// An invitation is over. A phone that was half let in is taken back, and whatever was set up for
// the invitation alone is undone by the pass that follows.
export async function conclude(invitation: string) {
  await change((s) => finish(s, invitation))
  await sync().catch(() => {})
}

// Forgets every phone and every record, after taking away what there is to take away. Returns what
// could not be taken away. Nothing may be made meanwhile that nothing would remember afterwards:
// - no pass runs, because this holds their lock;
// - invitations are ended first, so whoever is setting one up finds nothing to write to. `end`
//   tells the process of one to go;
// - whatever is being made at this moment is waited for, machine by machine, and is then on the
//   list of what to take away, because it was written down before it was asked for;
// - and the records go only when they hold nothing that was written since. Otherwise all of
//   this is done once more.
export async function forgetEverything(
  end: (invitation: string) => Promise<unknown>,
  say: (text: string) => void = () => {}
) {
  return locked(
    'sync',
    async () => {
      for (let round = 0; ; round++) {
        let ended: string[]
        try {
          ended = await disown()
        } catch {
          // Records that cannot be read are what a reset is for, and name nothing to take away.
          await erase()
          return []
        }
        for (const invitation of ended) await end(invitation).catch(() => {})
        const waiting = setTimeout(() => say('Waiting for a pairing that is being set up.'), 2000)
        const free = await idle().finally(() => clearTimeout(waiting))
        if (!free || round === 3)
          throw new Fault(
            'access',
            'Pairing is still setting something up on this computer and does not end. Stop every nodia pair, then run nodia access reset --confirm again.'
          )
        const left = await withdrawAll()
        if (await erase(holds)) return left
      }
    },
    120_000
  )
}
