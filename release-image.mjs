import { LuxorSandbox } from '@tenkicloud/sandbox'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { recipe } from './image-recipe.mjs'
export { recipe }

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
    for (let i = 0; i < plan.assets.length; i += 2) {
      const batch = await Promise.allSettled(
        plan.assets.slice(i, i + 2).map((a) => backend.uploadFile(handle, a.path, a.remote))
      )
      if (batch.some((r) => r.status === 'rejected')) throw new Error('Image asset upload failed')
    }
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
  const extra = JSON.parse(process.env.NODIA_IMAGE_STEPS ?? '[]')
  const plan = recipe(plugin, modules, extra)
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
