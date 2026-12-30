import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { basename } from 'node:path'
import { scheduleSync } from '../access/owner/schedule'
import { Fault } from '../errors'
import { git } from '../seed-plan'
import { manifest } from './config'
import { contained, container, dockerTarget, here, there } from './docker'
import { luxor, luxorTarget } from './luxor'
import { execute, ssh, withSeed, word, type Command, type Provider } from './provider'
import { inventory, locked, lookup, remove, save, type Entry, type Target } from './registry'
import { host, type PortableRequest, type Up } from './schema'
import { bareMetal, sshTarget } from './ssh'

export const providers = [
  { provider: 'docker', pause: true, charges: false },
  { provider: 'ssh', pause: true, charges: false },
  { provider: 'luxor', pause: true, charges: true }
]

function backend({ target, workspaceId }: Entry, size?: string): Provider {
  switch (target.provider) {
    case 'docker':
      return container(here, target, workspaceId)
    case 'ssh':
      return contained(target)
        ? container(there(target.host), target, workspaceId)
        : bareMetal(target, workspaceId)
    case 'luxor':
      return luxor(target, workspaceId, size)
  }
}

function summary({ name, workspaceId, target, state, createdAt }: Entry) {
  return { name, workspaceId, provider: target.provider, state, createdAt }
}

export function projectRoot() {
  const cwd = realpathSync(process.cwd())
  try {
    const path = realpathSync(git(cwd, 'rev-parse', '--show-toplevel'))
    git(path, 'rev-parse', '--verify', 'HEAD^{commit}')
    return path
  } catch {
    throw new Error('Use a Git checkout with at least one commit.')
  }
}
export function defaultName() {
  return basename(projectRoot())
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^-/, '_')
    .slice(0, 128)
}
function charges(approved?: boolean) {
  if (!approved) throw new Fault('charges_required')
}
async function prepare(r: Up): Promise<Target> {
  switch (r.provider) {
    case 'ssh':
      return sshTarget(r.host)
    case 'luxor':
      charges(r.acceptCharges)
      return luxorTarget()
    default:
      return { provider: 'docker', ...dockerTarget() }
  }
}

async function up(r: Up) {
  const project = projectRoot()
  if (r.trust && r.ignoreConfig) throw new Error('Choose --trust or --ignore-config.')
  if ((r.provider === 'ssh') !== !!r.host) throw new Error('Use --provider ssh with --host HOST.')
  if (r.provider !== 'luxor' && (r.size || r.acceptCharges))
    throw new Error('Only Luxor accepts --size and --accept-charges.')
  const existing = lookup(r.name)
  if (existing) {
    if (
      existing.project !== project ||
      (r.provider && existing.target.provider !== r.provider) ||
      (r.host && existing.target.provider === 'ssh' && existing.target.host !== r.host)
    )
      throw new Error('Workspace name already in use. Choose another --name.')
    if (existing.state === 'creating' || existing.state === 'setting-up')
      throw new Fault('incomplete')
    return summary(existing)
  }
  if (process.platform === 'win32')
    throw new Error('Use Linux, macOS or WSL to provision workspaces.')
  if (realpathSync(process.cwd()) !== project)
    throw new Error('Run nodia up at the Git project root.')
  const spec = r.ignoreConfig
    ? { version: 1 as const }
    : manifest(project, r.provider ?? 'docker', !!r.trust)
  const entry: Entry = {
    version: 1,
    workspaceId: 'ws-' + randomBytes(12).toString('hex'),
    project,
    name: r.name,
    createdAt: Date.now(),
    state: 'creating',
    target: await prepare(r)
  }
  const provider = backend(entry, r.size)
  await withSeed(entry, provider, spec, () => save(entry))
  if (spec.setup?.length) {
    entry.state = 'setting-up'
    save(entry)
    for (const [index, script] of spec.setup.entries()) {
      try {
        execute(await provider.command(script), { timeout: 600000 })
      } catch {
        throw new Error(
          'Setup step ' +
            (index + 1) +
            ' failed. Use nodia run to inspect the workspace or destroy it before recreating.'
        )
      }
    }
  }
  entry.state = 'running'
  save(entry)
  return summary(entry)
}

export function selected(name: string, expected?: string) {
  const entry = lookup(name)
  if (!entry) throw new Error('No registered workspace. Run nodia ls.')
  if (expected !== undefined && entry.workspaceId !== expected) throw new Fault('stale_instance')
  return entry
}

export async function portable(request: PortableRequest) {
  if (request.method === 'providers.list') return providers
  if (request.method === 'portable.list') return inventory().map(summary)
  try {
    return await act(request)
  } finally {
    // Also after a failure. A resume that could not put the ports out again has started the
    // workspace all the same, and phones would go on seeing it paused.
    scheduleSync()
  }
}

async function act(request: PortableRequest) {
  if (!('name' in request)) throw new Fault('invalid_request')
  return locked(request.name, async () => {
    if (request.method === 'portable.up') return up(request)
    const entry = selected(request.name, request.expected)
    const provider = backend(entry)
    if (request.method === 'portable.destroy') {
      await provider.destroy()
      remove(entry)
      return null
    }
    if (entry.state === 'creating' || entry.state === 'setting-up') throw new Fault('incomplete')
    if (!provider.pause || !provider.resume)
      throw new Error(
        'This workspace runs without a container and cannot pause. Destroy it and run nodia up again for one that can.'
      )
    if (request.method === 'portable.pause') {
      await provider.pause()
      entry.state = 'paused'
    } else {
      if (entry.target.provider === 'luxor') charges(request.acceptCharges)
      await provider.resume()
      entry.state = 'running'
    }
    save(entry)
    // That it runs is on record now. Whether its ports are out again is a matter of its own.
    if (request.method === 'portable.resume') await provider.published?.()
    return summary(entry)
  })
}

// Builds one noninteractive command that checks first that the workspace is ours. Nothing here
// waits for a machine: the check travels with the command, and the lock is gone before either runs.
export function guestCommand(name: string, expected: string, script: string) {
  return locked(name, async () => backend(selected(name, expected)).command(script))
}

// Runs on the machine that holds the workspace's container, after the same identity check.
export function hostCommand(name: string, expected: string, script: string) {
  return locked(name, async () => {
    const provider = backend(selected(name, expected))
    return (provider.host ?? provider.command)(script)
  })
}

// Runs on a machine by its SSH name alone. A container that is gone cannot be asked for its
// machine any more, and what was set up beside it still has to be taken away.
export function machineCommand(machine: string, script: string): Command {
  if (!host.safeParse(machine).success)
    throw new Error('Pass --host with a trusted SSH alias or user@host.')
  return ssh(machine, script)
}

// The loopback port a new container reserves for phone access, checked against what is published.
// It answers within `limit` milliseconds, and within ten seconds at most.
export async function accessPort(name: string, expected: string, limit?: number) {
  const provider = await locked(name, async () => backend(selected(name, expected)))
  return provider.port?.(limit)
}

export async function runInteractive(
  named: string | undefined,
  script: (workspace: string, quote: (word: string) => string) => string
) {
  const name = named ?? defaultName()
  const cmd = await locked(name, async () => {
    const entry = selected(name)
    if (!named && entry.project !== projectRoot())
      throw new Error('This name belongs to another project. Use --name to select it explicitly.')
    return backend(entry).command(script(entry.workspaceId, word), true)
  })
  return execute(cmd, { interactive: true }).code
}

export async function run(name: string, expected: string, script?: string) {
  const cmd = await locked(name, async () => {
    const entry = selected(name, expected)
    if (entry.state === 'creating') throw new Fault('incomplete')
    return backend(entry).command(script)
  })
  return execute(cmd, { interactive: true }).code
}
