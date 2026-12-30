import { Fault } from './errors'
import type { Session } from '@tenkicloud/sandbox'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { durable } from './access/local/files'
import { label } from './access/protocol/schema'
import { id } from './hub'

export const idleMs = 15 * 60_000
export const windowMs = 4 * 60 * 60_000
export const policy = { idleMs, windowMs, warningMs: 120_000, heartbeatMs: 30_000 }
// A lease that ran out longer ago than `missedMs` was watched by nobody: this computer slept or was
// off. Its chats need a moment to reconnect and say that they are at work.
export const back = { missedMs: 90_000, graceMs: 2 * 60_000 }
export const defaultSize = 'medium'
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
// `label` and `summary` are what a client shows for a size, so that it need not know the parts.
export const sizes = [
  { id: 'small', name: 'Small', cpu: 2, memoryGb: 4, diskGb: 20 },
  { id: 'medium', name: 'Medium', cpu: 4, memoryGb: 8, diskGb: 20 },
  { id: 'large', name: 'Large', cpu: 8, memoryGb: 16, diskGb: 40 }
].map(({ name, ...size }) => {
  const hourlyUsd = hourly(size.cpu, size.memoryGb, size.diskGb)
  const rate = `~${usd.format(hourlyUsd)}/hr`
  const parts = `${size.cpu} vCPU · ${size.memoryGb} GB RAM · ${size.diskGb} GB disk`
  return { ...size, hourlyUsd, label: `${name} · ${rate}`, summary: `${name} · ${parts} · ${rate}` }
})

export function resources(size = defaultSize) {
  const shape = sizes.find((item) => item.id === size)
  if (!shape) throw new Fault('invalid_request', 'Unknown machine size.')
  return [shape.cpu, shape.memoryGb, shape.diskGb].join('-')
}

export function hourly(cpu: number, memoryGb: number, diskGb: number) {
  return 60 * (cpu * 0.00084 + memoryGb * 0.00027 + Math.max(0, diskGb - 5) * 0.0000018)
}

// `graceUntil` is written when a lease ran out unwatched. It moves no deadline, and only activity,
// which earns a new lease, removes it: a VM at which nobody is at work gets one grace, not many.
export type Lease = {
  boxId: string
  sandboxId: string
  limitAt: number
  idleAt: number
  graceUntil?: number
}
// When a lease ends. A grace further away than its own length can only come from a clock that jumped.
export function endOf({ limitAt, idleAt, graceUntil = 0 }: Lease, now = Date.now()) {
  const end = Math.min(limitAt, idleAt)
  return graceUntil - now <= back.graceMs ? Math.max(end, graceUntil) : end
}

export function readLease(dir: string, boxId: string, sandboxId: string): Lease | undefined {
  const data = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  if (id(data.boxId) !== boxId || id(data.sandboxId) !== sandboxId)
    throw new Fault('stale_instance', 'Stale workspace ID')
  if (data.limitAt === undefined && data.idleAt === undefined) return
  if (!Number.isSafeInteger(data.limitAt) || !Number.isSafeInteger(data.idleAt))
    throw new Error('Invalid saved deadlines')
  const { limitAt, idleAt, graceUntil } = data
  if (graceUntil !== undefined && !Number.isSafeInteger(graceUntil))
    throw new Error('Invalid saved deadlines')
  return { boxId, sandboxId, limitAt, idleAt, graceUntil }
}

export function saveState(dir: string, data: object) {
  const file = join(dir, 'state.json')
  writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

const named = z.strictObject({ version: z.literal(1), label })

// The name that a person gave a workspace, kept beside the record of its machine.
export function saveLabel(dir: string, value: string) {
  durable(join(dir, 'label.json'), JSON.stringify(named.parse({ version: 1, label: value })))
}

// Only ever shown. A name that cannot be read is no name: the machine is listed all the same, and
// nothing about what may be done with it depends on this.
export function readLabel(dir: string): string | undefined {
  try {
    return named.parse(JSON.parse(readFileSync(join(dir, 'label.json'), 'utf8'))).label
  } catch {
    return
  }
}

// How long a create that was told to stop may take over taking back what it began. It keeps the
// machine's lock for that time, and nobody else can touch the machine. A test may shorten it.
export const stopping = { limitMs: 30_000 }

// The lock files of this process, for one that has to end in the middle of what it holds them
// for. Left behind, they would be this process's to all appearances until its number is given to
// another one, and that one's from then on.
const held = new Set<string>()
export function letGo() {
  for (const path of held) rmSync(path, { force: true })
}

// A heartbeat and an explicit resume can come from different processes.
export async function exclusive<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const lock = dir + '.lock'
  const temp = lock + '-' + randomUUID()
  writeFileSync(temp, String(process.pid), { flag: 'wx', mode: 0o600 })
  held.add(temp)
  try {
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8'))
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid workspace lock')
      try {
        process.kill(pid, 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          // Serialize stale-owner recovery before unlinking a possibly replaced lock.
          const guard = lock + '.recover-' + pid
          linkSync(temp, guard)
          try {
            if (readFileSync(lock, 'utf8') === String(pid)) rmSync(lock)
          } finally {
            rmSync(guard, { force: true })
          }
        }
      }
    }
    try {
      linkSync(temp, lock)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Fault('busy')
      throw e
    }
    held.add(lock)
    try {
      return await task()
    } finally {
      rmSync(lock, { force: true })
      held.delete(lock)
    }
  } finally {
    rmSync(temp, { force: true })
    held.delete(temp)
  }
}

// How far the provider's deadline may trail its target before it is renewed, and what counts as
// the same deadline.
export const renewMs = 5 * 60_000
const providerCapMs = 24 * 60 * 60_000
const slackMs = 10_000

// The provider stops the VM by itself at this deadline. While this computer is on, the lease
// decides first. The deadline is for when it is not: `awayMs` after this computer last renewed
// it, and 0 for a machine that is bounded by its lease alone.
export async function bound(session: Session, lease: Lease, awayMs: number) {
  const now = Date.now()
  const local = Math.min(lease.limitAt, lease.idleAt)
  const until = Math.min(Math.max(now + awayMs, local), now + providerCapMs)
  const actual = session.timeoutAt?.getTime() ?? NaN
  // One request per machine on every heartbeat would be most of what the provider hears from us.
  if (
    !session.sticky &&
    actual >= local - slackMs &&
    actual <= until + slackMs &&
    until - actual <= renewMs
  )
    return
  const confirmed = () =>
    !session.sticky && Math.abs(session.timeoutAt.getTime() - until) <= slackMs
  // Replacing a deadline can be repeated and read back. extend() adds to whatever is there.
  const failed = await session
    .update({ sticky: false, maxDurationMs: Math.max(1, until - now) })
    .then(
      () => undefined,
      (error: unknown) => error ?? new Error('The update failed')
    )
  if (confirmed()) return
  // The request may have arrived although its reply did not, or said nothing.
  await session.refresh().catch(() => {})
  if (!confirmed()) throw failed ?? new Error('Luxor did not confirm the requested deadline.')
}

// `seenAt` is when the activity that justifies this was last seen, if that was not just now. It is
// worth what is left of its own idle interval, and never shortens a deadline earned otherwise.
export async function arm(
  session: Session,
  boxId: string,
  awayMs: number,
  previous?: Lease,
  reason: 'refresh' | 'active' | 'extend' | 'resume' = 'refresh',
  seenAt?: number
) {
  if (session.state !== 'RUNNING') throw new Error('Session is not running')
  const now = Date.now()
  const earned = (seenAt ?? now) + idleMs
  const idleAt = seenAt === undefined ? earned : Math.max(earned, previous?.idleAt ?? 0)
  let limitAt = previous?.limitAt ?? now + windowMs
  // A person who resumes or reconnects by hand is there. A window that ran out while the VM kept
  // running starts again, as it would have after the pause that used to end it.
  if (reason === 'resume' && now >= limitAt) limitAt = now + windowMs
  // Only live activity can carry work past the unattended limit, one idle interval at a time.
  if (reason === 'active') limitAt = Math.max(limitAt, earned)
  if (reason === 'extend') limitAt = Math.max(limitAt, now) + windowMs
  if (now >= limitAt)
    throw new Error('Runtime limit reached. Pause and resume to start another session.')
  const next: Lease = {
    boxId,
    sandboxId: session.id,
    limitAt,
    idleAt
  }
  await bound(session, next, awayMs)
  return next
}
