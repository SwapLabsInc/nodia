import { setTimeout as delay } from 'node:timers/promises'
import {
  LuxorSandbox,
  PermissionDeniedError,
  RegistryImageNotFoundError,
  SnapshotNotFoundError,
  type Snapshot,
  type WorkspaceUsageLimit
} from '@tenkicloud/sandbox'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agentHome, readCredential } from './auth'
import { Fault } from './errors'
import { exclusive, defaultSize, sizes } from './policy'
import { hubState, startHub, snapshotId, ensureRuntime, stopManagedHub, needsRelayUpdate } from './runtime'
import { acceleration, setChoice } from './acceleration'
import { localHub } from './hub'

type Release = { ref: string; owner: string; imageId: string; snapshotId: string }
declare const NODIA_RELEASE_IMAGE: Release | null
export const release = typeof NODIA_RELEASE_IMAGE === 'undefined' ? null : NODIA_RELEASE_IMAGE
const record = join(agentHome, 'tenki-prepared.json')
const root = join(homedir(), '.nodia')
const gib = 2 ** 30

export function capacity(usage: WorkspaceUsageLimit[], build: boolean) {
  return sizes
    .filter(({ cpu, memoryGb }) =>
      usage.every(({ key, current, max, unit }) => {
        if (max === undefined) return true
        if (!Number.isFinite(current) || !Number.isFinite(max) || current < 0 || max < 0)
          return false
        switch (key) {
          case 'max_concurrent_jobs':
            return unit === 'count' && current < max
          case 'max_concurrent_vcpus':
            return unit === 'count' && current + cpu <= max
          case 'max_concurrent_memory':
            return unit === 'bytes' && current + memoryGb * gib <= max
          case 'storage':
            return !build || (unit === 'bytes' && current < max)
          default:
            return true
        }
      })
    )
    .map((s) => s.id)
}

function usable(s: Snapshot, workspace: string) {
  return (
    s.workspaceId === workspace &&
    s.state === 'READY' &&
    (!s.expiresAt || s.expiresAt.getTime() > Date.now())
  )
}

export async function registryStatus(client: LuxorSandbox, local: string) {
  const ref = JSON.parse(readFileSync(record, 'utf8')).base.nodiaRegistry
  if (!ref) return undefined
  if (!release || typeof ref !== 'string') throw new Fault('image')
  if (ref !== release.ref) return 'missing'
  const resolved = await client.resolveRegistryRef(release.ref)
  if (
    resolved.kind !== 'snapshot' ||
    resolved.owningWorkspaceId !== release.owner ||
    resolved.imageId !== release.imageId ||
    resolved.snapshotId !== release.snapshotId
  )
    throw new Fault('image')
  if (local !== release.snapshotId) throw new Fault('image')
  return 'ready'
}

async function imageFor(client: LuxorSandbox, workspace: string, managed: boolean) {
  const local = snapshotId()
  const registry = local && JSON.parse(readFileSync(record, 'utf8')).base.nodiaRegistry
  if (local && !registry) {
    try {
      const s = await client.getSnapshot(local)
      if (s.id === local && usable(s, workspace))
        return { kind: 'local', id: local, builder: s.sessionId } as const
      if (!['FAILED', 'DELETED'].includes(s.state)) throw new Fault('image')
    } catch (error) {
      if (!(error instanceof SnapshotNotFoundError)) throw error
    }
  }
  if (release && managed) {
    try {
      const resolved = await client.resolveRegistryRef(release.ref)
      if (
        resolved.kind !== 'snapshot' ||
        resolved.owningWorkspaceId !== release.owner ||
        resolved.imageId !== release.imageId ||
        resolved.snapshotId !== release.snapshotId
      )
        throw new Fault('image')
      return { kind: 'prebuilt', id: release.snapshotId, ref: release.ref } as const
    } catch (error) {
      if (!(error instanceof RegistryImageNotFoundError || error instanceof PermissionDeniedError))
        throw error
    }
  }
  if (registry) throw new Fault('image')
  const candidates = (await client.listSnapshots()).filter(
    (s) =>
      usable(s, workspace) &&
      s.type === 'USER' &&
      !s.hasRuntimeSecrets &&
      s.baseImageId === 'sandbox' &&
      /^agentbox-base-\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}$/.test(s.name)
  )
  const candidate = candidates.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
  if (candidate) {
    const builder = await client.get(candidate.sessionId)
    try {
      if (
        builder.workspaceId !== workspace ||
        builder.name !== 'agentbox-prepare' ||
        builder.metadata?.['agentbox.role'] !== 'prepare'
      )
        throw new Fault('image')
      return {
        kind: 'recover',
        id: candidate.id,
        builder: candidate.sessionId,
        createdAt: candidate.createdAt.toISOString()
      } as const
    } finally {
      builder.release()
    }
  }
  return { kind: 'build' } as const
}

export async function planLaunch(key: string, hub: Awaited<ReturnType<typeof hubState>>) {
  const client = new LuxorSandbox({ authToken: key, baseUrl: 'https://api.luxor.ai' })
  const deadline = setTimeout(() => client.close(), 15000)
  try {
    const [base, usage, sessions] = await Promise.all([
      client.getBaseImageDefaults(),
      client.getUsage(),
      client.list().catch(() => undefined)
    ])
    if (!base.workspaceId) throw new Fault('key')
    const restricted = sessions?.some((s) => s.networkMode === 'RESTRICTED')
    sessions?.forEach((s) => s.release())
    const image = await imageFor(client, base.workspaceId, hub !== 'external')
    const builder =
      !sessions?.length && image.builder
        ? await client.get(image.builder).catch(() => undefined)
        : undefined
    const restrictedBuilder = builder?.networkMode === 'RESTRICTED'
    builder?.release()
    const network =
      restrictedBuilder || restricted || base.warnings.some((w) => w.code === 'RESTRICTED_NETWORK')
        ? 'restricted'
        : sessions?.some((s) => s.networkMode === 'FULL')
          ? 'observed'
          : 'unknown'
    const build = image.kind === 'build'
    const available = capacity(usage, build)
    const issue =
      build && !base.availableBaseImageVersions.includes('v1')
        ? 'base'
        : !available.length
          ? 'quota'
          : undefined
    const install = hub === 'stopped'
    const relayUpdate = hub === 'managed' && needsRelayUpdate()
    const approval = createHash('sha256')
      .update(JSON.stringify([base.workspaceId, image, hub, network, relayUpdate]))
      .digest('hex')
    return {
      approval,
      relayUpdate,
      accessScope: createHash('sha256').update(base.workspaceId).digest('hex'),
      image,
      network,
      available,
      install,
      issue,
      acceleration: hub === 'external' ? undefined : acceleration(base.workspaceId)
    }
  } finally {
    clearTimeout(deadline)
    client.close()
  }
}

export async function updateRelay(approval: string) {
  return exclusive(join(root, 'setup'), async () => {
    const { key } = readCredential()
    if (!key || await hubState() !== 'managed') throw new Fault('hub')
    const plan = await planLaunch(key, 'managed')
    if (!plan.relayUpdate || plan.approval !== approval || readCredential().key !== key)
      throw new Fault('plan_changed')
    if (await localHub().preparation()) throw new Fault('busy')
    ensureRuntime()
    await stopManagedHub()
    startHub(key)
    await localHub().doctor()
  })
}

export async function configureAcceleration(revision: string, enabled: boolean) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return exclusive(join(root, 'setup'), async () => {
    const { key } = readCredential()
    if (!key) throw new Fault('key')
    const client = new LuxorSandbox({ authToken: key, baseUrl: 'https://api.luxor.ai' })
    const deadline = setTimeout(() => client.close(), 15000)
    try {
      const { workspaceId } = await client.getBaseImageDefaults()
      if (
        !workspaceId ||
        readCredential().key !== key ||
        acceleration(workspaceId).revision !== revision
      )
        throw new Fault('plan_changed')
      setChoice(workspaceId, enabled)
    } finally {
      clearTimeout(deadline)
      client.close()
    }
  })
}
function adopt(
  image: Extract<Awaited<ReturnType<typeof imageFor>>, { kind: 'prebuilt' | 'recover' }>
) {
  const base = {
    snapshotId: image.id,
    snapshotName: image.id,
    cliVersion: '0.38.0',
    createdAt: image.kind === 'recover' ? image.createdAt : new Date().toISOString(),
    ...(image.kind === 'prebuilt' ? { nodiaRegistry: image.ref } : {})
  }
  const tmp = record + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify({ schema: 2, base }), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, record)
  } finally {
    rmSync(tmp, { force: true })
  }
}

export const report = (stage: string) => console.error('nodia: ' + stage)

export async function prepareAndVerify(
  key: string,
  existing: string | undefined,
  progress: (stage: string) => void
) {
  const old = snapshotId()
  let failure: unknown
  try {
    await localHub().prepareImage(existing, progress)
  } catch (error) {
    failure = error
  }
  progress('Verifying the prepared image with Luxor')
  for (const wait of [0, 1000, 2500, 5000]) {
    if (wait) await delay(wait)
    const id = snapshotId()
    if (!id || (failure && id === old)) continue
    const verified = await planLaunch(key, await hubState()).catch(() => undefined)
    if (verified?.image.kind === 'local' && verified.image.id === id) return verified
  }
  throw failure ?? new Fault('image')
}

export async function launchSetup(approval: string, size = defaultSize) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return exclusive(join(root, 'setup'), async () => {
    report('Checking Luxor account, capacity and image')
    const { key, source } = readCredential()
    if (!key) throw new Fault('key')
    const hub = await hubState()
    if (hub === 'unavailable' || (hub === 'external' && source === 'keychain'))
      throw new Fault('hub')
    const plan = await planLaunch(key, hub)
    if (plan.relayUpdate) throw new Fault('hub', 'Restart the managed hub to update Git support.')
    if (plan.approval !== approval) throw new Fault('plan_changed')
    if (plan.issue === 'base') throw new Fault('base')
    if (!plan.available.includes(size)) throw new Fault('quota')
    if (plan.network === 'restricted')
      report('Luxor reports restricted networking. Git and agent connections may fail.')
    if (plan.install) {
      report('Installing AgentBox and starting the local hub')
      startHub(key)
    }
    if (hub !== 'external' && (await hubState()) !== 'managed') throw new Fault('hub')
    const agentbox = localHub()
    const job = await agentbox.preparation()
    if (job && plan.image.kind !== 'build') throw new Fault('pending')
    switch (plan.image.kind) {
      case 'local':
        report('Using the prepared image')
        break
      case 'prebuilt':
      case 'recover':
        report(
          plan.image.kind === 'recover' ? 'Restoring the selected image' : 'Using the release image'
        )
        if (plan.image.kind === 'prebuilt') ensureRuntime()
        adopt(plan.image)
        break
      case 'build':
        report(job ? 'Following the existing image build' : 'Preparing the base image')
        if (!job && hub !== 'external') ensureRuntime()
        if (!(await prepareAndVerify(key, job, report)).available.includes(size))
          throw new Fault('quota')
        break
    }
    const id = snapshotId()
    if (!id || (plan.image.kind !== 'build' && id !== plan.image.id)) throw new Fault('image')
    if (readCredential().key !== key) throw new Fault('plan_changed')
    report('Creating the workspace')
  })
}
