import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gitEnv } from '../../seed-plan'
import { monitor } from '../../fleet'
import { localRecords } from '../../recovery'
import { luxor } from '../../workspaces/luxor'
import type { Command } from '../../workspaces/provider'
import { inventory, type Entry } from '../../workspaces/registry'
import { guestCommand } from '../../workspaces/service'
import type { Guest } from '../enroll'
import type { Row, Target } from '../protocol/schema'
import type { State } from './state'

type Fleet = Awaited<ReturnType<typeof monitor>>
export type FleetReader = () => Promise<Pick<Fleet, 'machines'> & { unavailable?: boolean }>
export type Candidate = {
  workspace: string
  label: string
  provider: Row['provider']
  origin: Row['origin']
  // The verified provider instance. Changing it means the workspace was replaced.
  instance: string
  observed: Row['observed']
  running: boolean
  note?: string
  hourlyUsd?: number
  guest: () => Guest
}
export type Excluded = { workspace: string; label: string; reason: string }
export type Found = { candidates: Candidate[]; excluded: Excluded[]; partial: boolean }

const localOnly = 'Runs on the computer that created it. Reachable only while that computer is on.'
const states: Record<string, Row['observed']['value']> = {
  RUNNING: 'running',
  PAUSED: 'paused',
  TERMINATED: 'terminated',
  PAUSING: 'transition',
  RESUMING: 'transition',
  PENDING: 'transition'
}

// The provider checks its own ownership mark every time it builds a command.
const guest = (command: (script: string) => Promise<Command>): Guest => ({
  async run(script, input, timeoutMs = 60_000) {
    const { program, args, luxorProxy } = await command(script)
    const env: NodeJS.ProcessEnv = gitEnv()
    if (luxorProxy)
      for (const [name, value] of Object.entries(process.env))
        if (/^(LUXOR|TENKI)_(AUTH_TOKEN|API_TOKEN|API_KEY)$/.test(name)) env[name] = value
    delete env.DOCKER_CONTEXT
    delete env.DOCKER_HOST
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, {
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: timeoutMs,
        killSignal: 'SIGKILL'
      })
      const chunks: Buffer[] = []
      let size = 0
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 1024 * 1024) child.kill('SIGKILL')
        else chunks.push(chunk)
      })
      child.on('error', () => reject(new Error('Could not reach the workspace')))
      child.stdin.on('error', () => {})
      child.stdin.end(input)
      child.on('close', (code) =>
        code === 0
          ? resolve(Buffer.concat(chunks).toString('utf8'))
          : reject(new Error('Could not run inside the workspace'))
      )
    })
  }
})

const binding = ({ target, workspaceId }: Entry) =>
  target.provider === 'docker'
    ? target.container && ['docker', target.socket, target.container].join('\0')
    : target.provider === 'ssh'
      ? ['ssh', target.host, workspaceId].join('\0')
      : target.instance && ['luxor', target.instance].join('\0')

// Joins what this computer can prove it owns. A cloud listing alone never adds a workspace.
export async function discover(
  state: Pick<State, 'labels'>,
  fleet: FleetReader = () => monitor({ action: 'list' })
): Promise<Found> {
  const candidates = new Map<string, Candidate>()
  const excluded: Excluded[] = []
  let partial = false
  for (const entry of inventory()) {
    const { workspaceId: workspace, name, target } = entry
    const instance = binding(entry)
    const named = state.labels[workspace] ?? name
    if (!instance || entry.state === 'creating' || entry.state === 'setting-up') {
      excluded.push({ workspace, label: named, reason: 'Its creation has not finished.' })
      continue
    }
    candidates.set(workspace, {
      workspace,
      label: named,
      provider: target.provider,
      origin: 'cli',
      instance,
      // The registry holds the last state Nodia recorded. It is not a reading of the provider.
      observed: { value: entry.state, source: 'registry', at: entry.createdAt },
      running: entry.state === 'running',
      note: target.provider === 'docker' ? localOnly : undefined,
      guest: () => guest((script) => guestCommand(name, workspace, script))
    })
  }
  // Orca creates its machines without the portable registry. Without any of them there is no reason
  // to contact the provider at all.
  if (localRecords().size) {
    const now = Date.now()
    const confirmed = new Set<string>()
    const listing = await fleet().catch(() => undefined)
    if (!listing || listing.unavailable) partial = true
    for (const vm of listing?.machines ?? []) {
      const { workspaceId: workspace, instanceId } = vm
      const known = candidates.get(workspace)
      const instance = instanceId && ['luxor', instanceId].join('\0')
      const named = state.labels[workspace] ?? known?.label ?? 'Workspace ' + workspace.slice(-6)
      // The machine a restore replaced is still listed. It is not this workspace any more.
      if (instance && !vm.current && known?.instance !== instance) continue
      if (!instance || !vm.current) {
        if (confirmed.has(workspace)) continue
        candidates.delete(workspace)
        excluded.push({
          workspace,
          label: named,
          reason: 'This computer cannot confirm that it owns this machine.'
        })
        continue
      }
      if (known && known.instance !== instance) {
        candidates.delete(workspace)
        excluded.push({
          workspace,
          label: named,
          reason: 'Two records disagree about this machine.'
        })
        continue
      }
      const observed = states[vm.state] ?? 'unknown'
      confirmed.add(workspace)
      candidates.set(workspace, {
        workspace,
        label: named,
        provider: 'luxor',
        origin: known ? 'cli' : 'orca',
        instance,
        observed: { value: observed, source: 'provider', at: now },
        running: observed === 'running',
        hourlyUsd: vm.hourly || undefined,
        guest: () =>
          guest((script) =>
            luxor({ provider: 'luxor', instance: instanceId }, workspace).command(script)
          )
      })
    }
  }
  return { candidates: [...candidates.values()], excluded, partial }
}

// Opaque outside this computer: it reveals neither the host nor the provider's own identifiers.
export function targetFor(state: State, { workspace, instance }: Candidate): Target {
  const bound = state.bindings.find((b) => b.workspace === workspace)
  if (bound?.instance === instance)
    return { workspace, incarnation: bound.incarnation, generation: bound.generation }
  const generation = (bound?.generation ?? 0) + 1
  const incarnation =
    'inc-' +
    createHash('sha256')
      .update([state.network, workspace, generation, instance].join('\0'))
      .digest('hex')
      .slice(0, 24)
  return { workspace, incarnation, generation }
}
