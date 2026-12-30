import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, gitEnv, pack } from '../seed-plan'
import type { Manifest } from './config'
import type { Entry, Target } from './registry'

export type Handle<P extends Target['provider']> = Extract<Target, { provider: P }>
export type Command = {
  program: 'docker' | 'ssh' | '/bin/sh'
  args: string[]
  luxorProxy?: boolean
}
export type Provider = {
  seed: 'git' | 'managed'
  create: (manifest: Manifest, seed?: number) => Promise<void>
  // `tty` gives a script the terminal that a plain shell gets.
  command: (script?: string, tty?: boolean) => Promise<Command>
  // Runs on the machine that holds a container. Without a container the workspace is that machine.
  host?: (script: string) => Promise<Command>
  // The loopback port reserved for phone access, where the workspace has one. It answers within
  // `limit` milliseconds or a short limit of its own, whichever is less.
  port?: (limit?: number) => Promise<number | undefined>
  // After a resume: makes sure that the ports of a workspace that runs are out again.
  published?: () => Promise<void>
  pause?: () => Promise<void>
  resume?: () => Promise<void>
  destroy: () => Promise<void>
}

export async function withSeed(
  entry: Entry,
  provider: Provider,
  spec: Manifest,
  reserve: () => void
) {
  if (provider.seed === 'managed') {
    reserve()
    return provider.create(spec)
  }
  const path = entry.project
  const stage = mkdtempSync(join(tmpdir(), 'nodia-'))
  try {
    const fd = openSync(
      pack({ path }, git(path, 'rev-parse', '--verify', 'HEAD^{commit}'), stage),
      'r'
    )
    try {
      reserve()
      await provider.create(spec, fd)
    } finally {
      closeSync(fd)
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

// Materialize only the sanitized shallow Git data, never the host checkout.
export const checkout =
  'tar -xof - && git config core.ignorecase false && git -c core.hooksPath=/dev/null reset -q --hard HEAD'

export type Options = { interactive?: boolean; input?: number; timeout?: number }

function environment(luxorProxy?: boolean) {
  const env: NodeJS.ProcessEnv = gitEnv()
  if (luxorProxy) {
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(LUXOR|TENKI)_(AUTH_TOKEN|API_TOKEN|API_KEY)$/.test(key)) env[key] = value
    }
  }
  delete env.DOCKER_CONTEXT
  delete env.DOCKER_HOST
  return env
}

export type Outcome = {
  status: number | null
  signal?: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error
}

// The raw outcome, for the few callers that have to tell one failure from another.
export function attempt({ program, args, luxorProxy }: Command, options: Options = {}): Outcome {
  return spawnSync(program, args, {
    encoding: 'utf8',
    env: environment(luxorProxy),
    stdio: options.interactive ? 'inherit' : [options.input ?? 'ignore', 'pipe', 'pipe'],
    timeout: options.interactive ? undefined : (options.timeout ?? 120000),
    maxBuffer: 1024 * 1024
  })
}

// The same without holding up the process, for a reading that one machine may never answer. At the
// limit it gives up at once, whatever of the command is still running.
export function attempted({ program, args, luxorProxy }: Command, limit: number) {
  return new Promise<Outcome>((resolve) => {
    const child = spawn(program, args, {
      env: environment(luxorProxy),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    const settle = (status: number | null, error?: Error) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr, error })
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      settle(null, new Error('No answer in time'))
    }, limit)
    child.stdout.on('data', (chunk) => (stdout.length < 1024 * 1024 ? (stdout += chunk) : stdout))
    child.stderr.on('data', (chunk) => (stderr.length < 1024 * 1024 ? (stderr += chunk) : stderr))
    child.on('error', (error) => settle(null, error))
    child.on('close', (code) => settle(code))
  })
}

export function execute(command: Command, options: Options = {}) {
  return settled(command, attempt(command, options), options.interactive)
}

export function settled({ program }: Command, r: Outcome, interactive?: boolean) {
  if (r.error)
    throw new Error(
      program + ' failed to start or timed out. Check the installation and connection.'
    )
  if (interactive) return { code: r.status ?? 1, text: '' }
  if (r.status !== 0)
    throw new Error(
      program +
        ' failed (exit ' +
        (r.status ?? r.signal) +
        '). Check connectivity, permissions and workspace ownership.'
    )
  return { code: 0, text: r.stdout.trim() }
}

// Quotes and backslashes go between the quoted parts, where every shell reads them alike. A word
// is often quoted twice, and inside quotes a login shell such as fish gives a backslash a meaning.
export function word(value: string) {
  return "'" + value.replace(/['\\]/g, "'\\$&'") + "'"
}

export function ssh(
  host: string,
  script: string,
  interactive = false,
  extra: string[] = []
): Command {
  return {
    program: 'ssh',
    args: [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'RemoteCommand=none',
      '-o',
      'ControlPath=none',
      ...extra,
      interactive && process.stdin.isTTY ? '-tt' : '-T',
      '--',
      host,
      'exec /bin/sh -c ' + word(script)
    ]
  }
}
