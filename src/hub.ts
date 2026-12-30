import { Fault } from './errors'
import { openSync, closeSync, fstatSync, readSync, readFileSync, realpathSync } from 'node:fs'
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

function bakeStage(jobId: string) {
  try {
    const fd = openSync(join(homedir(), '.agentbox', 'logs', 'queue-' + id(jobId) + '.log'), 'r')
    try {
      const size = fstatSync(fd).size
      const buf = Buffer.alloc(Math.min(size, 16384))
      const bytes = readSync(fd, buf, 0, buf.length, size - buf.length)
      const tail = buf.toString('utf8', 0, bytes)
      if (tail.includes('prepare-tenki: snapshotting')) return 'Saving the base snapshot'
      if (tail.includes('prepare-tenki: baking ') || tail.includes('prepare-tenki: staging host'))
        return 'Applying agent configuration'
      const step = [...tail.matchAll(/prepare-tenki: \[(\d{1,2})\/10\]/g)].at(-1)?.[1]
      if (step) return 'Installing image components (' + step + '/10)'
      if (tail.includes('prepare-tenki: uploading')) return 'Uploading AgentBox runtime files'
    } finally {
      closeSync(fd)
    }
  } catch {
    /* Logs are optional. */
  }
  return 'Waiting for the image builder'
}

class MissingBox extends Error {}

// `limitMs` is for a caller that cannot wait as long as the hub may take. Each of its requests
// then gives up after that time at the latest.
export function localHub(limitMs = Infinity) {
  const port = Number(process.env.AGENTBOX_RELAY_PORT ?? 8787)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid AgentBox port')
  let token: string
  try {
    token = readFileSync(join(homedir(), '.agentbox/hub/token'), 'utf8').trim()
  } catch {
    throw new Fault('hub', 'Missing local AgentBox hub token')
  }
  if (!token) throw new Fault('hub', 'Missing local AgentBox hub token')

  async function api(path: string, body?: object, signal?: AbortSignal, remove = false) {
    const timeout = AbortSignal.timeout(
      Math.min(limitMs, body && path.startsWith('/boxes/') ? 330000 : 150000)
    )
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: remove ? 'DELETE' : body ? 'POST' : 'GET',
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
        `AgentBox ${path.split('?')[0]} returned HTTP ${response.status}. Check the local hub.`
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
    async preparation() {
      const { providers } = await api('/providers', undefined, AbortSignal.timeout(5000))
      const tenki = Array.isArray(providers) && providers.find((p) => p.id === 'tenki')
      if (!tenki?.configured) throw new Fault('hub')
      return tenki.jobId ? id(tenki.jobId) : undefined
    },
    async prepareImage(existing: string | undefined, progress: (s: string) => void) {
      const signal = AbortSignal.timeout(1800000)
      let last = ''
      try {
        const jobId = existing ?? id((await api('/providers/tenki/prepare', {}, signal)).jobId)
        let missed = 0
        for (;;) {
          const job = await api('/jobs/' + id(jobId), undefined, signal).catch(() => undefined)
          if (!job) {
            if (++missed > 4) throw new Fault('baking')
            await delay(2000, undefined, { signal })
            continue
          }
          missed = 0
          if (job.id !== jobId || job.provider !== 'tenki') throw new Fault('baking')
          if (job.status === 'done') return
          if (job.status === 'failed' || job.status === 'cancelled') {
            throw new Fault(
              typeof job.error === 'string' && /apt-packages|coding-agents/.test(job.error)
                ? 'packages'
                : 'image'
            )
          }
          if (job.status !== 'queued' && job.status !== 'running') throw new Fault('baking')
          const stage = job.status === 'queued' ? 'Image build queued' : bakeStage(jobId)
          if (stage !== last) progress(stage)
          last = stage
          await delay(2000, undefined, { signal })
        }
      } catch (error) {
        if (error instanceof Fault && error.code !== 'hub') throw error
        throw new Fault('baking')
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
    async project(signal: AbortSignal, path = process.cwd()) {
      const project = await api('/projects', { path }, signal)
      if (typeof project.path !== 'string' || realpathSync(project.path) !== realpathSync(path))
        throw new Error('AgentBox resolved another project directory')
      return id(project.id)
    },
    async gitAccess() {
      const data = await api('/settings/git-access', undefined, AbortSignal.timeout(10000))
      if (data.tokenRejected === true) return 'rejected' as const
      if (data.error) return 'unknown' as const
      if (data.mode === 'local')
        return typeof data.login === 'string' && data.login.trim()
          ? ('brokered' as const)
          : ('local' as const)
      if (data.mode === 'gh' && data.tokenPresent !== true) return 'rejected' as const
      if (data.mode === 'app' || data.mode === 'gh') return 'brokered' as const
      return 'unknown' as const
    },
    async renew(box: string, sandbox: string, agent: 'claude' | 'codex') {
      const [health, { accounts, storeError }] = await Promise.all([
        api('/health'),
        api('/accounts')
      ])
      if (health.version !== '0.38.0' || health.apiVersion !== 'v1') throw new Fault('login')
      if (
        storeError ||
        !Array.isArray(accounts) ||
        !accounts.some(
          (a) =>
            a?.agent === agent &&
            a.id === 'default' &&
            a.kind === 'login' &&
            a.hasSecret === true &&
            a.auth?.state === 'ok'
        )
      )
        throw new Fault('login')
      const record = await this.details(box)
      if (
        record.sandboxId !== sandbox ||
        record.state !== 'running' ||
        !Array.isArray(record.borrowedCredentials) ||
        !record.borrowedCredentials.includes(agent)
      )
        throw new Fault('login')
      const result = await api('/accounts/' + agent + '/default/renew', { boxIds: [id(box)] })
      if (result.pushed !== 1 || result.failed !== 0) throw new Fault('login')
    },
    async checkpoint(box: string, name: string, signal: AbortSignal) {
      const r = await api(
        '/boxes/' + id(box) + '/checkpoint',
        { name: id(name), replace: false, setDefault: false },
        signal
      )
      if (r.ok !== true || r.ref !== name || r.kind !== 'snapshot' || r.provider !== 'tenki')
        throw new Fault('checkpoint')
    },
    async checkpoints(project: string, signal: AbortSignal) {
      const { projects } = await api(
        '/checkpoints?' + new URLSearchParams({ project }),
        undefined,
        signal
      )
      if (!Array.isArray(projects)) throw new Fault('checkpoint')
      const items = projects.filter((p) => p?.projectRoot === project).flatMap((p) => p.items)
      return items.filter((i) => i?.provider === 'tenki' && i.kind === 'snapshot')
    },
    async removeCheckpoint(project: string, ref: string) {
      const result = await api(
        '/checkpoints?' + new URLSearchParams({ project, provider: 'tenki', ref: id(ref) }),
        undefined,
        undefined,
        true
      )
      if (result.ok !== true || !Array.isArray(result.removed) || !result.removed.includes('tenki'))
        throw new Fault('checkpoint')
    },
    async submit(
      projectId: string,
      name: string,
      signal: AbortSignal,
      size: string,
      options?: { snapshot?: string; borrowCredentials?: string[] }
    ) {
      const job = await api(
        '/boxes',
        {
          projectId,
          name,
          provider: 'tenki',
          agent: 'none',
          foreground: true,
          opts: {
            persistent: false,
            carrySkip: true,
            ...(options?.snapshot ? {} : { bundleDepth: 100 }),
            vnc: false,
            size,
            ...(options?.snapshot
              ? { snapshot: id(options.snapshot), snapshotSource: 'flag' }
              : {}),
            borrowCredentials: options?.borrowCredentials ?? [],
            ...(options?.borrowCredentials?.length
              ? {
                  accounts: Object.fromEntries(options.borrowCredentials.map((a) => [a, 'default']))
                }
              : {})
          }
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
    async details(boxId: string) {
      const box = await api('/boxes/' + id(boxId))
      if (box.id !== boxId || (box.provider !== 'tenki' && box.provider !== 'luxor'))
        throw new Error('Unexpected AgentBox identity')
      return {
        sandboxId: id(box.sandboxId),
        name: box.name,
        projectRoot: box.projectRoot,
        state: box.state,
        borrowedCredentials: box.borrowedCredentials
      }
    },
    async box(boxId: string) {
      return (await this.details(boxId)).sandboxId
    },
    async action(boxId: string, action: 'pause' | 'resume' | 'destroy') {
      const result = await api('/boxes/' + id(boxId) + '/' + action, {})
      if (result.ok !== true) throw new Error(`AgentBox did not confirm ${action}`)
    }
  }
}
