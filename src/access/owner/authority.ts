import { homedir } from 'node:os'
import { join } from 'node:path'
import { Fault } from '../../errors'
import { idleMs, readLease, saveState } from '../../policy'
import { localRecords } from '../../recovery'
import { changeDelegations, delegationOf, delegations, type Delegation } from '../fence'
import { connect, type Channel } from '../protocol/channel'
import { connectRelay } from '../protocol/relay-client'
import { AccessFault } from '../protocol/schema'
import { scheduleSync } from './schedule'
import { ticketsFor } from './tickets'
import { ownerKeys, read, type State } from './state'

// Speaks to the lifecycle authority as the owner. Every failure to reach it is a `delegated` fault.
async function withAuthority<T>(key: string, task: (channel: Channel<'authority'>) => Promise<T>) {
  const state = read()
  if (!state.relay) throw new Fault('delegated')
  const { owner, routing } = await ownerKeys()
  const expiresAt = Date.now() + 10 * 60_000
  for (const { relay, ticket, denials } of await ticketsFor(
    owner.key,
    'owner',
    state.relay,
    routing,
    state,
    expiresAt
  )) {
    const link = await connectRelay({ url: relay, identity: owner, ticket, denials }).catch(
      () => undefined
    )
    if (!link) continue
    try {
      const channel = await connect(await link.open(key), owner, {
        surface: 'authority',
        audience: key,
        network: state.network
      }).catch(() => undefined)
      if (channel) return await task(channel)
    } catch (error) {
      if (!(error instanceof AccessFault) || error.code !== 'unavailable') throw error
    } finally {
      link.close()
    }
  }
  throw new Fault('delegated')
}
const target = ({ workspace, incarnation, generation }: Delegation) => ({
  workspace,
  incarnation,
  generation
})

// The local lease file stood still while somebody else kept the lease. Acting on what it says now would
// pause a machine that has time left.
export function refreshLocal(instance: string, given?: { idleAt?: number; limitAt?: number }) {
  for (const [name, { boxId, sandboxId }] of localRecords()) {
    if (!boxId || !sandboxId || boxId + '.' + sandboxId !== instance) continue
    const dir = join(homedir(), '.nodia', name)
    const old = readLease(dir, boxId, sandboxId)
    if (!old) return
    const idleAt = Math.max(given?.idleAt ?? 0, Date.now() + idleMs)
    const limitAt = Math.max(given?.limitAt ?? old.limitAt, idleAt)
    saveState(dir, { ...old, idleAt, limitAt })
  }
}

// Asks for sole control of one machine before this computer changes it. Refuses if nobody answers.
// `fresh` is a person starting or extending it by hand, which begins a new budget there.
export async function takeBack(instance: string, fresh = false) {
  const held = delegationOf(instance)
  if (!held) return
  try {
    const { lease } = await withAuthority(held.authority, (c) =>
      c.call('reclaim', { ...target(held), epoch: held.epoch, fresh })
    )
    refreshLocal(instance, lease)
    await changeDelegations((all) =>
      all.map((d) => (d.instance === instance ? { ...d, epoch: lease.epoch } : d))
    )
  } catch (error) {
    // The other side may never have learned that it holds this. A sync tells it again.
    scheduleSync()
    if (error instanceof AccessFault) throw new Fault('delegated', error.message)
    throw error
  }
}
// Work that this computer can see, such as an Orca chat, protects a delegated machine too.
// Returns the machines whose new deadline was confirmed.
export async function reportWork(instances: string[]): Promise<Set<string>> {
  const held = delegations().filter((d) => instances.includes(d.instance))
  const confirmed = new Set<string>()
  for (const key of new Set(held.map((d) => d.authority)))
    await withAuthority(key, async (channel) => {
      for (const d of held.filter((h) => h.authority === key)) {
        const at = Date.now()
        const lease = await channel
          .call('activity', { ...target(d), kind: 'working', sequence: at, at })
          .catch(() => undefined)
        if (lease?.protected === 'active') confirmed.add(d.instance)
      }
    }).catch(() => {})
  if (confirmed.size < held.length) scheduleSync()
  return confirmed
}

// The local fence goes up before the authority may act, and comes down only after it has let go.
export function wantedDelegations(state: State): Delegation[] {
  const { authority } = state
  if (!authority) return []
  return authority.policies.flatMap(({ workspace }) => {
    const row = state.rows.find((r) => r.workspace === workspace && r.node)
    const [provider, instance] =
      state.bindings.find((b) => b.workspace === workspace)?.instance.split('\0') ?? []
    if (!row || provider !== 'luxor' || !instance) return []
    const { incarnation, generation } = row
    const epoch = delegationOf(instance)?.epoch ?? 0
    return [{ workspace, incarnation, generation, instance, authority: authority.key, epoch }]
  })
}
