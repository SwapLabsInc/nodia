import { cloudGitModule, cloudModule, launcherCode } from './git-hub'
import { Fault } from './errors'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentHome } from './auth'
import { idleMs } from './policy'
import { localHub } from './hub'

const root = join(homedir(), '.nodia')
const runtime = join(root, 'runtime')
const modules = join(runtime, 'node_modules')
const cli = join(modules, '@madarco/agentbox/bin/agentbox.js')
const plugin = join(modules, '@luxorai/agentbox-provider')
const launcher = join(runtime, 'local-hub.mjs')
const cloud = {
  LUXOR_BASE_URL: 'https://api.luxor.ai',
  LUXOR_GATEWAY_ADDRESS: '',
  AGENTBOX_HUB_BIN: launcher
}
const marker = join(root, 'hub.pid')
const relayMarker = join(root, 'git-relay.pid')

export function snapshotId(): string | undefined {
  const path = join(agentHome, 'tenki-prepared.json')
  if (!existsSync(path)) return
  const record = JSON.parse(readFileSync(path, 'utf8'))
  if (
    record?.schema !== 2 ||
    typeof record.base?.snapshotId !== 'string' ||
    !record.base.snapshotId
  ) {
    throw new Fault('hub', 'Invalid AgentBox snapshot record.')
  }
  return record.base.snapshotId
}

function livePid() {
  const path = join(agentHome, 'hub.pid')
  if (!existsSync(path)) return
  const pid = Number(readFileSync(path, 'utf8'))
  if (Number.isSafeInteger(pid) && pid > 1) {
    try {
      process.kill(pid, 0)
      return pid
    } catch {
      return
    }
  }
}

export function needsRelayUpdate() {
  const pid = livePid()
  return Boolean(
    pid && (!existsSync(relayMarker) || readFileSync(relayMarker, 'utf8') !== String(pid))
  )
}

// `limitMs` is how long the service is given to answer before it counts as not answering.
export async function hubState(limitMs = 3000) {
  const pid = livePid()
  try {
    await localHub().doctor(AbortSignal.timeout(limitMs))
    const owned = pid && existsSync(marker) && readFileSync(marker, 'utf8') === String(pid)
    return owned ? 'managed' : 'external'
  } catch {
    return pid ? 'unavailable' : 'stopped'
  }
}

export function supportsAgentBox(version: string) {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number)
  return major > 22 || (major === 22 && minor >= 15)
}

function agentBoxNode() {
  if (supportsAgentBox(process.versions.node)) return process.execPath
  // GUI launches can inherit an older nvm default. Limit fallback to this user's nvm installations.
  const versions = join(homedir(), '.nvm', 'versions', 'node')
  if (existsSync(versions)) {
    const candidates = readdirSync(versions)
      .filter((version) => /^v\d+\.\d+\.\d+$/.test(version) && supportsAgentBox(version))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    for (const version of candidates) {
      const binary = join(versions, version, 'bin', 'node')
      const check = spawnSync(binary, ['--version'], { env: {}, timeout: 2000, encoding: 'utf8' })
      if (check.status === 0 && check.stdout.trim() === version) return binary
    }
  }
  throw new Fault('node_version')
}

function run(
  node: string,
  code: 'install' | 'provider' | 'hub',
  args: string[],
  error: string,
  timeout: number,
  extra?: NodeJS.ProcessEnv
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: dirname(node) + ':' + process.env.PATH
  }
  for (const name of Object.keys(env)) {
    if (/^(LUXOR_|TENKI_|NODE_OPTIONS|NODE_PATH|AGENTBOX_HUB_)/.test(name)) delete env[name]
  }
  // Hub startup prints its bearer URL. Never relay child output to a client or log.
  const result = spawnSync(code === 'install' ? 'npm' : node, args, {
    cwd: runtime,
    env: { ...env, ...extra },
    timeout,
    stdio: 'ignore'
  })
  if (result.status !== 0) throw new Fault(code, error)
}

function installed(pkg: string, version: string) {
  const path = join(modules, pkg, 'package.json')
  return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).version === version
}

// Provider 0.3.1 requires the tenki account. Its BASE_IMAGE option selects a registry
// ref. Default builds need v1 and prebuilt boxes must use image instead of snapshotId.
declare const NODIA_SEED_MODULE: string
const sdkFolder = join(modules, '@madarco/agentbox-provider-sdk/dist')
function privateFile(path: string, content: string) {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return
  const tmp = path + '.' + randomUUID()
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function pinBuilderBase() {
  const entry = join(plugin, 'dist', 'index.js')
  const source = readFileSync(entry, 'utf8')
  const original = '...baseImage ? { image: baseImage } : {},'
  const pinned = '...baseImage ? { image: baseImage } : { fromBaseImage: "v1" },'
  const restore = 'name: safeName(req.name),\n        snapshotId,'
  const lookup = 'const snapshotId = req.snapshot ?? readPreparedState().base?.snapshotId;'
  const withRegistry = `const nodiaBase = req.snapshot === undefined ? readPreparedState().base : undefined;
    const snapshotId = req.snapshot ?? nodiaBase?.snapshotId;`
  const registry = `name: safeName(req.name),
        ...(nodiaBase?.nodiaRegistry
          ? { image: nodiaBase.nodiaRegistry } : { snapshotId }),`
  const create = '() => client.create({\n        name: safeName(req.name),'
  const seeded = '() => createSeeded(client,req,snapshotId,{\n        name: safeName(req.name),'
  const ready = '      await session.waitReady(PROVISION_TIMEOUT_MS);'
  const finish = ready + '\n      session.nodiaSeed = await finishSeed(session);'
  const handle = 'return { sandboxId: session.id };'
  const extended = 'return { sandboxId: session.id, nodiaSeed: session.nodiaSeed };'
  const header = 'import {createSeeded,finishSeed} from "./nodia-seed.mjs";\n'
  const sdkImport = 'from "../../../@madarco/agentbox-provider-sdk/dist/nodia-sdk.js"'
  const upstream = source
    .replace(header, '')
    .replace(sdkImport, 'from "@madarco/agentbox-provider-sdk"')
    .replace(seeded, create)
    .replace(finish, ready)
    .replace(extended, handle)
    .replace(pinned, original)
    .replace(registry, restore)
    .replace(withRegistry, lookup)
  if (
    createHash('sha256').update(upstream).digest('hex') !==
    '0a0fc2a4852ba534862109153d91bd97b3f51eea305384accc121c13861485f2'
  ) {
    throw new Fault('provider', 'Unexpected Luxor provider build. Check the Nodia runtime.')
  }
  const sdk = readFileSync(join(sdkFolder, 'index.js'), 'utf8')
  if (
    createHash('sha256').update(sdk).digest('hex') !==
    '1463509adad7c2c2de67d42d7e7cdfaed8ff18ee0a615de793652d8cd6a33a73'
  )
    throw new Fault('provider', 'Unexpected AgentBox provider SDK. Check the Nodia runtime.')
  // Keep upstream delta replay, host transfer and agent registration intact.
  privateFile(
    join(sdkFolder, 'nodia-sdk.js'),
    sdk
      .replace(
        'async function readOriginUrl(hostRepo) {',
        'async function readOriginUrl(hostRepo) { const url = await originFromGit(hostRepo); if (url && (/^https?:[/][/][^/]*@/i.test(url) || /[\\r\\n]/.test(url))) throw new Error("Use a credential-free Git origin"); return url; } async function originFromGit(hostRepo) {'
      )
      .replace(
        'return backend.provision({',
        'return backend.provision({ nodiaRepo: req.workspacePath,'
      )
      .replace(
        'overlay: Boolean(snapshotName),',
        'overlay: Boolean(snapshotName || handle.nodiaSeed),'
      )
      .replace(
        'resync = seedResult.resync &&',
        `if (handle.nodiaSeed) {
            const {commit,branch}=handle.nodiaSeed;
            const checked = await backend.exec(handle,bashScript('set -e; cd /workspace; test "$(git rev-parse HEAD)" = '+quoteShellArgv([commit])+'; git update-ref '+quoteShellArgv(['refs/remotes/origin/'+branch,commit])));
            if (checked.exitCode !== 0) throw new Error("Could not verify Git tracking ref");
          }
          resync = seedResult.resync &&`
      )
  )
  privateFile(join(plugin, 'dist', 'nodia-seed.mjs'), NODIA_SEED_MODULE)
  privateFile(
    entry,
    header +
      upstream
        .replace('from "@madarco/agentbox-provider-sdk"', sdkImport)
        .replace(original, pinned)
        .replace(restore, registry)
        .replace(lookup, withRegistry)
        .replace(create, seeded)
        .replace(ready, finish)
        .replace(handle, extended)
  )
}

function install(node: string) {
  mkdirSync(runtime, { recursive: true, mode: 0o700 })
  if (
    !installed('@madarco/agentbox-provider-sdk', '4.14.0') ||
    !installed('@madarco/agentbox', '0.38.0') ||
    !installed('@luxorai/agentbox-provider', '0.3.1') ||
    !installed('@tenkicloud/sandbox', '1.15.0')
  ) {
    run(
      node,
      'install',
      [
        'install',
        '--prefix',
        runtime,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--save-exact',
        '@madarco/agentbox@0.38.0',
        '@madarco/agentbox-provider-sdk@4.14.0',
        '@luxorai/agentbox-provider@0.3.1',
        '@tenkicloud/sandbox@1.15.0'
      ],
      'Could not install AgentBox. Check npm and network access, then retry.',
      300000
    )
  }
  pinBuilderBase()
  const upstream = join(modules, '@madarco/agentbox/runtime/hub/apps/hub', cloudModule)
  privateFile(join(runtime, 'nodia-cloud.js'), cloudGitModule(readFileSync(upstream, 'utf8')))
  privateFile(launcher, launcherCode)
}

export function ensureRuntime() {
  install(agentBoxNode())
}

export function startHub(key: string) {
  if (livePid())
    throw new Fault('hub', 'A hub is already running. Stop it before setting up Nodia.')
  const node = agentBoxNode()
  install(node)
  if (livePid()) throw new Fault('hub', 'AgentBox started during installation. Retry setup.')
  run(
    node,
    'provider',
    [cli, 'plugin', 'add', plugin, '--yes'],
    'Could not register the Luxor provider. Check AgentBox plugin conflicts.',
    30000
  )
  run(
    node,
    'hub',
    [cli, 'hub', 'start', '--local', '--no-open'],
    'Could not start the local AgentBox hub. Check its port and logs.',
    90000,
    { ...cloud, LUXOR_AUTH_TOKEN: key, AGENTBOX_LUXOR_TIMEOUT_MS: String(idleMs) }
  )
  const pid = livePid()
  if (!pid) throw new Fault('hub', 'AgentBox did not publish a running hub.')
  writeFileSync(marker, String(pid), { mode: 0o600 })
  privateFile(relayMarker, String(pid))
}

export async function stopManagedHub() {
  if ((await hubState()) !== 'managed')
    throw new Fault('hub', 'Only a Nodia-managed hub can be stopped here.')
  run(
    agentBoxNode(),
    'hub',
    [cli, '--hub', 'local', 'hub', 'stop'],
    'Could not stop the local hub.',
    30000
  )
  if (livePid()) throw new Fault('hub', 'Wait for AgentBox to stop and retry.')
  rmSync(marker, { force: true })
  rmSync(relayMarker, { force: true })
}
