import { LuxorSandbox } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Only the generic provider install plan is allowed here. prepareTenki also uploads host settings.
const agents = '@anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 opencode-ai@1.19.6'
export function recipe(plugin, modules) {
  const assets = plugin.PREPARE_ASSETS.map(({ shared }) => {
    if (!/^[\w.-]+$/.test(shared)) throw new Error('Invalid asset')
    const path = join(modules, '@madarco/agentbox/runtime/_shared', shared)
    return {
      path,
      remote: plugin.stagedAssetPath(shared),
      hash: createHash('sha256').update(readFileSync(path)).digest('hex')
    }
  })
  const steps = plugin
    .buildInstallPlan()
    .map((step) =>
      step.name !== 'coding-agents'
        ? step
        : { ...step, command: 'set -euo pipefail\nnpm install -g ' + agents }
    )
  const version = createHash('sha256')
    .update(JSON.stringify(['v1', assets.map((a) => [a.remote, a.hash]), steps]))
    .digest('hex')
    .slice(0, 16)
  return { assets, steps, tag: 'agentbox-038-' + version }
}

async function bake(client, backend, plan, owner) {
  const builder = await client.create({
    name: 'nodia-' + plan.tag,
    fromBaseImage: 'v1',
    cpuCores: 2,
    memoryMb: 4096,
    diskSizeGb: 20,
    maxDurationMs: 2700000,
    allowInbound: false,
    allowOutbound: true,
    disableTailnet: true,
    disableStorageDefaults: true,
    waitReady: true,
    waitTimeoutMs: 240000
  })
  try {
    if (builder.workspaceId !== owner) throw new Error('Wrong builder workspace')
    const handle = { sandboxId: builder.id }
    for (const asset of plan.assets) await backend.uploadFile(handle, asset.path, asset.remote)
    for (const step of plan.steps) {
      console.log('Installing', step.name)
      const result = await backend.exec(handle, step.command, {
        ...(step.root ? { user: 'root' } : {}),
        attemptTimeoutMs: step.timeoutMs ?? 300000,
        noRetry: true
      })
      if (result.exitCode !== 0) throw new Error('Image install step failed')
    }
    const snapshot = await client.createSnapshotAndWait(builder.id, { name: 'nodia-' + plan.tag })
    if (
      snapshot.sessionId !== builder.id ||
      snapshot.workspaceId !== owner ||
      snapshot.hasRuntimeSecrets
    )
      throw new Error('Unexpected release snapshot')
    return snapshot.id
  } finally {
    await builder.close()
  }
}

export async function publish(client, backend, plan, namespace, visibility) {
  if (
    !/^[a-z0-9][a-z0-9-]*$/.test(namespace) ||
    !['private', 'shared', 'public'].includes(visibility)
  )
    throw new Error('Invalid release image configuration')
  const { workspaceId: owner } = await client.getBaseImageDefaults()
  if (!owner) throw new Error('Missing publishing workspace')
  const name = 'nodia-base'
  const base = namespace + '/' + name
  const tag = base + ':' + plan.tag
  const page = await client.listRegistryImages({
    workspace: namespace,
    nameSubstring: name,
    pageSize: 100
  })
  if (page.nextCursor) throw new Error('Ambiguous registry inventory')
  const found = page.images.find((i) => i.name === name)
  if (
    found &&
    (found.kind !== 'snapshot' || found.workspaceId !== owner || found.visibility !== visibility)
  )
    throw new Error('Incompatible registry image')
  let snapshotId = found?.tags.find((t) => t.tag === plan.tag)?.snapshotId
  let ref
  if (!snapshotId) {
    const previous = (await client.listSnapshots()).filter(
      (s) =>
        s.name === 'nodia-' + plan.tag &&
        s.workspaceId === owner &&
        !['DELETED', 'FAILED'].includes(s.state)
    )
    if (previous.length)
      throw new Error('Unpublished snapshot already exists. Review it before retrying.')
    snapshotId = await bake(client, backend, plan, owner)
    const ready = await client.waitForSnapshotDurable(snapshotId, 600000)
    if (
      ready.state !== 'READY' ||
      ready.workspaceId !== owner ||
      ready.id !== snapshotId ||
      ready.hasRuntimeSecrets
    )
      throw new Error('Release image unavailable')
    const result = await client.publishRegistryImage({
      image: tag,
      fromSnapshotId: snapshotId,
      visibility
    })
    if (result.snapshotId !== snapshotId) throw new Error('Publication mismatch')
    ref = result.digestRef
  } else {
    // SDK 1.15 strips digestRef from its mapped resolve result.
    const reply = await client.rpcClient.resolveRegistryRef({ ref: tag })
    ref = reply.resolved?.digestRef
  }
  const resolved = await client.resolveRegistryRef(tag)
  if (!ref?.startsWith(base + '@') || !/^sha256:[a-f0-9]{64}$/.test(ref.slice(base.length + 1)))
    throw new Error('Missing immutable registry digest')
  const pinned = await client.resolveRegistryRef(ref)
  if (
    !pinned.imageId ||
    pinned.imageId !== resolved.imageId ||
    [pinned, resolved].some(
      (r) =>
        r.kind !== 'snapshot' ||
        r.snapshotId !== snapshotId ||
        r.owningWorkspaceId !== owner ||
        r.visibility !== visibility
    )
  )
    throw new Error('Release image verification failed')
  return { ref, owner, imageId: pinned.imageId, snapshotId }
}

async function main() {
  const modules = resolve(process.argv[2], 'node_modules')
  const plugin = await import(
    pathToFileURL(join(modules, '@luxorai/agentbox-provider/dist/index.js'))
  )
  const plan = recipe(plugin, modules)
  if (!process.env.LUXOR_AUTH_TOKEN) throw new Error('Missing publisher credential')
  const client = new LuxorSandbox({
    authToken: process.env.LUXOR_AUTH_TOKEN,
    baseUrl: 'https://api.luxor.ai'
  })
  try {
    const image = await publish(
      client,
      plugin.tenkiBackend,
      plan,
      process.env.NODIA_IMAGE_NAMESPACE,
      process.env.NODIA_IMAGE_VISIBILITY
    )
    writeFileSync(process.argv[3], JSON.stringify(image), { flag: 'wx' })
    console.log('Verified release image', plan.tag)
  } finally {
    client.close()
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch((error) => {
    console.error('Release image failed:', error.name)
    process.exitCode = 1
  })
