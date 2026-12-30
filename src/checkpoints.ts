import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { refSchema } from './contract'
import { Fault } from './errors'
import { isNodiaName, localHub } from './hub'
import { machineFor, machineName, workspaceId } from './identity'
import { runGuest } from './guest'
import { withSession } from './ssh'

type Hub = ReturnType<typeof localHub>
const root = join(homedir(), '.nodia', 'continuity')

const machine = z.string().refine(isNodiaName)
const point = z.object({
  ref: refSchema,
  source: machine,
  instance: z.string().regex(/^[\w-]+\.[\w-]+$/),
  createdAt: z.number().int().positive(),
  project: z.string().refine(isAbsolute),
  digest: z.string().regex(/^[a-f0-9]{64}$/)
})
export type Point = z.infer<typeof point>
const catalog = z.object({
  current: machine,
  previous: z.string().optional(),
  replacement: z.string().optional(),
  points: z.array(point)
})
type Catalog = z.infer<typeof catalog>
export function location(logical: string) {
  return join(root, workspaceId(logical))
}

export function readCatalog(logical: string): Catalog {
  const path = location(logical) + '.json'
  return existsSync(path)
    ? catalog.parse(JSON.parse(readFileSync(path, 'utf8')))
    : { current: logical, points: [] }
}

export function saveCatalog(logical: string, data: Catalog) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = location(logical) + '.json'
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify(catalog.parse(data)), { mode: 0o600, flag: 'wx' })
  renameSync(tmp, path)
}

// Every workspace on this computer that ever had a checkpoint. One unreadable catalog must not hide
// the others, so it is listed without its points.
export function catalogs(): { logical: string; data?: Catalog }[] {
  if (!existsSync(root)) return []
  return readdirSync(root)
    .filter((file) => /^ws-[a-f0-9]{24}\.json$/.test(file))
    .sort()
    .map((file) => {
      const logical = machineFor(file.slice(0, -5))
      try {
        return { logical, data: readCatalog(logical) }
      } catch {
        return { logical }
      }
    })
}

// The VM that one restore creates. The same operation always names the same VM, so asking twice
// cannot create two.
export function restoreName(logical: string, ref: string, operationId: string) {
  return machineName(
    'restore-' +
      createHash('sha256')
        .update(logical + ':' + ref + ':' + operationId)
        .digest('hex')
  )
}

// The workspace that a machine belongs to. A machine made by a restore says so in its directory.
export function logicalOf(dir: string, name: string) {
  const file = join(dir, 'logical')
  return existsSync(file) ? machine.parse(readFileSync(file, 'utf8')) : name
}

export function lineage(dir: string, name: string, instance: string) {
  const logical = logicalOf(dir, name)
  const data = readCatalog(logical)
  const current = data.current === name
  return {
    workspaceId: workspaceId(logical),
    current,
    previousInstance: current && instance === data.replacement ? data.previous : undefined
  }
}

// AgentBox may overwrite the checkout when provisioning from a warm image.
// Keep the archive inside the guest and verify it before touching the new checkout.
export const captureScript = `
umask 077
cd /workspace
test "$(git rev-parse --show-toplevel)" = /workspace
mkdir "/var/tmp/$1"
trap 'rm -rf -- "/var/tmp/$1"' ERR
tar -cf "/var/tmp/$1/repo.tar" .
sha256sum "/var/tmp/$1/repo.tar" | cut -d' ' -f1`

export const restoreScript = `
umask 077
stage="/var/tmp/$1"
test -d "$stage"; test ! -L "$stage"
cd "$stage"
printf '%s  repo.tar\\n' "$2" | sha256sum --check --status
mkdir restored
tar --extract --same-permissions --no-same-owner -f repo.tar -C restored
tar --compare -f repo.tar -C restored
test -d restored/.git
test ! -L restored/.git
test ! -L /workspace
sudo -n mv /workspace "$stage/seed"
sudo -n mv "$stage/restored" /workspace
cd /workspace
test "$(git rev-parse --show-toplevel)" = /workspace
git worktree list --porcelain -z > "$stage/trees"
while IFS= read -r -d '' line; do
  [[ "$line" == "worktree "* ]] || continue
  git -C "$(printf "%s" "$line" | cut -c 10-)" status --porcelain >/dev/null
done < "$stage/trees"
sudo -n rm -f /etc/nodia/host /etc/nodia/host.pub /etc/nodia/authorized_keys
rm -rf -- "$stage"`

export async function restoreGuest(sandbox: string, p: Point) {
  await withSession(sandbox, (s) => runGuest(s, restoreScript, [p.ref, p.digest], 180000))
}

export async function verifyPoint(hub: Hub, p: Point) {
  const items = await hub.checkpoints(p.project, AbortSignal.timeout(15000))
  const hits = items.filter((i) => i.name === p.ref)
  if (hits.length !== 1 || hits[0].sourceBoxName !== p.source) throw new Fault('checkpoint')
}

export async function capture(
  hub: Hub,
  logical: string,
  name: string,
  box: string,
  sandbox: string
) {
  const data = readCatalog(logical)
  const details = await hub.details(box)
  if (
    data.current !== name ||
    details.name !== name ||
    details.sandboxId !== sandbox ||
    typeof details.projectRoot !== 'string' ||
    !isAbsolute(details.projectRoot)
  )
    throw new Fault('stale_instance')
  const ref = 'cp-' + randomUUID().replaceAll('-', '')
  const signal = AbortSignal.timeout(330000)
  const digest = await withSession(sandbox, (s) => runGuest(s, captureScript, [ref], 180000))
  try {
    const saved = point.parse({
      ref,
      source: name,
      instance: box + '.' + sandbox,
      project: details.projectRoot,
      digest,
      createdAt: Date.now()
    })
    // Retain the exact reference even when capture succeeds but the reply is lost.
    saveCatalog(logical, { ...data, points: [...data.points, saved] })
    await hub.checkpoint(box, ref, signal)
    await verifyPoint(hub, saved)
    return { ref, createdAt: saved.createdAt }
  } catch {
    throw new Fault('checkpoint')
  } finally {
    await withSession(sandbox, (s) => runGuest(s, 'rm -rf -- "/var/tmp/$1"', [ref])).catch(() => {})
  }
}

export async function points(hub: Hub, logical: string, remove?: string) {
  const data = readCatalog(logical)
  if (remove) {
    const p = data.points.find((p) => p.ref === remove)
    if (!p) throw new Fault('checkpoint')
    await verifyPoint(hub, p)
    await hub.removeCheckpoint(p.project, p.ref)
    data.points = data.points.filter((p) => p.ref !== remove)
    saveCatalog(logical, data)
  }
  const result = []
  for (const project of new Set(data.points.map((p) => p.project))) {
    const items = await hub.checkpoints(project, AbortSignal.timeout(15000))
    for (const p of data.points.filter((p) => p.project === project)) {
      result.push({
        ref: p.ref,
        createdAt: p.createdAt,
        instance: p.instance,
        available: items.some((i) => i.name === p.ref && i.sourceBoxName === p.source)
      })
    }
  }
  return { checkpoints: result }
}
