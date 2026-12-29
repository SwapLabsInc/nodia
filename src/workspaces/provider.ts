import { spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, gitEnv, pack } from '../seed-plan'
import type { Manifest } from './config'
import type { Entry, Target } from './registry'

export type Handle<P extends Target['provider']> = Extract<Target, { provider: P }>
export type Command = { program: 'docker' | 'ssh'; args: string[]; luxorProxy?: boolean }
export type Provider = {
  seed: 'git' | 'managed'
  create: (manifest: Manifest, seed?: number) => Promise<void>
  // `tty` gives a script the terminal that a plain shell gets.
  command: (script?: string, tty?: boolean) => Promise<Command>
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

export function execute(
  { program, args, luxorProxy }: Command,
  options: { interactive?: boolean; input?: number; timeout?: number } = {}
) {
  const env: NodeJS.ProcessEnv = gitEnv()
  if (luxorProxy) {
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(LUXOR|TENKI)_(AUTH_TOKEN|API_TOKEN|API_KEY)$/.test(key)) env[key] = value
    }
  }
  delete env.DOCKER_CONTEXT
  delete env.DOCKER_HOST
  const r = spawnSync(program, args, {
    encoding: 'utf8',
    env,
    stdio: options.interactive ? 'inherit' : [options.input ?? 'ignore', 'pipe', 'pipe'],
    timeout: options.interactive ? undefined : (options.timeout ?? 120000),
    maxBuffer: 1024 * 1024
  })
  if (r.error)
    throw new Error(
      program + ' failed to start or timed out. Check the installation and connection.'
    )
  if (options.interactive) return { code: r.status ?? 1, text: '' }
  if (r.status !== 0)
    throw new Error(
      program +
        ' failed (exit ' +
        (r.status ?? r.signal) +
        '). Check connectivity, permissions and workspace ownership.'
    )
  return { code: 0, text: r.stdout.trim() }
}

export function word(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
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
