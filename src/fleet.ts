import { lineage } from './checkpoints'
import { destroyChecked } from './guest'
import { quote, workspaceId } from './identity'
import { Fault, failure } from './errors'
import { LuxorSandbox, type Session } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { credentials } from './auth'
import { id, localHub } from './hub'
import { arm, exclusive, hourly, readLease, saveState, policy } from './policy'
import { reconcile, localRecords, type Candidate } from './recovery'
import { ensureGitRelay } from './git-relay'
import { prepare } from './ssh'
import { delegationOf } from './access/fence'
import { reportWork, takeBack } from './access/owner/authority'

const root = join(homedir(), '.nodia')
const key = (vm: Candidate) =>
  vm.boxId && vm.sandboxId
    ? vm.boxId + '.' + vm.sandboxId
    : vm.name + '.' + (vm.sandboxId ?? vm.jobId ?? 'unknown')
const managed = (vm: Candidate) => vm.local && (vm.kind === 'managed' || vm.kind === 'recoverable')
const actionable = (vm: Candidate) =>
  managed(vm) && (vm.state === 'RUNNING' || vm.state === 'PAUSED')

function request(raw: string) {
  const { action, id: target, active = [], limitAt, confirmLossOfWork } = JSON.parse(raw)
  if (
    !['list', 'tick', 'pauseAll', 'pause', 'extend', 'destroy', 'discard', 'reconnect'].includes(
      action
    ) ||
    (action === 'discard' && confirmLossOfWork !== true) ||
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
  if (current.id !== sandbox) throw new Fault('stale_instance')
  if (paused) await localHub().action(box, 'resume')
  try {
    const session = await client.get(sandbox)
    try {
      if (session.id !== sandbox) throw new Fault('stale_instance')
      const identity = join(dir, 'identity')
      if (vm.kind === 'recoverable' || !existsSync(identity)) {
        const host =
          'nodia-' + createHash('sha256').update(sandbox).digest('hex').slice(0, 24) + '.invalid'
        await prepare(session, identity, host, AbortSignal.timeout(45000))
      } else {
        await ensureGitRelay(session)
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
    // One writer at a time. An authority that holds this lease has to let go of it first.
    if (req.action !== 'tick')
      await takeBack(key(vm), req.action === 'extend' || req.action === 'reconnect')
    if ((await hub.box(box)) !== sandbox)
      throw new Fault('stale_instance', 'AgentBox sandbox changed')
    if (vm.kind === 'recoverable') {
      const pending = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
      if (!vm.jobId || pending.jobId !== vm.jobId || pending.boxId)
        throw new Error('Provisioning changed')
    } else readLease(dir, box, sandbox)
    switch (req.action) {
      case 'destroy':
      case 'discard':
        if (req.action === 'discard') await hub.action(box, 'destroy')
        else await destroyChecked(hub, box, sandbox)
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
          if (session.id !== sandbox) throw new Fault('stale_instance')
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
  // While somebody else keeps the lease, only the provider's own deadline means anything here.
  const lease =
    vm.kind === 'managed' && !delegationOf(key(vm))
      ? readLease(dir, id(vm.boxId), id(vm.sandboxId))
      : undefined
  const { cpu = 0, memoryMb = 0, diskGb = 0 } = vm
  const memoryGb = memoryMb / 1024
  const deadline =
    vm.state === 'RUNNING'
      ? Math.min(vm.timeoutAt ?? Infinity, lease?.idleAt ?? Infinity, lease?.limitAt ?? Infinity)
      : undefined
  return {
    ...(managed(vm)
      ? lineage(dir, vm.name, key(vm))
      : { workspaceId: workspaceId(vm.name), current: false }),
    id: key(vm),
    instanceId: managed(vm) ? key(vm) : undefined,
    canExtend: Boolean(lease && vm.state === 'RUNNING'),
    warning:
      lease && deadline && deadline > Date.now() && deadline - Date.now() <= policy.warningMs
        ? lease.limitAt <= deadline + 10000
          ? 'limit'
          : 'idle'
        : undefined,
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
  if (req.action === 'tick')
    return vm.kind === 'managed' && vm.state === 'RUNNING' && !delegationOf(key(vm))
  if (req.target !== key(vm)) return false
  if (!actionable(vm) || (req.action === 'extend' && vm.kind !== 'managed'))
    throw new Fault('stale_instance', 'Cannot confirm local ownership')
  return true
}

export async function fleet(stdin: boolean) {
  const req = request(stdin ? await text(process.stdin) : '{"action":"list"}')
  console.log(JSON.stringify(await runFleet(req)))
}

export async function monitor(input: {
  action: string
  id?: string
  confirmLossOfWork?: boolean
  limitAt?: number
  active?: string[]
  known?: boolean
}) {
  const req = request(JSON.stringify(input))
  const empty =
    (req.action === 'list' || req.action === 'tick') &&
    !input.known &&
    !req.active.size &&
    !localRecords().size
  const unavailable = { unavailable: true, machines: [], error: false, policy, nextTickMs: null }
  if (empty && !existsSync(join(root, 'runtime'))) return unavailable
  try {
    return await runFleet(req)
  } catch (error) {
    if (empty && error instanceof Fault && error.code === 'key') return unavailable
    throw error
  }
}

function provider() {
  delete process.env.LUXOR_SANDBOX_GATEWAY_URL
  delete process.env.TENKI_SANDBOX_GATEWAY_URL
  return new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
}

// Renew known instances first. Never wait for the entire cloud inventory to protect a live chat.
async function renew(client: LuxorSandbox, req: Request) {
  const renewed = new Map<string, Candidate>()
  const pending = new Set(req.active)
  for (const instance of await reportWork([...pending])) pending.delete(instance)
  if (pending.size) {
    for (const [name, saved] of localRecords()) {
      const { boxId, sandboxId } = saved
      if (!boxId || !sandboxId) continue
      const vm: Candidate = { name, boxId, sandboxId, local: true, kind: 'managed' }
      if (!pending.has(key(vm)) || delegationOf(key(vm))) continue
      try {
        await change(client, vm, req)
        if (vm.state === 'RUNNING') {
          pending.delete(key(vm))
          renewed.set(key(vm), vm)
        }
      } catch {
        // Report unacknowledged activity without losing the remaining renewals.
      }
    }
  }
  return { pending: [...pending], renewed }
}

export async function activity(active: string[]) {
  const client = provider()
  try {
    const { pending } = await renew(client, request(JSON.stringify({ action: 'tick', active })))
    return { pending, nextTickMs: policy.heartbeatMs }
  } finally {
    client.close()
  }
}

async function runFleet(req: Request) {
  const client = provider()
  try {
    const { pending, renewed } = await renew(client, req)
    const inventory = await reconcile(client)
    // A provider list can lag behind an acknowledged per-session update.
    for (const vm of inventory) {
      const fresh = renewed.get(key(vm))
      if (
        !fresh ||
        !vm.local ||
        vm.name !== fresh.name ||
        !['managed', 'missing'].includes(vm.kind)
      )
        continue
      vm.state = fresh.state
      vm.timeoutAt = fresh.timeoutAt
      vm.kind = 'managed'
      renewed.delete(key(vm))
    }
    pending.push(...renewed.keys())
    const chosen = inventory.filter(
      (vm) => selected(vm, req) && !(req.action === 'tick' && req.active.has(key(vm)))
    )
    if (req.target && chosen.length !== 1) throw new Fault('stale_instance', 'Stale workspace ID')
    const failures: (ReturnType<typeof failure> & { id: string })[] = []
    for (const vm of chosen) {
      try {
        await change(client, vm, req)
      } catch (error) {
        failures.push({ id: key(vm), ...failure(error, false) })
      }
    }
    const remaining = inventory.filter((vm) => vm.state !== 'TERMINATED')
    const billed = req.action === 'tick' ? undefined : await costs(client, remaining)
    const machines = remaining.map((vm) => {
      try {
        const sshCommand =
          req.action === 'reconnect' &&
          key(vm) === req.target &&
          vm.state === 'RUNNING' &&
          !failures.length
            ? [process.execPath, process.argv[1], 'attach', vm.name, '--expect', key(vm)]
                .map(quote)
                .join(' ')
            : undefined
        return { ...describe(vm), sshCommand, ...billed?.get(vm.sandboxId ?? '') }
      } catch (error) {
        failures.push({ id: key(vm), ...failure(error, true) })
        return describe({ ...vm, kind: 'conflict', local: false })
      }
    })
    const error = failures.length > 0 || pending.length > 0
    const running = machines.some(
      (vm) =>
        (vm.state === 'RUNNING' && vm.canPause) ||
        ['PAUSING', 'RESUMING', 'PENDING'].includes(vm.state)
    )
    return {
      machines,
      error,
      failures,
      pending,
      policy,
      nextTickMs: running || error ? policy.heartbeatMs : null
    }
  } finally {
    client.close()
  }
}
