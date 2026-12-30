import { create } from 'qrcode'
import { Fault } from '../../errors'
import { inventory } from '../../workspaces/registry'
import { delegations } from '../fence'
import type { AccessRequest, AccessResult } from '../contract'
import { hex, random } from '../protocol/bytes'
import { limits } from '../protocol/limits'
import { invitationLink, mailboxForSecret, newCode, newNonce } from '../protocol/pairing'
import { AccessFault } from '../protocol/schema'
import { remove } from '../enroll'
import { publishedApp } from '../site'
import { finish } from './approval'
import { askBroker, Lost, startBroker, Unmet } from './broker'
import { discover, type Found } from './inventory'
import { choose } from './meet'
import {
  active,
  conclude,
  enrollmentOf,
  hasten,
  meetAt,
  replication,
  revocationPending,
  revoke,
  sync
} from './publish'
import { scheduleSync } from './schedule'
import { abandoned, change, configured, initialise, ownerKeys, read, type State } from './state'

export { accessCli, accessUsage } from './cli'

// Answers from what this computer has on record, without asking anybody and without reading a key.
export function capabilities(): AccessResult<'access.capabilities'> {
  const state = configured() ? read() : undefined
  const { NODIA_RELAY_URL, NODIA_APP_URL } = process.env
  const relay = state?.relay ?? (NODIA_RELAY_URL || undefined)
  const app = state?.app ?? (NODIA_APP_URL || publishedApp())
  // A relay needs nothing else. Without one the phone meets this computer in a workspace that runs,
  // as far as the registry and the last directory know. A registry that cannot be read is not a
  // registry without workspaces: starting to pair finds out.
  const registered = () => {
    try {
      return inventory().some((entry) => entry.state === 'running')
    } catch {
      return true
    }
  }
  const somewhere =
    relay !== undefined ||
    registered() ||
    (state?.rows ?? []).some((row) => row.observed.value === 'running')
  return {
    protocol: 1,
    enabled: state?.enabled ?? false,
    pairing: !app ? 'needs_app' : somewhere ? 'ready' : 'needs_workspace',
    network: state?.network,
    relay,
    app,
    wake: state?.authority?.policies.some((p) => p.wake) ?? false,
    idle: (state?.authority?.policies.length ?? 0) > 0
  }
}

type Start = Extract<AccessRequest, { method: 'access.pair.start' }>
type Labels = Start['labels']
const learn = (state: State, labels: Labels) => {
  for (const { workspace, label } of labels ?? []) state.labels[workspace] = label
}
// What only a person at a terminal brings to pairing. A program that calls gets none of it.
export type PairOptions = {
  // The workspace to pair through, by name or ID.
  via?: string
  // Hears what is being set up, while it takes time.
  say?: (text: string) => void
  // Gets to sort out what keeps workspaces from being reached, before a meeting place is chosen.
  // `begin` makes the records, for a step that has something to write down.
  attend?: (
    found: Found,
    shown: (workspace: string) => boolean,
    begin: () => Promise<void>,
    via?: string
  ) => Promise<void>
}
const unreachable =
  'This computer could not reach that workspace at its own address. Check that this computer is in the same network as the workspace, then try again.'

async function start(
  r: Start,
  options: PairOptions = {}
): Promise<AccessResult<'access.pair.start'>> {
  const known = capabilities()
  const app = r.app ?? known.app
  if (!app) throw new Fault('needs_app')
  const relay = r.relay ?? known.relay
  // Nothing is written until there is a place to meet, or a step that has to write something.
  const begin = async () => {
    await initialise({ relay, app })
    await change((s) => {
      s.app = app
      learn(s, r.labels)
    })
  }
  const records = () => (configured() ? read() : undefined)
  // An invitation whose process is gone is cleared away first, with what it left behind.
  if (abandoned(records() ?? { pairings: [] }).length) await sync().catch(() => {})
  const look = () => {
    const given = Object.fromEntries((r.labels ?? []).map((l) => [l.workspace, l.label]))
    return discover({ labels: { ...records()?.labels, ...given } })
  }
  const shown = (workspace: string) => {
    const state = records()
    return (
      !state?.excluded.includes(workspace) &&
      (r.include === 'all' ||
        state?.include === 'all' ||
        state?.selected.includes(workspace) === true ||
        (r.workspaces ?? []).includes(workspace))
    )
  }
  let found = await look()
  if (options.attend) {
    await options.attend(found, shown, begin, options.via)
    // That took as long as a person took. What is there now is looked at again.
    found = await look()
  }
  const meeting = await choose(found, {
    relay: r.relay,
    configured: known.relay,
    via: options.via,
    shown
  })
  await begin()
  const id = 'iv-' + hex(random(16))
  const secret = newNonce()
  const expiresAt = Date.now() + limits.invitationMs
  // On record before anything is set up for it, so that whoever finds this process gone undoes it.
  await change((s) => {
    if ((s.pairings?.length ?? 0) >= 4)
      throw new Fault('access', 'Too many invitations are out. Cancel one, or wait for it to end.')
    s.pairings = [
      ...(s.pairings ?? []),
      {
        invitation: id,
        expiresAt,
        pid: process.pid,
        workspace: meeting.kind === 'workspace' ? meeting.candidate.workspace : undefined
      }
    ]
  })
  let meet: string
  let code: string | undefined
  try {
    const common = {
      id,
      relay,
      secret,
      expiresAt,
      include: r.include,
      selected: r.workspaces ?? []
    }
    if (meeting.kind === 'relay') {
      code = newCode()
      meet = await startBroker({ ...common, code, meet: meeting })
    } else if (meeting.kind === 'here') {
      options.say?.('Giving this computer an address for your phone to meet it at.')
      meet = await startBroker({ ...common, meet: { kind: 'here', app } })
    } else {
      // The runtime has to be there and reachable before the first phone, which meets us in it.
      const { workspace, label } = meeting.candidate
      options.say?.(`Setting up ${label} for your phone to meet this computer in.`)
      const at = async (again: boolean) => {
        const url = await meetAt(id, workspace, again)
        return startBroker({ ...common, meet: { kind: 'workspace', url, workspace } }, unreachable)
      }
      meet = await at(false).catch(async (error) => {
        if (!(error instanceof Unmet)) throw error
        // What is on record may be an address that is gone. Then it is made anew, once.
        if (error.why === 'unreached') return at(true)
        // A workspace holds two invitations. Those whose phone came in only stay for a reply
        // that may have got lost, and make room for one that is still waiting for its phone.
        const stayed = (read().pairings ?? []).filter((p) => p.paired)
        if (!stayed.length) throw error
        for (const { invitation } of stayed)
          await askBroker(invitation, { do: 'release' }).catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, 500))
        return at(false)
      })
    }
  } catch (error) {
    await conclude(id)
    throw error
  }
  const { owner } = await ownerKeys()
  const link = invitationLink(app, {
    v: 1,
    meet,
    mailbox: await mailboxForSecret(secret),
    owner: owner.key,
    secret,
    expiresAt
  })
  const now = read()
  const previewed: State = {
    ...now,
    include: r.include === 'all' ? 'all' : now.include,
    selected: [...now.selected, ...(r.workspaces ?? [])]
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

// A phone that is a member although nobody was told so: one sentence for each, for a person.
export const untold = (state = read()) =>
  (state.unanswered ?? []).flatMap((key) => {
    const device = state.devices.find((d) => d.key === key)
    return device
      ? [
          `${device.label} was let in, but this computer was interrupted before the phone was told. It is paired here. Pair it again from the phone, or revoke it: nodia devices shows it.`
        ]
      : []
  })
// An invitation lost its process while a phone was being let in. Either the phone never came in,
// and is taken back now, or it did and nobody was told: then this says so, instead of a failure
// that would leave a member nobody knows of.
async function cutOff(invitation: string) {
  if (!configured()) return
  const mine = (state: State) => state.pairings?.find((p) => p.invitation === invitation)
  // A process that was killed is there for a moment longer, for whoever started it.
  for (let waited = 0; waited < 20; waited++) {
    const state = read()
    if (!mine(state) || abandoned(state).some((p) => p.invitation === invitation)) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const entered = await change((s) => {
    const over = mine(s)
    if (!over || !abandoned(s).some((p) => p.invitation === invitation)) return
    const { phone } = over
    finish(s, invitation)
    return phone !== undefined && s.unanswered?.includes(phone)
  })
  if (entered === undefined) return
  // What was set up for it is taken away by a pass, which also tells everybody who is a member.
  scheduleSync()
  if (entered) throw new Fault('access', untold().at(-1))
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
      }).catch(async (error) => {
        // The process of the invitation went away while it was asked. What it wrote says how far
        // it came, and that is what the person is told.
        if (error instanceof Lost) await cutOff(r.invitation)
        throw error
      })
    }
    case 'access.devices.list':
      return configured() ? devices() : []
    case 'access.devices.revoke': {
      await revoke(r.device)
      // Before anything else, and without waiting for a pass that may be under way.
      await hasten()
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
async function guarded<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task()
  } catch (error) {
    if (error instanceof AccessFault) throw new Fault('access', error.message)
    throw error
  }
}
export const access = (request: AccessRequest): Promise<unknown> => guarded(() => answer(request))
// The same start that a program asks for, with what a person at a terminal adds to it.
export const startPairing = (request: Start, options: PairOptions) =>
  guarded(() => start(request, options))
