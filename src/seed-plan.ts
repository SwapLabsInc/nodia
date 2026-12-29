import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function gitEnv() {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(GIT_|LUXOR_|TENKI_|AGENTBOX_)/.test(key))
    ),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0'
  }
}
export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: gitEnv()
  }).trim()
}

export const seedRoot = join(homedir(), '.nodia', 'seeds')
export function checkRemote(path: string) {
  // AgentBox copies Git's expanded origin URL, including any insteadOf substitutions.
  let origin
  try {
    origin = git(path, 'remote', 'get-url', 'origin')
  } catch {
    return
  }
  if (/^https?:\/\/[^/]*@/i.test(origin) || /[\r\n]/.test(origin))
    throw new Error(
      'Move the embedded Git credential into the host credential helper before provisioning.'
    )
}
export function hasSeedProfile(root: string) {
  if (!existsSync(seedRoot)) return false
  try {
    const { file } = project(root)
    return existsSync(file) || existsSync(file + '.cloud')
  } catch {
    return false
  }
}
export function project(root: string) {
  const path = realpathSync(root)
  checkRemote(path)
  if (realpathSync(git(path, 'rev-parse', '--show-toplevel')) !== path)
    throw new Error('Run from the Git root')
  const origin = git(path, 'config', '--get', 'remote.origin.url')
  if (!origin || /[\r\n]/.test(origin) || /^https?:\/\/[^/]*@/i.test(origin))
    throw new Error('Use a credential-free Git remote')
  const github =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      origin
    )?.[1]
  const key = createHash('sha256')
    .update(JSON.stringify([path, origin]))
    .digest('hex')
  return {
    path,
    github,
    key,
    file: join(seedRoot, key),
    denyCloud: join(seedRoot, key + '.no-cloud')
  }
}

export type Seed = {
  id: string
  workspace: string
  builder: string
  commit: string
  base: string
  dependencies: boolean
  expires: number
}
export function plainRepo(path: string) {
  if (git(path, 'ls-files', '--', '.gitmodules')) return false
  const result = spawnSync(
    'git',
    [
      '-C',
      path,
      'grep',
      '--threads=1',
      '-qiE',
      'filter[[:space:]]*=[[:space:]]*lfs',
      'HEAD',
      '--',
      '.gitattributes',
      '**/.gitattributes'
    ],
    { timeout: 8000, stdio: 'ignore', env: gitEnv() }
  )
  return result.status === 1
}
export function depsChanged(path: string, commit: string, target: string) {
  return Boolean(
    git(
      path,
      'diff',
      '--name-only',
      commit,
      target,
      '--',
      '*package.json',
      '*lock*.json',
      '*lock*.yaml',
      '*.npmrc',
      '*pnpm-workspace.yaml',
      '*pnpmfile*',
      '*patches/*'
    )
  )
}
export function trackedBranch(path: string, commit: string) {
  const refs = git(
    path,
    'for-each-ref',
    '--format=%(refname)',
    '--points-at',
    commit,
    'refs/remotes/origin/'
  ).split('\n')
  const first = git(path, 'for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD')
  const ref = first || refs.find((r) => r !== 'refs/remotes/origin/HEAD')
  if (
    ref &&
    refs.includes(ref) &&
    /^refs\/remotes\/origin\/[a-zA-Z0-9_][a-zA-Z0-9._/-]*$/.test(ref)
  )
    return ref.slice('refs/remotes/origin/'.length)
}
export function planSeed(
  path: string,
  base: string,
  automatic?: {
    repo: ReturnType<typeof project>
    workspace: string
    trusted: boolean
    commit: string
  }
) {
  if (!existsSync(seedRoot)) return
  const repo = automatic?.repo ?? project(path)
  if (!automatic && !existsSync(repo.file) && !existsSync(repo.file + '.cloud')) return
  const commit = git(path, 'rev-parse', 'HEAD')
  if (
    (automatic && automatic.commit !== commit) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    git(path, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')
  )
    return
  if (!plainRepo(path)) return
  const branch = trackedBranch(path, commit)
  if (!branch) return
  if (existsSync(repo.file)) {
    const seed: Seed = JSON.parse(readFileSync(repo.file, 'utf8'))
    if (
      (!automatic ||
        (seed.workspace === automatic.workspace && (!seed.dependencies || automatic.trusted))) &&
      seed.base === base &&
      seed.expires > Date.now() + 120000 &&
      /^[a-f0-9]{40}$/.test(seed.commit) &&
      (!seed.dependencies || !depsChanged(path, seed.commit, commit))
    ) {
      try {
        git(path, 'merge-base', '--is-ancestor', seed.commit, commit)
        return { kind: 'cache' as const, seed, commit, branch }
      } catch {
        /* A rewritten branch needs a fresh checkout. */
      }
    }
  }
  if (
    repo.github &&
    !repo.github.includes('..') &&
    !existsSync(repo.denyCloud) &&
    (automatic || existsSync(repo.file + '.cloud'))
  ) {
    const workspace = automatic?.workspace ?? readFileSync(repo.file + '.cloud', 'utf8').trim()
    if (workspace)
      return {
        kind: 'cloud' as const,
        github: repo.github,
        commit,
        branch,
        workspace,
        denyCloud: repo.denyCloud
      }
  }
}

export function pack(repo: { path: string }, commit: string, stage: string) {
  const env = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const run = (cmd: string, args: string[]) =>
    execFileSync(cmd, args, { env, cwd: stage, stdio: 'ignore', timeout: 120000 })
  run('git', ['init', '--template='])
  run('git', ['symbolic-ref', 'HEAD', 'refs/heads/nodia-base'])
  run('git', [
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    '--depth=100',
    '--',
    repo.path,
    commit
  ])
  run('git', ['update-ref', 'HEAD', commit])
  const file = join(stage, 'seed.tar')
  run('tar', [
    '-cf',
    file,
    '.git/HEAD',
    '.git/config',
    '.git/refs',
    '.git/objects',
    ...(existsSync(join(stage, '.git/shallow')) ? ['.git/shallow'] : [])
  ])
  return file
}
