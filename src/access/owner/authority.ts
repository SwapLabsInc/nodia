import { Fault } from '../../errors'
import { changeDelegations, delegationOf, delegations, type Delegation } from '../fence'
import { connect, type Channel } from '../protocol/channel'
import { connectRelay } from '../protocol/relay-client'
import { AccessFault, type Reply } from '../protocol/schema'
import { ticketsFor } from './tickets'
import { ownerKeys, read, type State } from './state'

// Speaks to the lifecycle authority as the owner. Every failure to reach it is a `delegated` fault.
export async function withAuthority<T>(task: (channel: Channel<'authority'>) => Promise<T>) {
  const state = read()
  if (!state.authority || !state.relay) throw new Fault('delegated')
  const { key } = state.authority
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

// Asks for sole control of one machine before this computer changes it. Refuses if nobody answers.
export async function takeBack(
  instance: string
): Promise<Reply<'authority', 'reclaim'> | undefined> {
  const held = delegationOf(instance)
  if (!held) return
  try {
    const reply = await withAuthority((c) =>
      c.call('reclaim', { ...target(held), epoch: held.epoch })
    )
    await changeDelegations((all) =>
      all.map((d) => (d.instance === instance ? { ...d, epoch: reply.lease.epoch } : d))
    )
    return reply
  } catch (error) {
    if (error instanceof AccessFault) throw new Fault('delegated', error.message)
    throw error
  }
}
// Work that this computer can see, such as an Orca chat, protects a delegated machine too.
// Returns the machines whose new deadline was confirmed.
export async function reportWork(instances: string[]): Promise<Set<string>> {
  const held = delegations().filter((d) => instances.includes(d.instance))
  const confirmed = new Set<string>()
  if (!held.length) return confirmed
  await withAuthority(async (channel) => {
    for (const d of held) {
      const at = Date.now()
      const lease = await channel
        .call('activity', { ...target(d), kind: 'working', sequence: at, at })
        .catch(() => undefined)
      if (lease?.protected === 'active') confirmed.add(d.instance)
    }
  }).catch(() => {})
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
