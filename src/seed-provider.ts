import {
  InjectionCredentialInput,
  InvalidArgumentError,
  PermissionDeniedError,
  SnapshotNotFoundError,
  type CreateOptions,
  type LuxorSandbox,
  type Session
} from '@tenkicloud/sandbox'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { authorized, repository, type Launch } from './acceleration'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitEnv, planSeed } from './seed-plan'

type Plan = NonNullable<ReturnType<typeof planSeed>>
const chosen = new WeakMap<Session, Plan & { automatic?: Launch; marker?: string }>()

// Loaded only in the private AgentBox worker. Never serialize the credential into a job.
function githubCredential(repo: string) {
  const env = { ...gitEnv(), GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' }
  function read(cmd: string, args: string[], input?: string) {
    const result = spawnSync(cmd, args, {
      env,
      cwd: homedir(),
      input,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore']
    })
    return result.status === 0 ? result.stdout.trim() : ''
  }
  const fields = read(
    'git',
    ['-c', 'credential.interactive=false', 'credential', 'fill'],
    'protocol=https\nhost=github.com\npath=' + repo + '.git\n\n'
  )
  const token =
    /^password=(.+)$/m.exec(fields)?.[1] ||
    read('gh', ['auth', 'token', '--hostname', 'github.com'])
  if (!token || /\s/.test(token)) return
  const basic = Buffer.from('x-access-token:' + token).toString('base64')
  return new InjectionCredentialInput(
    'NODIA_GIT',
    Buffer.from(basic),
    [
      ['GET', 'info/refs'],
      ['POST', 'git-upload-pack']
    ].map(([method, path]) => ({
      origin: 'https://github.com',
      methods: [method],
      pathPrefix: '/' + repo + '.git/' + path,
      header: 'Authorization'
    }))
  )
}

export async function createSeeded(
  client: LuxorSandbox,
  req: { name: string; nodiaRepo?: string; snapshot?: string },
  base: string,
  options: CreateOptions
) {
  let plan
  let automatic: Launch | undefined
  const marker = join(homedir(), '.nodia', req.name, 'seed-enabled')
  if (
    !req.snapshot &&
    req.nodiaRepo &&
    /^nodia-[0-9a-f]{24}$/.test(req.name) &&
    existsSync(marker)
  ) {
    try {
      const data = readFileSync(marker, 'utf8')
      if (data === '1') plan = planSeed(req.nodiaRepo, base)
      else {
        const launch: Launch = JSON.parse(data)
        const repo = repository(req.nodiaRepo, launch.workspace)
        if (launch.base === base && launch.key === repo.key && authorized(launch)) {
          automatic = launch
          plan = planSeed(req.nodiaRepo, base, { repo, ...launch })
        }
      }
    } catch {
      /* No eligible checkout. */
    }
  }
  if (plan?.kind === 'cache') {
    const { seed } = plan
    const [defaults, snapshot] = await Promise.all([
      client.getBaseImageDefaults(options.workspaceId).catch(() => undefined),
      client.getSnapshot(seed.id).catch(() => undefined)
    ])
    if (
      defaults?.workspaceId === seed.workspace &&
      snapshot?.id === seed.id &&
      snapshot.state === 'READY' &&
      snapshot.expiresAt &&
      snapshot.expiresAt.getTime() > Date.now() + 120000 &&
      snapshot.workspaceId === seed.workspace &&
      snapshot.sessionId === seed.builder &&
      !snapshot.hasRuntimeSecrets &&
      (!automatic || authorized(automatic))
    ) {
      try {
        const session = await client.create({
          ...options,
          workspaceId: seed.workspace,
          image: undefined,
          snapshotId: seed.id
        })
        if (session.workspaceId !== seed.workspace) {
          await session.close()
          throw new Error('Unexpected snapshot workspace')
        }
        chosen.set(session, { ...plan, automatic, marker })
        return session
      } catch (error) {
        if (!(error instanceof SnapshotNotFoundError)) throw error
      }
    }
  }
  if (
    plan?.kind === 'cloud' &&
    options.allowOutbound !== false &&
    options.env?.AGENTBOX_CREDENTIAL_SYNC !== '0' &&
    (!options.workspaceId || options.workspaceId === plan.workspace)
  ) {
    try {
      const { session } = await client.createWithInjectionCredentials([], options)
      chosen.set(session, { ...plan, automatic })
      return session
    } catch (error) {
      // Never retry an ambiguous create. These are explicit rejections before admission.
      const unsupported =
        error instanceof Error &&
        !('session' in error) &&
        error.cause &&
        typeof error.cause === 'object' &&
        'code' in error.cause &&
        (error.cause.code === 12 || error.cause.code === 9)
      if (error instanceof Error && 'session' in error) {
        const session = error.session
        if (
          session &&
          typeof session === 'object' &&
          'close' in session &&
          typeof session.close === 'function'
        )
          await session.close()
        throw error
      }
      if (!(
        error instanceof PermissionDeniedError ||
        error instanceof InvalidArgumentError ||
        unsupported
      ))
        throw error
    }
  }
  return client.create(options)
}

const fetchRepo = `set -euo pipefail
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
git -c credential.helper= -c http.followRedirects=false -c http.version=HTTP/1.1 \
  -c 'http.extraHeader=Authorization: Basic secrets://NODIA_GIT' \
  clone --quiet --no-checkout --depth=100 --single-branch --no-tags --branch "$2" "https://github.com/$1.git" "$stage/repo"
test "$(git -C "$stage/repo" rev-parse HEAD)" = "$3"
test ! -L /workspace
sudo -n install -d -o tenki -g "$(id -gn)" /workspace
test ! -e /workspace/.git
mv "$stage/repo/.git" /workspace/.git`

export async function finishSeed(session: Session) {
  const plan = chosen.get(session)
  chosen.delete(session)
  if (!plan) return
  if (plan.kind === 'cloud') {
    if (session.workspaceId !== plan.workspace || session.networkMode === 'RESTRICTED') return
    if (existsSync(plan.denyCloud) || (plan.automatic && !authorized(plan.automatic))) return
    const credential = githubCredential(plan.github)
    if (
      !credential ||
      existsSync(plan.denyCloud) ||
      (plan.automatic && !authorized(plan.automatic))
    )
      return
    let revision: number | undefined
    try {
      const grant = await session.setInjectionCredential(credential, 0)
      revision = grant.revision
      const result = await session.exec(
        ['bash', '-c', fetchRepo, 'nodia', plan.github, plan.branch, plan.commit],
        { timeoutMs: 18000 }
      )
      if (result.exitCode !== 0 || result.status !== 'SUCCEEDED') return
    } finally {
      if (revision === undefined) throw new Error('Could not confirm Git credential installation')
      const removed = await session.revokeInjectionCredential('NODIA_GIT', revision)
      if (!removed.revoked) throw new Error('Could not confirm Git credential removal')
    }
  }
  if (plan.kind === 'cache' && plan.automatic && plan.marker) {
    try {
      writeFileSync(plan.marker + '.used', plan.seed.id, { mode: 0o600, flag: 'wx' })
    } catch {
      /* Keep the original expiry. */
    }
  }
  return { commit: plan.commit, branch: plan.branch }
}
