import { LuxorSandbox, SnapshotNotFoundError, type Session } from '@tenkicloud/sandbox'
import { execFileSync } from 'node:child_process'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { recipe } from '../image-recipe.mjs'
import { credentials } from './auth'
import { runGuest } from './guest'
import { exclusive } from './policy'
import { ensureRuntime, hubState, snapshotId } from './runtime'
import { release, report } from './launch'
import { git, gitEnv, plainRepo, project, seedRoot, trackedBranch, type Seed } from './seed-plan'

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
  created: (id: string) => void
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
  const s = await client.create({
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
    verified.expiresAt.getTime() > expires + 60000
  )
    throw new Error('Could not verify private snapshot or expiry. Check Luxor.')
  return { id, workspace: workspaceId, builder: s.id, commit, base, dependencies: deps, expires }
}

export async function cache(args: string[]) {
  const repo = project(process.cwd())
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
    const cloud = repo.file + '.cloud'
    const seed: Seed | undefined = existsSync(repo.file)
      ? JSON.parse(readFileSync(repo.file, 'utf8'))
      : undefined
    if (action === 'status') {
      console.log(JSON.stringify({ cloud: existsSync(cloud), cache: seed ?? null }))
      return
    }
    if (action === 'disable-cloud') return rmSync(cloud, { force: true })
    if (action === 'remove' && !seed) return
    if (action !== 'remove') {
      if ((await hubState()) !== 'managed') throw new Error('Start the managed Nodia hub first.')
      ensureRuntime()
    }
    if (action.startsWith('enable-cloud')) {
      if (!repo.github || repo.github.includes('..')) throw new Error('Use a GitHub origin.')
      const c = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
      try {
        const { workspaceId } = await c.getBaseImageDefaults()
        if (!workspaceId) throw new Error('Workspace unavailable')
        writeFileSync(cloud, workspaceId, { mode: 0o600 })
      } finally {
        c.close()
      }
      return
    }
    const client = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
    let pending: string | undefined
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.once('SIGINT', cancel)
    process.once('SIGTERM', cancel)
    const stage = mkdtempSync(join(seedRoot, 'build-'))
    try {
      if (action === 'remove' && seed) {
        try {
          const snapshot = await client.getSnapshot(seed.id)
          if (
            snapshot.workspaceId !== seed.workspace ||
            snapshot.sessionId !== seed.builder ||
            snapshot.name !== 'nodia-seed-' + repo.key.slice(0, 16)
          )
            throw new Error('Unexpected snapshot owner')
          if (snapshot.state !== 'DELETED') await client.deleteSnapshot(seed.id)
        } catch (error) {
          if (!(error instanceof SnapshotNotFoundError)) throw error
        }
        rmSync(repo.file)
        return
      }
      if (seed && seed.expires > Date.now())
        throw new Error('Remove the current cache before building a replacement.')
      const base = snapshotId()
      if (!base) throw new Error('Prepare the workspace base first.')
      const value = await build(
        client,
        repo,
        base,
        args.includes('--dependencies'),
        stage,
        abort.signal,
        (id) => {
          pending = id
        }
      )
      abort.signal.throwIfAborted()
      const tmp = join(stage, 'record')
      writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
      renameSync(tmp, repo.file)
      pending = undefined
      console.log(JSON.stringify(value))
    } finally {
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
