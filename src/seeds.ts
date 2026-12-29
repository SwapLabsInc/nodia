import { LuxorSandbox, SnapshotNotFoundError, type Session } from '@tenkicloud/sandbox'
import { spawn, execFileSync } from 'node:child_process'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { recipe } from '../image-recipe.mjs'
import { credentials } from './auth'
import { runGuest } from './guest'
import { exclusive } from './policy'
import { ensureRuntime, hubState, snapshotId } from './runtime'
import { capacity, release, report } from './launch'
import { isNodiaName } from './hub'
import { atomic, authorized, readChoice, repository, type Launch } from './acceleration'
import {
  depsChanged,
  git,
  gitEnv,
  plainRepo,
  project,
  seedRoot,
  trackedBranch,
  type Seed
} from './seed-plan'

declare const NODIA_IMAGE_STEPS: { name: string; command: string }[]
type Repo = ReturnType<typeof project>
const modules = join(homedir(), '.nodia', 'runtime', 'node_modules')
const ttl = 7 * 86400000

async function upload(s: Session, path: string, remote: string) {
  const stream = createReadStream(path)
  try {
    await s.writeFileStream(remote, Readable.toWeb(stream))
  } finally {
    stream.destroy()
  }
}

// A personal AgentBox base can contain plugins and settings. Start clean instead.
async function installAgentBox(s: Session) {
  const plugin = await import(
    pathToFileURL(join(modules, '@luxorai/agentbox-provider/dist/index.js')).href
  )
  const plan = recipe(plugin, modules, NODIA_IMAGE_STEPS)
  for (const a of plan.assets) await upload(s, a.path, a.remote)
  for (const step of plan.steps) {
    report('Installing ' + step.name)
    const result = await s.exec(['bash', '-c', step.command], {
      privileged: Boolean(step.root),
      timeoutMs: step.timeoutMs ?? 300000
    })
    if (result.exitCode !== 0 || result.status !== 'SUCCEEDED')
      throw new Error('Could not install ' + step.name)
  }
}

export function pack(repo: Repo, commit: string, stage: string) {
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

export const unpack = `
test ! -L /workspace
sudo -n install -d -o tenki -g "$(id -gn)" /workspace
cd /workspace
test ! -e .git
tar --no-same-owner -xf /tmp/nodia-seed.tar
rm /tmp/nodia-seed.tar
git config core.ignorecase false
git config core.precomposeunicode false
test "$(git rev-parse HEAD)" = "$1"
git remote add origin "$2"
git reset --hard "$1"
git update-ref "refs/remotes/origin/$3" "$1"`

const dependencies = `
cd /workspace
test -f package.json
test ! -e node_modules
if test -f pnpm-lock.yaml; then
  if command -v pnpm >/dev/null; then
    pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
  else
    corepack pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
  fi
elif test -f package-lock.json; then
  npm ci --ignore-scripts --no-audit --no-fund
else
  exit 1
fi
test -z "$(git status --porcelain)"`

async function build(
  client: LuxorSandbox,
  repo: Repo,
  base: string,
  deps: boolean,
  stage: string,
  signal: AbortSignal,
  created: (id: string) => void,
  job?: Automatic
) {
  const commit = git(repo.path, 'rev-parse', 'HEAD')
  const tracking = trackedBranch(repo.path, commit)
  if (!tracking || !plainRepo(repo.path) || !repo.github || repo.github.includes('..'))
    throw new Error('Use a pushed GitHub checkout without LFS or submodules.')
  const file = pack(repo, commit, stage)
  const { workspaceId } = await client.getBaseImageDefaults()
  const image = release && release.snapshotId === base ? release.ref : undefined
  if (!workspaceId) throw new Error('Could not verify workspace')
  if (image && (await client.resolveRegistryRef(image)).snapshotId !== base)
    throw new Error('Release mismatch')
  const name = 'nodia-seed-' + repo.key.slice(0, 16)
  report('Starting a temporary private repository builder')
  signal.throwIfAborted()
  if (job) {
    validate(job, repo)
    if (workspaceId !== job.launch.workspace || job.launch.commit !== commit)
      throw new Error('Builder workspace changed')
    // Creation is billable and has no idempotency key. A crash must not cause an automatic retry.
    writeFileSync(repo.file + '.attempt', String(Date.now()), { flag: 'wx', mode: 0o600 })
  }
  const s = await client
    .create({
      workspaceId,
      name,
      ...(image ? { image } : { fromBaseImage: 'v1' }),
      cpuCores: 2,
      memoryMb: 4096,
      diskSizeGb: 20,
      maxDurationMs: 2700000,
      allowInbound: false,
      allowOutbound: true,
      disableTailnet: true,
      disableStorageDefaults: true,
      waitReady: false
    })
    .catch(async (error) => {
      if (error?.session) await error.session.close()
      throw error
    })
  let id: string
  const cancel = () => {
    void s.close().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  const expires = Date.now() + ttl
  try {
    signal.throwIfAborted()
    if (s.workspaceId !== workspaceId) throw new Error('Wrong builder workspace')
    await s.waitReady(240000, signal)
    if (!image) await installAgentBox(s)
    if (job) validate(job, repo)
    await upload(s, file, '/tmp/nodia-seed.tar')
    await runGuest(
      s,
      unpack,
      [commit, 'https://github.com/' + repo.github + '.git', tracking],
      180000
    )
    if (deps) {
      report('Installing dependencies with lifecycle scripts disabled')
      await runGuest(s, dependencies, [], 600000)
    }
    signal.throwIfAborted()
    if (job) validate(job, repo)
    const snap = await client.createSnapshotAsync(s.id, { name, expiresAt: new Date(expires) })
    id = snap.id
    created(id)
    await client.waitSnapshotReady(id, 600000, signal)
  } finally {
    signal.removeEventListener('abort', cancel)
    await s.close()
  }
  const verified = await client.waitForSnapshotDurable(id, 600000, signal)
  if (
    verified.id !== id ||
    verified.workspaceId !== workspaceId ||
    verified.sessionId !== s.id ||
    verified.state !== 'READY' ||
    verified.hasRuntimeSecrets ||
    !verified.expiresAt ||
    verified.expiresAt.getTime() <= Date.now() ||
    verified.expiresAt.getTime() > expires + 60000
  )
    throw new Error('Could not verify private snapshot or expiry. Check Luxor.')
  return {
    id,
    workspace: workspaceId,
    builder: s.id,
    commit,
    base,
    dependencies: deps,
    expires: verified.expiresAt.getTime()
  }
}

type Automatic = {
  launch: Launch
  marker: string
  sandboxId: string
  currentAccount: () => boolean
}
function validate(job: Automatic, repo: Repo) {
  const { launch, marker, sandboxId } = job
  const state = JSON.parse(readFileSync(join(dirname(marker), 'state.json'), 'utf8'))
  if (
    !authorized(launch) ||
    !job.currentAccount() ||
    !repeatLaunch(launch, sandboxId) ||
    state.sandboxId !== sandboxId ||
    snapshotId() !== launch.base ||
    repository(process.cwd(), launch.workspace).key !== repo.key ||
    repo.key !== launch.key ||
    git(repo.path, 'rev-parse', 'HEAD') !== launch.commit
  )
    throw new Error('Acceleration request changed')
}

function repeatLaunch(launch: Launch, sandboxId: string) {
  const first = join(seedRoot, launch.key + '.first')
  if (!existsSync(first)) return false
  const prior = JSON.parse(readFileSync(first, 'utf8'))
  return typeof prior === 'string' && prior.length > 0 && prior !== sandboxId
}

export function schedule(name: string, launch: Launch, sandboxId: string) {
  try {
    const first = join(seedRoot, launch.key + '.first')
    if (!existsSync(first)) {
      try {
        writeFileSync(first, JSON.stringify(sandboxId), { flag: 'wx', mode: 0o600 })
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    if (!repeatLaunch(launch, sandboxId)) return
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(ORCA_|GIT_|NODE_OPTIONS|NODE_PATH|LUXOR_SANDBOX_GATEWAY_URL|TENKI_SANDBOX_GATEWAY_URL)/.test(
            key
          )
      )
    )
    const worker = spawn(process.execPath, [process.argv[1], 'maintain-cache', name, sandboxId], {
      env,
      stdio: 'ignore',
      detached: true,
      windowsHide: true
    })
    worker.on('error', () => {}).unref()
  } catch {
    /* Maintenance cannot roll back a successful launch. */
  }
}

export async function maintain(name: string, expected: string) {
  if (!isNodiaName(name)) throw new Error('Invalid workspace')
  const dir = join(homedir(), '.nodia', name)
  const marker = join(dir, 'seed-enabled')
  const launch: Launch = JSON.parse(readFileSync(marker, 'utf8'))
  const { sandboxId } = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  if (
    !sandboxId ||
    sandboxId !== expected ||
    !authorized(launch) ||
    !repeatLaunch(launch, sandboxId)
  )
    return
  const key = credentials()
  await cache(['prepare', '--accept-charges'], {
    launch,
    marker,
    sandboxId,
    currentAccount: () => credentials() === key
  })
}

async function remoteSeed(client: LuxorSandbox, repo: Repo, seed: Seed) {
  try {
    const snapshot = await client.getSnapshot(seed.id)
    if (
      snapshot.id !== seed.id ||
      snapshot.workspaceId !== seed.workspace ||
      snapshot.sessionId !== seed.builder ||
      snapshot.name !== 'nodia-seed-' + repo.key.slice(0, 16)
    )
      throw new Error('Unexpected snapshot owner')
    return snapshot
  } catch (error) {
    if (!(error instanceof SnapshotNotFoundError)) throw error
  }
}

async function discard(client: LuxorSandbox, repo: Repo, seed: Seed) {
  const snapshot = await remoteSeed(client, repo, seed)
  if (snapshot && snapshot.state !== 'DELETED') await client.deleteSnapshot(seed.id)
  rmSync(repo.file)
}

async function updateCache(
  client: LuxorSandbox,
  repo: Repo,
  job: Automatic,
  seed: Seed | undefined
) {
  validate(job, repo)
  const { launch, marker } = job
  const defaults = await client.getBaseImageDefaults()
  if (defaults.workspaceId !== launch.workspace) return false
  if (seed) {
    if (seed.workspace !== launch.workspace) return false
    if (existsSync(marker + '.used') && readFileSync(marker + '.used', 'utf8') === seed.id) {
      const previous = await remoteSeed(client, repo, seed)
      if (!previous || previous.state !== 'READY' || previous.hasRuntimeSecrets) return false
      validate(job, repo)
      const expires = Date.now() + ttl
      const next = await client.updateSnapshot(seed.id, { expiresAt: new Date(expires) })
      if (
        next.id === seed.id &&
        next.workspaceId === seed.workspace &&
        next.sessionId === seed.builder &&
        next.expiresAt &&
        next.expiresAt.getTime() <= expires + 60000 &&
        next.expiresAt.getTime() > Date.now()
      ) {
        validate(job, repo)
        atomic(repo.file, { ...seed, expires: next.expiresAt.getTime() })
      }
      return false
    }
    // Missing a hit (e.g. transient lookup failure) is not authorization to replace a healthy cache.
    if (
      seed.base === launch.base &&
      seed.expires > Date.now() + 120000 &&
      (!seed.dependencies || !launch.trusted || !depsChanged(repo.path, seed.commit, launch.commit))
    )
      return false
    validate(job, repo)
    await discard(client, repo, seed)
    if (seed.expires <= Date.now()) {
      atomic(repo.file + '.first', job.sandboxId)
      return false
    }
  }
  if (existsSync(repo.file + '.attempt') || existsSync(project(repo.path).file)) return false
  return capacity(await client.getUsage(), true).includes('small')
}

function dependencyLock(repo: Repo, commit: string) {
  const files = git(
    repo.path,
    'ls-tree',
    '--name-only',
    commit,
    '--',
    'package.json',
    'pnpm-lock.yaml',
    'package-lock.json'
  ).split('\n')
  return (
    files.includes('package.json') &&
    (files.includes('pnpm-lock.yaml') || files.includes('package-lock.json'))
  )
}

export async function cache(args: string[], job?: Automatic) {
  const choice = readChoice()
  const local = project(process.cwd())
  const repo = job
    ? repository(process.cwd(), job.launch.workspace)
    : choice && local.github && !existsSync(local.file)
      ? repository(process.cwd(), choice.workspace)
      : local
  const action = args.join(' ')
  if (
    ![
      'status',
      'remove',
      'enable-cloud --accept-proxy',
      'disable-cloud',
      'prepare --accept-charges',
      'prepare --accept-charges --dependencies'
    ].includes(action)
  )
    throw new Error(
      'Choose status, prepare --accept-charges [--dependencies], remove, enable-cloud --accept-proxy or disable-cloud.'
    )
  mkdirSync(seedRoot, { recursive: true, mode: 0o700 })
  await exclusive(repo.file, async () => {
    const cloud = local.file + '.cloud'
    const seed: Seed | undefined = existsSync(repo.file)
      ? JSON.parse(readFileSync(repo.file, 'utf8'))
      : undefined
    if (action === 'status') {
      console.log(
        JSON.stringify({
          cloud: !existsSync(local.denyCloud) && (choice?.enabled ?? existsSync(cloud)),
          cache: seed ?? null,
          attempted: existsSync(repo.file + '.attempt')
        })
      )
      return
    }
    if (action === 'disable-cloud') {
      atomic(local.denyCloud, true)
      return rmSync(cloud, { force: true })
    }
    if (action === 'remove') {
      rmSync(repo.file + '.first', { force: true })
      if (!seed) return
    }
    if (action !== 'remove') {
      if ((await hubState()) !== 'managed') throw new Error('Start the managed Nodia hub first.')
      if (!job) ensureRuntime()
    }
    if (action.startsWith('enable-cloud')) {
      if (choice && !choice.enabled)
        throw new Error('Enable acceleration for the Luxor workspace first.')
      if (!repo.github || repo.github.includes('..')) throw new Error('Use a GitHub origin.')
      const c = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
      try {
        const { workspaceId } = await c.getBaseImageDefaults()
        if (!workspaceId) throw new Error('Workspace unavailable')
        if (choice && choice.workspace !== workspaceId)
          throw new Error('Review the new Luxor workspace first.')
        writeFileSync(cloud, workspaceId, { mode: 0o600 })
        rmSync(local.denyCloud, { force: true })
      } finally {
        c.close()
      }
      return
    }
    const client = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
    let pending: string | undefined
    const abort = new AbortController()
    const cancel = () => abort.abort()
    const deadline = setTimeout(cancel, 45 * 60_000)
    deadline.unref()
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    const stage = mkdtempSync(join(seedRoot, 'build-'))
    try {
      if (action === 'remove' && seed) return await discard(client, repo, seed)
      if (job) {
        if (!(await updateCache(client, repo, job, seed))) return
      } else if (seed && seed.expires > Date.now())
        throw new Error('Remove the current cache before building a replacement.')
      const base = snapshotId()
      if (!base) throw new Error('Prepare the workspace base first.')
      const value = await build(
        client,
        repo,
        base,
        job
          ? job.launch.trusted && dependencyLock(repo, job.launch.commit)
          : args.includes('--dependencies'),
        stage,
        abort.signal,
        (id) => {
          pending = id
        },
        job
      )
      abort.signal.throwIfAborted()
      if (job) validate(job, repo)
      atomic(repo.file, value)
      pending = undefined
      rmSync(repo.file + '.attempt', { force: true })
      if (!job) console.log(JSON.stringify(value))
    } finally {
      clearTimeout(deadline)
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
      if (pending)
        await client
          .deleteSnapshot(pending)
          .catch(() => report('Check Luxor for unfinished snapshot ' + pending))
      client.close()
      rmSync(stage, { recursive: true, force: true })
    }
  })
}
