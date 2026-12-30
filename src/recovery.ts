import type { LuxorSandbox, Session } from '@tenkicloud/sandbox'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { id, isNodiaName, localHub } from './hub'

export type Candidate = {
  name: string
  kind: 'managed' | 'recoverable' | 'pending' | 'untracked' | 'missing' | 'conflict'
  local: boolean
  jobId?: string
  boxId?: string
  sandboxId?: string
  state?: Session['state']
  timeoutAt?: number
  cpu?: number
  memoryMb?: number
  diskGb?: number
}

const root = join(homedir(), '.nodia')
type Saved = { boxId?: string; sandboxId?: string; jobId?: string; invalid?: boolean }

function readRecord(name: string): Saved {
  try {
    const state = JSON.parse(readFileSync(join(root, name, 'state.json'), 'utf8'))
    if (state.boxId || state.sandboxId) {
      return { boxId: id(state.boxId), sandboxId: id(state.sandboxId) }
    }
    if (state.jobId) {
      return { jobId: id(state.jobId) }
    }
    if (Number.isFinite(state.pendingAt)) {
      return {}
    }
  } catch {
    // A single corrupt or partially-written record must not hide other running VMs.
  }
  return { invalid: true }
}

type Inventory = Awaited<ReturnType<ReturnType<typeof localHub>['inventory']>>
type Cloud = Pick<Candidate, 'state' | 'timeoutAt' | 'cpu' | 'memoryMb' | 'diskGb'> & {
  name: string
  sandboxId: string
}

async function cloudInventory(client: LuxorSandbox): Promise<Cloud[]> {
  const sessions = await client.list({ tags: ['agentbox'] })
  try {
    return sessions.flatMap((session) => {
      const name = session.metadata['agentbox.name']
      if (session.metadata.agentbox !== 'true' || !isNodiaName(name)) {
        return []
      }
      return [
        {
          name,
          sandboxId: id(session.id),
          state: session.state,
          timeoutAt: session.timeoutAt?.getTime() || undefined,
          cpu: session.cpuCores,
          memoryMb: session.memoryMb,
          diskGb: session.diskSizeGb
        }
      ]
    })
  } finally {
    for (const session of sessions) {
      session.release()
    }
  }
}

function match(
  name: string,
  saved: Saved | undefined,
  hub: Inventory,
  cloud: Cloud[]
): Candidate[] {
  const boxes = hub.boxes.filter((b) => b.name === name)
  const sessions = cloud.filter((s) => s.name === name)
  const box = boxes.at(0)
  const vm = sessions.at(0)
  const job = hub.jobs.find((j) => j.name === name && j.jobId === saved?.jobId)
  const competing = hub.jobs.some(
    (j) =>
      j.name === name &&
      j.jobId !== saved?.jobId &&
      (j.status === 'running' || j.status === 'queued')
  )
  const conflict: Candidate = { name, kind: 'conflict', local: false }
  // Matching a name alone never grants control of a reused or renamed machine.
  const mismatch =
    saved?.sandboxId &&
    ((box && (box.boxId !== saved.boxId || box.sandboxId !== saved.sandboxId)) ||
      (vm && vm.sandboxId !== saved.sandboxId))
  if (
    boxes.length > 1 ||
    sessions.length > 1 ||
    saved?.invalid ||
    (box && vm && box.sandboxId !== vm.sandboxId) ||
    mismatch ||
    (job?.boxId && box && job.boxId !== box.boxId) ||
    competing
  ) {
    return sessions.length ? sessions.map((s) => ({ ...conflict, ...s })) : [conflict]
  }
  const local = Boolean(saved?.sandboxId || job)
  const item = {
    ...vm,
    name,
    local,
    jobId: job?.jobId,
    boxId: box?.boxId ?? saved?.boxId,
    sandboxId: vm?.sandboxId ?? box?.sandboxId ?? saved?.sandboxId
  }
  if (!vm) {
    return [{ ...item, kind: saved && !saved.sandboxId ? 'pending' : 'missing' }]
  }
  if (!box) {
    return [{ ...item, kind: 'untracked' }]
  }
  if (saved?.sandboxId) {
    return [{ ...item, kind: 'managed' }]
  }
  if (!saved || (job?.status === 'done' && job.boxId === box.boxId)) {
    return [{ ...item, kind: 'recoverable' }]
  }
  return [{ ...item, kind: 'pending' }]
}

// The hub's list is the caller's to ask for: how long to wait for it, and what a failure of it
// means as opposed to a failure of the provider's, differ from one caller to the next.
export async function reconcile(
  client: LuxorSandbox,
  listed: Promise<Inventory>
): Promise<Candidate[]> {
  const [hub, cloud] = await Promise.all([listed, cloudInventory(client)])
  const local = localRecords()
  const names = new Set([
    ...local.keys(),
    ...hub.boxes.map((b) => b.name),
    ...cloud.map((s) => s.name)
  ])
  return Array.from(names).flatMap((name) => match(name, local.get(name), hub, cloud))
}

export function localRecords() {
  const local = new Map<string, Saved>()
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (isNodiaName(entry.name)) {
        local.set(entry.name, entry.isDirectory() ? readRecord(entry.name) : { invalid: true })
      }
    }
  }
  return local
}
