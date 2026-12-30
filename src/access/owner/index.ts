import { create } from 'qrcode'
import { Fault } from '../../errors'
import { delegations } from '../fence'
import type { AccessRequest, AccessResult } from '../contract'
import { hex, random } from '../protocol/bytes'
import { limits } from '../protocol/limits'
import { invitationLink, mailboxForSecret, newCode, newNonce } from '../protocol/pairing'
import { AccessFault } from '../protocol/schema'
import { remove } from '../enroll'
import { askBroker, startBroker } from './broker'
import { discover } from './inventory'
import { active, enrollmentOf, replication, revocationPending, revoke, sync } from './publish'
import { change, configured, initialise, ownerKeys, read, type State } from './state'

export { accessCli, accessUsage } from './cli'

export function capabilities(): AccessResult<'access.capabilities'> {
  const state = configured() ? read() : undefined
  const { NODIA_RELAY_URL: relay, NODIA_APP_URL: app } = process.env
  return {
    protocol: 1,
    enabled: state?.enabled ?? false,
    pairing: (state?.relay ?? relay) && (state?.app ?? app) ? 'ready' : 'needs_app',
    network: state?.network,
    relay: state?.relay ?? (relay || undefined),
    app: state?.app ?? (app || undefined),
    wake: state?.authority?.policies.some((p) => p.wake) ?? false,
    idle: (state?.authority?.policies.length ?? 0) > 0
  }
}

type Start = Extract<AccessRequest, { method: 'access.pair.start' }>
type Labels = Start['labels']
const learn = (state: State, labels: Labels) => {
  for (const { workspace, label } of labels ?? []) state.labels[workspace] = label
}

async function start(r: Start): Promise<AccessResult<'access.pair.start'>> {
  const known = capabilities()
  const relay = r.relay ?? known.relay
  const app = r.app ?? known.app
  if (!relay || !app)
    throw new Fault(
      'access',
      'Phone access needs a relay and an app address. Run nodia pair --relay https://… --app https://… once.'
    )
  await initialise({ relay, app })
  await change((s) => {
    s.app = app
    learn(s, r.labels)
  })
  const state = read()
  const found = await discover(state)
  const id = 'iv-' + hex(random(16))
  const secret = newNonce()
  const code = newCode()
  const expiresAt = Date.now() + limits.invitationMs
  await startBroker({
    id,
    relay,
    secret,
    code,
    expiresAt,
    include: r.include,
    selected: r.workspaces ?? []
  })
  const { owner } = await ownerKeys()
  const link = invitationLink(app, {
    v: 1,
    meet: relay,
    mailbox: await mailboxForSecret(secret),
    owner: owner.key,
    secret,
    expiresAt
  })
  const previewed: State = {
    ...state,
    include: r.include === 'all' ? 'all' : state.include,
    selected: [...state.selected, ...(r.workspaces ?? [])]
  }
  return {
    invitation: id,
    expiresAt,
    link,
    qr: qrPath(link),
    code,
    preview: enrollmentOf(previewed, found)
  }
}
function qrPath(link: string) {
  const { modules } = create(link, { errorCorrectionLevel: 'L' })
  let path = ''
  for (let y = 0; y < modules.size; y++)
    for (let x = 0; x < modules.size; x++) {
      let run = 0
      while (x + run < modules.size && modules.get(y, x + run)) run++
      if (run) path += `M${x} ${y}h${run}v1h-${run}z`
      x += run
    }
  return { size: modules.size, path }
}

export function devices(state = read()): AccessResult<'access.devices.list'> {
  const window = Date.now() - 2 * limits.offlineWindowMs
  return [
    ...state.devices.map(({ key, label, platform, scopes, pairedAt, until }) => ({
      device: key,
      label,
      platform,
      scopes,
      pairedAt,
      until
    })),
    ...state.revoked
      .filter((r) => r.at > window)
      .map((r) => ({
        device: r.key,
        label: r.label,
        platform: r.platform,
        scopes: ['inventory' as const],
        pairedAt: r.at,
        until: r.at,
        revocation: revocationPending(state, r.revision)
          ? ('pending' as const)
          : ('acknowledged' as const)
      }))
  ]
}

// Ends every phone's access and removes the guest programs. Workspaces and leases are left alone.
async function disable(): Promise<AccessResult<'access.disable'>> {
  if (!configured()) return { removed: [], pending: [] }
  if (delegations().length)
    throw new Fault(
      'access',
      'Remove the lifecycle authority first with nodia access authority remove.'
    )
  for (const { key } of read().devices) await revoke(key)
  await sync({ force: true }).catch(() => {})
  const state = read()
  const { candidates } = await discover(state)
  const removed: string[] = []
  for (const node of active(state)) {
    const candidate = candidates.find((c) => c.workspace === node.workspace)
    if (!candidate?.running) continue
    const { workspace, incarnation, generation } = node
    await remove(candidate.guest(), { workspace, incarnation, generation }).then(
      () => removed.push(workspace),
      () => {}
    )
  }
  const pending = active(state)
    .map((n) => n.workspace)
    .filter((w) => !removed.includes(w))
  await change((s) => {
    s.enabled = false
    s.nodes = s.nodes.filter((n) => !removed.includes(n.workspace))
  })
  return { removed, pending }
}

async function answer(r: AccessRequest): Promise<unknown> {
  switch (r.method) {
    case 'access.capabilities':
      return capabilities()
    case 'access.pair.start':
      return start(r)
    case 'access.pair.status':
      return askBroker(r.invitation, { do: 'status' })
    case 'access.pair.cancel':
      await askBroker(r.invitation, { do: 'cancel' })
      return null
    case 'access.pair.approve': {
      if (r.scopes.includes('attach') && !r.acceptShellAccess)
        throw new Fault(
          'access',
          'Opening workspaces from a phone needs explicit approval of shell access.'
        )
      if (r.scopes.includes('wake') && !capabilities().wake)
        throw new Fault('access', 'Nothing here can start a paused workspace yet.')
      return askBroker(r.invitation, {
        do: 'approve',
        verification: r.verification,
        scopes: r.scopes
      })
    }
    case 'access.devices.list':
      return configured() ? devices() : []
    case 'access.devices.revoke': {
      await revoke(r.device)
      await sync()
      const found = devices().find((d) => d.device === r.device)
      if (!found) throw new Fault('access', 'That phone is not paired.')
      return { device: found, replication: replication(read()) }
    }
    case 'access.list': {
      const state = configured() ? read() : undefined
      if (!state)
        return {
          enrollment: [],
          rows: [],
          tombstones: [],
          replication: { revision: 0, acknowledged: 0, pending: 0, independentCopy: false }
        }
      const found = await discover(state)
      const { rows, tombstones } = state
      return {
        enrollment: enrollmentOf(state, found),
        rows,
        tombstones,
        replication: replication(state)
      }
    }
    case 'access.enroll':
      await change((s) => learn(s, r.labels))
      return sync({ workspaces: r.workspaces })
    case 'access.sync': {
      const { replication } = await sync()
      return { replication }
    }
    case 'access.disable':
      return disable()
  }
}
export async function access(request: AccessRequest): Promise<unknown> {
  try {
    return await answer(request)
  } catch (error) {
    if (error instanceof AccessFault) throw new Fault('access', error.message)
    throw error
  }
}
