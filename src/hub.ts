import { Fault } from './errors'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new Error('Invalid or missing identifier')
  }
  return value
}

export function isNodiaName(name: unknown): name is string {
  return typeof name === 'string' && /^nodia-[a-f0-9]{24}$/.test(name)
}

function nodiaRows(rows: unknown) {
  if (!Array.isArray(rows)) {
    throw new Error('Invalid AgentBox inventory')
  }
  return rows.filter(
    (row): row is Record<string, unknown> & { name: string } =>
      (row?.provider === 'tenki' || row?.provider === 'luxor') && isNodiaName(row.name)
  )
}

class MissingBox extends Error {}

export function localHub() {
  const port = Number(process.env.AGENTBOX_RELAY_PORT ?? 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid AgentBox port')
  let token: string
  try {
    token = readFileSync(join(homedir(), '.agentbox/hub/token'), 'utf8').trim()
  } catch {
    throw new Fault('hub', 'Missing local AgentBox hub token')
  }
  if (!token) throw new Fault('hub', 'Missing local AgentBox hub token')

  async function api(path: string, body?: object, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(body && path.startsWith('/boxes/') ? 330000 : 150000)
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (!body && path.startsWith('/boxes/') && response.status === 404)
      throw new MissingBox('Box not found')
    if (!response.ok)
      throw new Fault(
        'hub',
        `AgentBox ${path} returned HTTP ${response.status}. Check the local hub.`
      )
    const result = await response.json()
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new Error('Malformed AgentBox response')
    return result as Record<string, unknown>
  }

  return {
    async doctor(signal?: AbortSignal) {
      const { providers } = await api('/providers', undefined, signal)
      if (
        !Array.isArray(providers) ||
        !providers.some(
          (p: { id: string; configured: boolean }) => p.id === 'tenki' && p.configured
        )
      ) {
        throw new Fault('hub', 'Configure the Luxor provider on the local AgentBox hub first')
      }
    },
    async inventory(signal?: AbortSignal) {
      const [{ boxes }, { jobs }] = await Promise.all([
        api('/boxes', undefined, signal),
        api('/jobs', undefined, signal)
      ])
      return {
        // The hub also includes synthetic job rows without a sandbox.
        boxes: nodiaRows(boxes)
          .filter((box) => box.sandboxId !== undefined)
          .map((box) => ({
            name: box.name,
            boxId: id(box.id),
            sandboxId: id(box.sandboxId)
          })),
        jobs: nodiaRows(jobs).map((job) => ({
          name: job.name,
          jobId: id(job.id),
          status: id(job.status),
          boxId: job.boxId === undefined ? undefined : id(job.boxId)
        }))
      }
    },
    async project(signal: AbortSignal) {
      const project = await api('/projects', { path: process.cwd() }, signal)
      if (
        typeof project.path !== 'string' ||
        realpathSync(project.path) !== realpathSync(process.cwd())
      )
        throw new Error('AgentBox resolved another project directory')
      return id(project.id)
    },
    async submit(projectId: string, name: string, signal: AbortSignal, size: string) {
      const job = await api(
        '/boxes',
        {
          projectId,
          name,
          provider: 'tenki',
          agent: 'none',
          foreground: true,
          opts: { persistent: false, carrySkip: true, vnc: false, size }
        },
        signal
      )
      return id(job.jobId)
    },
    async wait(jobId: string, signal: AbortSignal) {
      for (;;) {
        const job = await api('/jobs/' + id(jobId), undefined, signal)
        if (job.status === 'done') return id(job.boxId)
        if (
          typeof job.status !== 'string' ||
          !['queued', 'running'].includes(job.status) ||
          (job.login &&
            typeof job.login === 'object' &&
            'required' in job.login &&
            job.login.required)
        ) {
          throw new Error(
            `AgentBox job ${jobId} requires attention. Check the hub and Claude login.`
          )
        }
        await delay(1000, undefined, { signal })
      }
    },
    async cancel(jobId: string) {
      return api('/jobs/' + id(jobId) + '/cancel', {})
    },
    async exists(boxId: string) {
      try {
        await api('/boxes/' + id(boxId))
        return true
      } catch (error) {
        if (error instanceof MissingBox) return false
        throw error
      }
    },
    async box(boxId: string) {
      const box = await api('/boxes/' + id(boxId))
      if (box.id !== boxId || (box.provider !== 'tenki' && box.provider !== 'luxor'))
        throw new Error('Unexpected AgentBox identity')
      return id(box.sandboxId)
    },
    async action(boxId: string, action: 'pause' | 'resume' | 'destroy') {
      const result = await api('/boxes/' + id(boxId) + '/' + action, {})
      if (result.ok !== true) throw new Error(`AgentBox did not confirm ${action}`)
    }
  }
}
