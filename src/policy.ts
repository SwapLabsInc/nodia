import type { Session } from '@tenkicloud/sandbox'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { id } from './hub'

export const idleMs = 15 * 60_000
const windowMs = 4 * 60 * 60_000

export function resources(size = 'medium') {
  switch (size) {
    case 'small':
      return '2-4-20'
    case 'medium':
      return '4-8-20'
    case 'large':
      return '8-16-40'
    default:
      throw new Error('Choose small, medium or large.')
  }
}

export function hourly(cpu: number, memoryGb: number, diskGb: number) {
  return 60 * (cpu * 0.00084 + memoryGb * 0.00027 + Math.max(0, diskGb - 5) * 0.0000018)
}

export type Lease = { boxId: string; sandboxId: string; limitAt: number; idleAt: number }

export function readLease(dir: string, boxId: string, sandboxId: string): Lease | undefined {
  const data = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  if (id(data.boxId) !== boxId || id(data.sandboxId) !== sandboxId)
    throw new Error('Stale workspace ID')
  if (data.limitAt === undefined && data.idleAt === undefined) return
  if (!Number.isSafeInteger(data.limitAt) || !Number.isSafeInteger(data.idleAt))
    throw new Error('Invalid saved deadlines')
  return { boxId, sandboxId, limitAt: data.limitAt, idleAt: data.idleAt }
}

export function saveState(dir: string, data: object) {
  const file = join(dir, 'state.json')
  writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}

// A heartbeat and an explicit resume can come from different processes.
export async function exclusive<T>(dir: string, task: () => Promise<T>): Promise<T> {
  const lock = dir + '.lock'
  const temp = lock + '-' + randomUUID()
  writeFileSync(temp, String(process.pid), { flag: 'wx', mode: 0o600 })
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
    linkSync(temp, lock)
    try {
      return await task()
    } finally {
      rmSync(lock, { force: true })
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

export async function arm(
  session: Session,
  boxId: string,
  previous?: Lease,
  reason: 'refresh' | 'active' | 'extend' = 'refresh'
) {
  if (session.state !== 'RUNNING') throw new Error('Session is not running')
  const now = Date.now()
  const idleAt = now + idleMs
  let limitAt = previous?.limitAt ?? now + windowMs
  // Only live client activity can carry work past the unattended limit, one idle interval at a time.
  if (reason === 'active') limitAt = Math.max(limitAt, idleAt)
  if (reason === 'extend') limitAt += windowMs
  if (now >= limitAt)
    throw new Error('Runtime limit reached. Pause and resume to start another session.')
  const next: Lease = {
    boxId,
    sandboxId: session.id,
    limitAt,
    idleAt
  }
  const until = Math.min(next.limitAt, next.idleAt)
  // Replacing a deadline makes an ambiguous response safe to reconcile. extend() is additive.
  await session.update({ sticky: false, maxDurationMs: until - now })
  const actual = session.timeoutAt.getTime()
  if (session.sticky || !Number.isFinite(actual) || Math.abs(actual - until) > 10000) {
    throw new Error('Luxor did not confirm the requested deadline.')
  }
  return next
}
