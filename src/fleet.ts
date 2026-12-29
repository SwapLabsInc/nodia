import { LuxorSandbox, type Session } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { credentials } from './auth'
import { id, localHub } from './hub'
import { arm, exclusive, hourly, readLease, saveState } from './policy'
import { reconcile, type Candidate } from './recovery'
import { prepare } from './ssh'

const root = join(homedir(), '.nodia')
const key = (vm: Candidate) =>
  vm.boxId && vm.sandboxId
    ? vm.boxId + '.' + vm.sandboxId
    : vm.name + '.' + (vm.sandboxId ?? vm.jobId ?? 'unknown')
const managed = (vm: Candidate) => vm.local && (vm.kind === 'managed' || vm.kind === 'recoverable')
const actionable = (vm: Candidate) =>
  managed(vm) && (vm.state === 'RUNNING' || vm.state === 'PAUSED')

function request(raw: string) {
  const { action, id: target, active = [], limitAt } = JSON.parse(raw)
  if (
    !['list', 'tick', 'pauseAll', 'pause', 'extend', 'destroy', 'reconnect'].includes(action) ||
    (action === 'extend' && (!Number.isSafeInteger(limitAt) || limitAt <= 0)) ||
    !Array.isArray(active) ||
    !active.every((v) => typeof v === 'string') ||
    (!['list', 'tick', 'pauseAll'].includes(action) && typeof target !== 'string')
  )
    throw new Error('Invalid fleet request')
  return {
    action: action as string,
    limitAt: limitAt as number | undefined,
    target: target as string | undefined,
    active: new Set<string>(active)
  }
}
type Request = ReturnType<typeof request>

// Probe only near expiry. The guest returns one bit, never command lines or arguments.
async function building(session: Session) {
  const result = await session.exec(
    [
      'sh',
      '-c',
      `ps -eo comm=,args= | awk '
    $1 ~ /^(rustc|cargo|ninja|make|cmake|cc1|cc1plus|clang|clang\\+\\+|gcc|g\\+\\+|javac|swiftc|xcodebuild|bazel|gradle|tsc)$/ { busy=1 }
    $1 ~ /^(node|bun|pnpm|npm|yarn|go|python3?)$/ && $0 ~ /[[:space:]](build|test|compile|check|tsc)([[:space:]]|$)/ { busy=1 }
    END { exit !busy }'`
    ],
    { timeoutMs: 5000 }
  )
  return result.exitCode === 0
}

async function updateLease(session: Session, vm: Candidate, dir: string, req: Request) {
  const box = id(vm.boxId)
  const previous = readLease(dir, box, session.id)
  const now = Date.now()
  const active = req.action === 'tick' && req.active.has(key(vm))
  const extend = req.action === 'extend'
  if (extend && (!previous || req.limitAt !== previous.limitAt))
    throw new Error('Runtime limit changed. Refresh before extending.')
  if (previous && !extend && !active) {
    const until = Math.min(previous.limitAt, previous.idleAt)
    if (until <= now) {
      await localHub().action(box, 'pause')
      vm.state = 'PAUSED'
      return
    }
    const drift = session.sticky || session.timeoutAt.getTime() > until + 10000
    if (
      !drift &&
      (until - now > 180000 || previous.limitAt === until || !(await building(session)))
    )
      return
    if (drift) {
      await session.update({ sticky: false, maxDurationMs: Math.max(1, until - Date.now()) })
      if (session.sticky || Math.abs(session.timeoutAt.getTime() - until) > 10000)
        throw new Error('Session deadline mismatch')
      vm.timeoutAt = session.timeoutAt.getTime()
      return
    }
  }
  const next = await arm(session, box, previous, extend ? 'extend' : active ? 'active' : 'refresh')
  saveState(dir, next)
  vm.timeoutAt = session.timeoutAt.getTime()
}

async function reconnect(client: LuxorSandbox, vm: Candidate, dir: string) {
  const box = id(vm.boxId)
  const sandbox = id(vm.sandboxId)
  const current = await client.get(sandbox)
  const paused = current.state === 'PAUSED'
  current.release()
  if (paused) await localHub().action(box, 'resume')
  try {
    const session = await client.get(sandbox)
    try {
      const identity = join(dir, 'identity')
      if (vm.kind === 'recoverable' || !existsSync(identity)) {
        const host =
          'nodia-' + createHash('sha256').update(sandbox).digest('hex').slice(0, 24) + '.invalid'
        await prepare(sandbox, identity, host, AbortSignal.timeout(45000))
      }
      const old = vm.kind === 'managed' && !paused ? readLease(dir, box, sandbox) : undefined
      saveState(dir, await arm(session, box, old))
      vm.kind = 'managed'
      vm.state = 'RUNNING'
      vm.timeoutAt = session.timeoutAt.getTime()
    } finally {
      session.release()
    }
  } catch (error) {
    if (paused) await localHub().action(box, 'pause')
    throw error
  }
}

async function change(client: LuxorSandbox, vm: Candidate, req: Request) {
  const dir = join(root, vm.name)
  const hub = localHub()
  const box = id(vm.boxId)
  const sandbox = id(vm.sandboxId)
  return exclusive(dir, async () => {
    if ((await hub.box(box)) !== sandbox) throw new Error('AgentBox sandbox changed')
    if (vm.kind === 'recoverable') {
      const pending = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      if (!vm.jobId || pending.jobId !== vm.jobId || pending.boxId)
        throw new Error('Provisioning changed')
    } else readLease(dir, box, sandbox)
    switch (req.action) {
      case 'destroy':
        await hub.action(box, 'destroy')
        rmSync(dir, { recursive: true, force: true })
        vm.state = 'TERMINATED'
        return
      case 'pause':
      case 'pauseAll':
        await hub.action(box, 'pause')
        vm.state = 'PAUSED'
        return
      case 'reconnect':
        return reconnect(client, vm, dir)
      default: {
        const session = await client.get(sandbox)
        try {
          vm.state = session.state
          if (session.state === 'RUNNING') await updateLease(session, vm, dir, req)
          else if (req.action === 'extend') throw new Error('VM already paused')
        } finally {
          session.release()
        }
      }
    }
  })
}

async function costs(client: LuxorSandbox, items: Candidate[]) {
  const ids = items.flatMap((vm) => (vm.sandboxId && vm.state ? [vm.sandboxId] : []))
  const result = new Map<string, { totalUsd: number; runningSeconds: number }>()
  for (let i = 0; i < ids.length; i += 100) {
    const batch = await client.batchGetSessionCosts(ids.slice(i, i + 100)).catch(() => undefined)
    for (const cost of batch?.costs ?? []) {
      if (
        (cost.status === 'ACCRUING' || cost.status === 'FINAL') &&
        cost.totalUsd &&
        Number.isFinite(Number(cost.totalUsd))
      ) {
        result.set(cost.sessionId, {
          totalUsd: Number(cost.totalUsd),
          runningSeconds: cost.billedRunningSeconds
        })
      }
    }
  }
  return result
}

function describe(vm: Candidate) {
  const dir = join(root, vm.name)
  const lease = vm.kind === 'managed' ? readLease(dir, id(vm.boxId), id(vm.sandboxId)) : undefined
  const { cpu = 0, memoryMb = 0, diskGb = 0 } = vm
  const memoryGb = memoryMb / 1024
  const deadline =
    vm.state === 'RUNNING'
      ? Math.min(vm.timeoutAt ?? Infinity, lease?.idleAt ?? Infinity, lease?.limitAt ?? Infinity)
      : undefined
  return {
    id: key(vm),
    name: vm.name,
    state: vm.state ?? vm.kind.toUpperCase(),
    cpu,
    memoryGb,
    diskGb,
    hourly: hourly(cpu, memoryGb, diskGb),
    limitAt: lease?.limitAt,
    deadline: deadline && Number.isFinite(deadline) ? deadline : undefined,
    canPause: actionable(vm),
    canRecover: actionable(vm),
    canDestroy: actionable(vm)
  }
}

function selected(vm: Candidate, req: Request) {
  if (req.action === 'list') return false
  if (req.action === 'pauseAll') return actionable(vm) && vm.state === 'RUNNING'
  if (req.action === 'tick') return vm.kind === 'managed' && vm.state === 'RUNNING'
  if (req.target !== key(vm)) return false
  if (!actionable(vm) || (req.action === 'extend' && vm.kind !== 'managed'))
    throw new Error('Cannot confirm local ownership')
  return true
}

export async function fleet(stdin: boolean) {
  const req = request(stdin ? await text(process.stdin) : '{"action":"list"}')
  delete process.env.LUXOR_SANDBOX_GATEWAY_URL
  delete process.env.TENKI_SANDBOX_GATEWAY_URL
  const client = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
  try {
    const inventory = await reconcile(client)
    const chosen = inventory.filter((vm) => selected(vm, req))
    if (req.target && chosen.length !== 1) throw new Error('Stale workspace ID')
    let error = false
    for (const vm of chosen) {
      try {
        await change(client, vm, req)
      } catch {
        error = true
      }
    }
    const remaining = inventory.filter((vm) => vm.state !== 'TERMINATED')
    const billed = req.action === 'tick' ? undefined : await costs(client, remaining)
    const machines = remaining.map((vm) => {
      try {
        return { ...describe(vm), ...billed?.get(vm.sandboxId ?? '') }
      } catch {
        error = true
        return describe({ ...vm, kind: 'conflict', local: false })
      }
    })
    console.log(JSON.stringify({ machines, error }))
  } finally {
    client.close()
  }
}
