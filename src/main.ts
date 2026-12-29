import { SessionNotFoundError } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { id, isNodiaName, localHub } from './hub'
import { arm, exclusive, readLease, resources, saveState } from './policy'
import { fleet } from './fleet'
import { prepare, proxy, withSession } from './ssh'
import { credentials } from './auth'
import { onboard } from './setup'
import { machineName, workspaceId, quote } from './identity'
import { Fault } from './errors'
import { rpc, type WorkspaceCommand } from './rpc'

const root = join(homedir(), '.nodia')
const usage = `nodia rpc (one v1 request on stdin)
nodia status [--json] | doctor | login tenki [--browser | --token-stdin] [--stop-hub] | logout tenki [--stop-hub]
nodia setup [--token-stdin] [--accept-plugin] [--prepare] [--json]
nodia create NAME [--size small|medium|large]
nodia ssh NAME | pause NAME | resume NAME | destroy NAME [--expect ID]
nodia fleet [--stdin] | attach MACHINE --expect ID`

async function main([mode, arg, ...options]: string[]) {
  if (!mode || mode === '--help') return console.log(usage)
  if (mode === 'rpc') return rpc(workspace, arg !== undefined)
  if (mode === 'fleet') {
    if (options.length || (arg && arg !== '--stdin')) throw new Error(usage)
    return fleet(arg === '--stdin')
  }
  if (mode === 'proxy') return proxy(id(arg))
  if (['status', 'setup', 'login', 'logout', 'doctor'].includes(mode)) {
    return onboard(mode, process.argv.slice(3))
  }
  if (!['create', 'pause', 'resume', 'destroy', 'ssh', 'attach'].includes(mode))
    throw new Error(usage)
  let expected: { boxId: string; sandboxId: string } | undefined
  let size = resources()
  if (mode === 'create' && options.length) {
    if (options.length !== 2 || options[0] !== '--size') throw new Error(usage)
    size = resources(options[1])
  } else if (options.length) {
    if (mode === 'create' || options.length !== 2 || options[0] !== '--expect')
      throw new Error(usage)
    const [box, sandbox, ...extra] = options[1].split('.')
    if (extra.length) throw new Error('Invalid workspace ID')
    expected = { boxId: id(box), sandboxId: id(sandbox) }
  }
  const name = mode === 'attach' ? arg : machineName(arg)
  if (!isNodiaName(name) || (mode === 'attach' && !expected)) throw new Error(usage)
  const result = await workspace({ mode, name, expected, size })
  if (result) console.log(JSON.stringify(result))
}

async function workspace({ mode, name, expected, size, operationId }: WorkspaceCommand) {
  const dir = join(root, name)
  const operation = join(dir, 'create-operation')
  const key = join(dir, 'identity')
  const state = join(dir, 'state.json')
  const prefix = [process.execPath, process.argv[1]]
    .map((path) => {
      if (path.includes('%')) throw new Error('Unsupported path in SSH proxy')
      return quote(path)
    })
    .join(' ')
  function target(sandboxId: string) {
    return {
      host:
        'nodia-' + createHash('sha256').update(sandboxId).digest('hex').slice(0, 24) + '.invalid',
      port: 22,
      user: 'tenki',
      identityFile: key,
      proxyCommand: `${prefix} proxy ${id(sandboxId)}`
    }
  }
  function ready(boxId: string, sandboxId: string) {
    return {
      workspaceId: workspaceId(name),
      id: boxId + '.' + sandboxId,
      instanceId: boxId + '.' + sandboxId,
      directory: '/workspace',
      ssh: target(sandboxId)
    }
  }
  const hub = localHub()
  if (mode === 'create' || mode === 'destroy') mkdirSync(root, { recursive: true, mode: 0o700 })
  if (mode === 'create') {
    return exclusive(dir, async () => {
      if (existsSync(dir))
        throw new Fault('pending', 'Workspace already exists. Check its inventory.')
      credentials()
      await hub.doctor()
      const abort = new AbortController()
      const cancel = () => abort.abort()
      process.once('SIGTERM', cancel)
      process.once('SIGINT', cancel)
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60 * 1000)])
      const projectId = await hub.project(signal)
      signal.throwIfAborted()
      mkdirSync(dir, { mode: 0o700 })
      const pendingAt = Date.now()
      if (operationId) writeFileSync(operation, operationId, { mode: 0o600, flag: 'wx' })
      saveState(dir, { pendingAt })
      let jobId: string | undefined
      let boxId: string | undefined
      try {
        jobId = await hub.submit(projectId, name, signal, size ?? resources())
        saveState(dir, { jobId, pendingAt })
        boxId = await hub.wait(jobId, signal)
        const sandboxId = await hub.box(boxId)
        await prepare(sandboxId, key, target(sandboxId).host, signal)
        signal.throwIfAborted()
        const lease = await withSession(sandboxId, (session) => arm(session, id(boxId)))
        signal.throwIfAborted()
        saveState(dir, lease)
        return ready(boxId, sandboxId)
      } catch (error) {
        if (!jobId)
          throw new Fault(
            'pending',
            `Submission status unknown. Check AgentBox for ${name} before retrying.`
          )
        else if (boxId) await hub.action(boxId, 'destroy')
        else await cancelJob(jobId)
        rmSync(dir, { recursive: true, force: true })
        throw error
      }
    })
  }

  async function cancelJob(jobId: string) {
    const job = await hub.cancel(jobId)
    if (job.boxId && !job.boxDestroyed) await hub.action(id(job.boxId), 'destroy')
    else if (
      typeof job.status !== 'string' ||
      !['done', 'failed', 'cancelled'].includes(job.status)
    )
      throw new Error('Job still running: ' + jobId)
  }

  async function act() {
    if (mode === 'destroy' && !existsSync(dir)) {
      if (expected && (await hub.exists(expected.boxId))) {
        throw new Error(
          'Missing local state. Check AgentBox before destroying box ' + expected.boxId
        )
      }
      return
    }
    if (
      mode === 'destroy' &&
      operationId &&
      (!existsSync(operation) || readFileSync(operation, 'utf8') !== operationId)
    )
      throw new Fault('stale_instance')
    const saved = JSON.parse(readFileSync(state, 'utf8'))
    if (saved.pendingAt && !saved.jobId)
      throw new Fault(
        'pending',
        `No job ID received. Check AgentBox and Luxor for ${name} before removing its local record.`
      )
    if (mode === 'destroy' && saved.jobId) {
      if (expected) throw new Error('Refusing to cancel a different provisioning job')
      await cancelJob(id(saved.jobId))
      return rmSync(dir, { recursive: true, force: true })
    }
    const boxId = id(saved.boxId)
    const sandboxId = id(saved.sandboxId)
    if (expected && (expected.boxId !== boxId || expected.sandboxId !== sandboxId))
      throw new Fault('stale_instance', 'Stale workspace ID')
    if (mode === 'destroy' && !(await hub.exists(boxId))) {
      try {
        const gone = await withSession(sandboxId, async (session) => session.state === 'TERMINATED')
        if (!gone)
          throw new Error('AgentBox lost this VM. Check Luxor before removing local state.')
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error
      }
      return rmSync(dir, { recursive: true, force: true })
    }
    if ((await hub.box(boxId)) !== sandboxId)
      throw new Fault('stale_instance', 'AgentBox sandbox changed')
    if (mode === 'connect') return ready(boxId, sandboxId)
    if (mode === 'ssh' || mode === 'attach') {
      execFileSync(
        'ssh',
        [
          '-i',
          key,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'ProxyCommand=' + target(sandboxId).proxyCommand,
          'tenki@' + target(sandboxId).host
        ],
        { stdio: 'inherit' }
      )
      return
    }
    if (mode === 'resume') {
      const old = readLease(dir, boxId, sandboxId)
      const paused = await withSession(sandboxId, async (session) => session.state === 'PAUSED')
      if (paused) await hub.action(boxId, 'resume')
      try {
        const lease = await withSession(sandboxId, (session) =>
          arm(session, boxId, paused ? undefined : old)
        )
        saveState(dir, lease)
      } catch (error) {
        if (paused) await hub.action(boxId, 'pause')
        throw error
      }
      return ready(boxId, sandboxId)
    }
    if (mode === 'destroy') {
      await hub.action(boxId, 'destroy')
      return rmSync(dir, { recursive: true, force: true })
    }
    await hub.action(boxId, 'pause')
  }
  if (mode === 'ssh' || mode === 'attach') return act()
  return exclusive(dir, act)
}

main(process.argv.slice(2)).catch((error) => {
  console.error('Nodia:', error.message)
  process.exitCode = 1
})
