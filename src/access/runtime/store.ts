import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { durable } from '../local/files'
import { exportKeys, generateKeys, identity, importKeys, publicSealKey } from '../protocol/keys'
import { AccessFault, key, networkId, relayUrl, snapshot, target } from '../protocol/schema'
import type { Snapshot } from '../protocol/schema'

export const software = 'nodia-runtime/1'
export const enrollment = z.strictObject({
  network: networkId,
  owner: key,
  target,
  direct: z
    .strictObject({
      listen: z.strictObject({
        host: z.string().min(1).max(255),
        port: z.number().int().min(1).max(65535)
      }),
      url: relayUrl,
      // Other public addresses that lead to this same port, such as one shared by a whole network.
      also: z.array(relayUrl).max(4).optional(),
      origins: z.array(relayUrl).min(1).max(8)
    })
    .optional()
})
const saved = z.strictObject({
  version: z.literal(1),
  ...enrollment.shape,
  cwd: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  keys: z.strictObject({ sign: z.string(), seal: z.string() })
})
export type Saved = z.infer<typeof saved>

export const directory = (workspace: string) => join(homedir(), '.nodia-runtime', workspace)

// Differs between a container or machine and its copy, and survives a pause.
export function fingerprint() {
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8').trim()
    } catch {
      return ''
    }
  }
  return createHash('sha256')
    .update(
      [hostname(), read('/etc/machine-id'), read('/sys/class/dmi/id/product_uuid')].join('\0')
    )
    .digest('hex')
}

export async function enroll(input: unknown) {
  const request = enrollment.parse(input)
  const dir = directory(request.target.workspace)
  mkdirSync(join(dir, 't'), { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, 'identity.json')
  const existing = existsSync(path) ? load(request.target.workspace) : undefined
  const same =
    existing &&
    existing.network === request.network &&
    existing.owner === request.owner &&
    existing.fingerprint === fingerprint() &&
    JSON.stringify(existing.target) === JSON.stringify(target.parse(request.target))
  const keys = same ? existing.keys : await exportKeys(await generateKeys(true))
  // A new binding never inherits what the previous one was told.
  if (!same)
    for (const name of ['directory.json', 'sequence']) rmSync(join(dir, name), { force: true })
  const next: Saved = {
    version: 1,
    ...request,
    cwd: process.cwd(),
    fingerprint: fingerprint(),
    keys
  }
  durable(path, JSON.stringify(saved.parse(next)))
  const pairs = await importKeys(keys)
  return {
    node: (await identity(pairs.sign)).key,
    seal: await publicSealKey(pairs.seal),
    software
  }
}

export function load(workspace: string): Saved {
  return saved.parse(JSON.parse(readFileSync(join(directory(workspace), 'identity.json'), 'utf8')))
}
export function readDirectory(dir: string): Snapshot | undefined {
  const path = join(dir, 'directory.json')
  return existsSync(path) ? snapshot.parse(JSON.parse(readFileSync(path, 'utf8'))) : undefined
}

// Expiry must hold even if somebody sets the clock back, so time here never decreases.
export class Clock {
  private highest: number
  private written: number
  constructor(private path: string) {
    const value = existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0
    if (!Number.isSafeInteger(value) || value < 0)
      throw new AccessFault('unavailable', 'Damaged clock')
    this.highest = this.written = value
  }
  now() {
    this.highest = Math.max(this.highest, Date.now())
    if (this.highest - this.written > 60_000)
      try {
        this.save()
      } catch {
        // A full disk ends nobody's access. This process goes on knowing the time.
      }
    return this.highest
  }
  save() {
    this.highest = Math.max(this.highest, Date.now())
    durable(this.path, String(this.highest))
    this.written = this.highest
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
// A PID can be reused after a container restarts, so the lock also names the process start time.
const startOf = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch {
    return ''
  }
}
export function runningPid(path: string) {
  try {
    const [pid, start] = readFileSync(path, 'utf8').split(' ')
    return alive(Number(pid)) && startOf(Number(pid)) === start ? Number(pid) : undefined
  } catch {
    return undefined
  }
}
export function takeLock(path: string) {
  const temp = `${path}.${process.pid}`
  const file = openSync(temp, 'w', 0o600)
  writeSync(file, `${process.pid} ${startOf(process.pid)}`)
  closeSync(file)
  const link = (to: string) => {
    try {
      linkSync(temp, to)
      return true
    } catch {
      return false
    }
  }
  // Two that find the same old lock must not both clear it: the second would clear the first one's
  // new lock. So only one at a time clears, and it looks again before it does.
  const clearing = path + '.clearing'
  try {
    if (link(path)) return true
    if (runningPid(path) !== undefined) return false
    if (!link(clearing)) {
      if (runningPid(clearing) !== undefined) return false
      rmSync(clearing, { force: true })
      if (!link(clearing)) return false
    }
    try {
      if (runningPid(path) !== undefined) return false
      rmSync(path, { force: true })
      return link(path)
    } finally {
      rmSync(clearing, { force: true })
    }
  } finally {
    rmSync(temp, { force: true })
  }
}
