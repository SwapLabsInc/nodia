import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gitEnv } from '../../seed-plan'
import { monitor } from '../../fleet'
import { localRecords } from '../../recovery'
import { luxor } from '../../workspaces/luxor'
import type { Command } from '../../workspaces/provider'
import { inventory, type Entry } from '../../workspaces/registry'
import { accessPort, guestCommand, hostCommand, machineCommand } from '../../workspaces/service'
import type { Guest } from '../enroll'
import { label, type Row, type Target } from '../protocol/schema'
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
  // When it was created, where this computer has a record of that.
  createdAt?: number
  guest: () => Guest
  place: Place
}
// Where the address of a workspace is made, and what has to be asked for it.
export type Place =
  | { kind: 'luxor'; instance: string }
  // Tailscale runs on the machine, not in the container. Without `port` there is no container, and
  // the workspace is that machine.
  | { kind: 'machine'; host: string; beside: (stop?: AbortSignal) => Guest; port?: Port }
  | { kind: 'here'; port: Port }
// The loopback port a container reserved for phone access. Undefined for one made before it did.
type Port = (limit?: number) => Promise<number | undefined>
export type Excluded = { workspace: string; label: string; reason: string }
// `at` is when the look began. Nothing that came to be known after that is missing from it.
export type Found = { candidates: Candidate[]; excluded: Excluded[]; partial: boolean; at: number }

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
// `stop` ends whatever is still running there, for a question nobody waits for any more.
const guest = (command: (script: string) => Promise<Command>, stop?: AbortSignal): Guest => ({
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
        killSignal: 'SIGKILL',
        signal: stop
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

// A machine by its SSH name alone, for what is left there once its workspace is gone.
export const machine = (host: string): Guest =>
  guest(async (script) => machineCommand(host, script))

// A container that was made again is another incarnation, on an SSH machine as on this computer.
const binding = ({ target, workspaceId }: Entry) =>
  target.provider === 'docker'
    ? target.container && ['docker', target.socket, target.container].join('\0')
    : target.provider === 'ssh'
      ? ['ssh', target.host, target.container ?? workspaceId].join('\0')
      : target.instance && ['luxor', target.instance].join('\0')
function place({ name, workspaceId, target }: Entry): Place {
  const port: Port = (limit) => accessPort(name, workspaceId, limit)
  if (target.provider === 'docker') return { kind: 'here', port }
  if (target.provider === 'luxor') return { kind: 'luxor', instance: target.instance! }
  return {
    kind: 'machine',
    host: target.host,
    beside: (stop) => guest((script) => hostCommand(name, workspaceId, script), stop),
    port: target.socket === undefined ? undefined : port
  }
}

// A name as a phone may show it. One that it could not would hold up the list for every workspace.
function shown({ workspace, label: name }: Pick<Candidate, 'workspace' | 'label'>) {
  const plain = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu, ' ').trim()
  const short = plain.length > 80 ? plain.slice(0, 80).replace(/[\ud800-\udbff]$/, '') : plain
  return label.safeParse(short).data ?? 'Workspace ' + workspace.slice(-6)
}

// Joins what this computer can prove it owns. A cloud listing alone never adds a workspace.
export async function discover(
  state: Pick<State, 'labels'>,
  fleet: FleetReader = () => monitor({ action: 'list' })
): Promise<Found> {
  const at = Date.now()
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
      createdAt: entry.createdAt,
      guest: () => guest((script) => guestCommand(name, workspace, script)),
      place: place(entry)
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
      // The name kept beside the machine is renewed at every resume, so it is the newest one.
      const named =
        vm.label ?? state.labels[workspace] ?? known?.label ?? 'Workspace ' + workspace.slice(-6)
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
        createdAt: known?.createdAt,
        guest: () =>
          guest((script) =>
            luxor({ provider: 'luxor', instance: instanceId }, workspace).command(script)
          ),
        place: { kind: 'luxor', instance: instanceId }
      })
    }
  }
  for (const found of [...candidates.values(), ...excluded]) found.label = shown(found)
  return { candidates: [...candidates.values()], excluded, partial, at }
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
