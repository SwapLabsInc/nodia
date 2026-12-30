import { lineage, logicalOf } from './checkpoints'
import { destroyChecked } from './guest'
import { quote, workspaceId } from './identity'
import { Fault, failure } from './errors'
import { LuxorSandbox, type Session } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { z } from 'zod'
import { credentials } from './auth'
import { id, localHub } from './hub'
import { arm, bound, exclusive, hourly, readLease, saveState, policy } from './policy'
import { awayFor } from './power'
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
    active: new Set<string>(active),
    startedAt: performance.now(),
    // What this tick has learned about the hub: `true` once it has answered anything, `false` from
    // the first request that ran out of time. Nothing asks it again after that.
    hub: undefined as boolean | undefined
  }
}
type Request = ReturnType<typeof request>

// What a tick may wait for. Orca ends a tick after 45 seconds, and a tick that is cut off has
// looked after nobody. So the whole of it shares one deadline, no single wait is long, and a hub
// that let one request run out of time is not asked again.
export const patience = { tickMs: 38_000, hubMs: 5_000, pauseMs: 20_000, probeMs: 8_000 }
const left = (req: Request) => req.startedAt + patience.tickMs - performance.now()
const within = (req: Request, ms: number) => Math.max(1, Math.floor(Math.min(ms, left(req))))
const timedOut = (error: unknown) => error instanceof Error && error.name === 'TimeoutError'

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
    // The guest enforces the first limit. The second one holds when the guest does not answer.
    { timeoutMs: 5000, signal: AbortSignal.timeout(patience.probeMs) }
  )
  return result.exitCode === 0
}

const report = z.object({ active: z.boolean(), inputAt: z.number().optional() })

// Asks the workspace's own runtime when an agent last worked or somebody last typed there, and the
// guest what time it thinks it is: its clock stops while it is paused, so only the difference
// means anything here. No runtime, an error, a timeout or an answer that makes no sense is
// "unknown", which is `undefined` like "nothing recent": only a clear answer keeps a machine
// running.
async function seenAt(session: Session, dir: string, vm: Candidate) {
  // Only phone access installs that runtime. Without it nothing new runs in the guest.
  if (!existsSync(join(root, 'access', 'state.json'))) return
  try {
    const result = await session.exec(
      [
        'sh',
        '-c',
        'node "$HOME/.nodia-runtime/$1/runtime.cjs" activity "$1" && node -p "Date.now()"',
        'nodia',
        workspaceId(logicalOf(dir, vm.name))
      ],
      { timeoutMs: 5000, signal: AbortSignal.timeout(patience.probeMs), maxOutputBytes: 4096 }
    )
    if (result.exitCode !== 0 || result.status !== 'SUCCEEDED') return
    const lines = Buffer.from(result.stdout).toString().trim().split('\n')
    const clock = lines.pop() ?? ''
    if (!/^\d{1,16}$/.test(clock)) return
    const { active, inputAt } = report.parse(JSON.parse(lines.join('\n')))
    if (active) return Date.now()
    const age = Number(clock) - (inputAt ?? NaN)
    // Typed after the guest's own "now" cannot be, and proves nothing.
    if (age >= 0) return Date.now() - age
  } catch {
    // Unknown.
  }
}

// Without the hub this computer cannot pause the machine itself, and nothing vouches that it may
// keep it running: the provider then gets the lease as its deadline, and "now" for one that has
// run out. Returns what the caller has to report although the lease was kept: a running time that
// could not be read.
async function updateLease(
  session: Session,
  vm: Candidate,
  dir: string,
  req: Request,
  hub: boolean
) {
  const box = id(vm.boxId)
  let previous = readLease(dir, box, session.id)
  // An idle deadline further away than one idle interval can only come from a clock that jumped.
  // It would never pass, and the provider's deadline would be renewed behind it for ever.
  if (previous && previous.idleAt > Date.now() + policy.idleMs) {
    previous = { ...previous, idleAt: Date.now() + policy.idleMs }
    saveState(dir, previous)
  }
  const active = req.action === 'tick' && req.active.has(key(vm))
  const extend = req.action === 'extend'
  if (extend && (!previous || req.limitAt !== previous.limitAt))
    throw new Error('Runtime limit changed. Refresh before extending.')
  let reason: 'refresh' | 'active' | 'extend' | undefined = extend
    ? 'extend'
    : active
      ? 'active'
      : previous
        ? undefined
        : 'refresh'
  let since: number | undefined
  if (previous && !reason) {
    const now = Date.now()
    const until = Math.min(previous.limitAt, previous.idleAt)
    const expired = until <= now
    // Ask the machine only near its deadline. After this computer was away that deadline can be
    // long past while an agent or somebody on a phone is still at work there.
    if (until - now <= 180000) {
      // Asking takes time that this tick may not have left. Then it is the next tick's to ask:
      // a machine is never paused because the question could not be put.
      if (left(req) < 2 * patience.probeMs + patience.hubMs) throw new Fault('busy')
      const seen = await seenAt(session, dir, vm)
      if (seen !== undefined && seen + policy.idleMs > Math.max(until, now)) {
        reason = 'active'
        since = seen
      }
      // A build defers the idle deadline and never the limit. Not knowing defers nothing.
      else if (
        previous.limitAt !== until &&
        previous.limitAt > now &&
        (await building(session).catch((error) => {
          if (expired) return false
          throw error
        }))
      )
        reason = 'refresh'
      else if (expired) {
        const refused =
          hub &&
          (await Promise.resolve()
            .then(() => localHub(within(req, patience.pauseMs)).action(box, 'pause'))
            .then(
              () => undefined,
              (error: unknown) => {
                if (timedOut(error)) req.hub = false
                return error ?? new Fault('hub')
              }
            ))
        if (hub && !refused) {
          vm.state = 'PAUSED'
          return
        }
        // The hub could not. The provider still can: this lease is a deadline that has passed.
        await bound(session, previous, 0).catch(() => {})
        if (refused) throw refused
        return
      }
    }
  }
  let away = 0
  let unreadable: unknown
  if (hub)
    try {
      away = awayFor(key(vm))
    } catch (error) {
      if (!(error instanceof Fault) || error.code !== 'power') throw error
      // Without a readable choice the lease is the only bound: the shortest one, never a guess.
      unreadable = error
    }
  if (reason) saveState(dir, await arm(session, box, away, previous, reason, since))
  else await bound(session, previous!, away)
  vm.timeoutAt = session.timeoutAt.getTime()
  return unreadable
}

async function reconnect(client: LuxorSandbox, vm: Candidate, dir: string) {
  const box = id(vm.boxId)
  const sandbox = id(vm.sandboxId)
  const away = awayFor(key(vm))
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
      saveState(dir, await arm(session, box, away, old, 'resume'))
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

async function look(client: LuxorSandbox, vm: Candidate, dir: string, req: Request, hub: boolean) {
  const sandbox = id(vm.sandboxId)
  const session = await client.get(sandbox)
  try {
    if (session.id !== sandbox) throw new Fault('stale_instance')
    vm.state = session.state
    if (session.state === 'RUNNING') return await updateLease(session, vm, dir, req, hub)
    if (req.action === 'extend') throw new Error('VM already paused')
  } finally {
    session.release()
  }
}

// `direct` is a tick for a machine that the hub is known not to manage.
async function change(
  client: LuxorSandbox,
  vm: Candidate,
  req: Request,
  direct = false
): Promise<unknown> {
  const dir = join(root, vm.name)
  const box = id(vm.boxId)
  const sandbox = id(vm.sandboxId)
  const vouched = async (limitMs?: number) => {
    const hub = localHub(limitMs)
    if ((await hub.box(box)) !== sandbox)
      throw new Fault('stale_instance', 'AgentBox sandbox changed')
    return hub
  }
  return exclusive(dir, async () => {
    if (req.action === 'tick') {
      // A hub that is down, or that no longer knows this machine, changes nothing about whose it
      // is: the local record says so. The tick then deals with the provider alone, and says why.
      let unvouched: unknown = !direct && req.hub === false ? new Fault('hub') : undefined
      const hub =
        !direct &&
        req.hub !== false &&
        (await vouched(within(req, patience.hubMs)).then(
          () => (req.hub = true),
          (error: unknown) => {
            if (timedOut(error)) req.hub = false
            unvouched = error ?? new Fault('hub')
            return false
          }
        ))
      readLease(dir, box, sandbox)
      return (await look(client, vm, dir, req, hub)) ?? unvouched
    }
    // One writer at a time. An authority that holds this lease has to let go of it first.
    await takeBack(key(vm), req.action === 'extend' || req.action === 'reconnect')
    const hub = await vouched()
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
      default:
        return look(client, vm, dir, req, true)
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

// The machine whose lease runs out first comes first. A tick that runs out of time has then
// looked after the ones that could not wait, and the rest are first in line at the next one.
function byUrgency(machines: Candidate[]) {
  const deadline = (vm: Candidate) => {
    try {
      const lease = readLease(join(root, vm.name), id(vm.boxId), id(vm.sandboxId))
      return lease ? Math.min(lease.limitAt, lease.idleAt) : 0
    } catch {
      return 0
    }
  }
  const at = new Map(machines.map((vm) => [vm, deadline(vm)]))
  return [...machines].sort((a, b) => at.get(a)! - at.get(b)!)
}

// Finds out in a few seconds whether the hub answers at all, by asking it about one machine. Its
// list would wait three times as long for a hub that never answers, which is most of a tick.
async function sound(req: Request) {
  const [box] = [...localRecords().values()].flatMap(({ boxId }) => boxId ?? [])
  if (req.hub !== undefined || !box) return
  await Promise.resolve()
    .then(() => localHub(within(req, patience.hubMs)).exists(box))
    .then(
      () => (req.hub = true),
      (error: unknown) => {
        if (timedOut(error)) req.hub = false
      }
    )
}

// Machines of ours that this tick has not looked at: the hub is down, or the provider shows them
// running and nothing manages them. The local rule holds for them all the same, and only the
// provider can still enforce it. Where it cannot be reached either, its last deadline stands.
async function unmanaged(
  client: LuxorSandbox,
  req: Request,
  seen: Set<string>,
  inventory?: Candidate[]
) {
  const ours = [...localRecords()].flatMap(([name, { boxId, sandboxId }]): Candidate[] => {
    if (!boxId || !sandboxId) return []
    const vm: Candidate = { name, boxId, sandboxId, local: true, kind: 'managed' }
    const running = (i: Candidate) => i.sandboxId === sandboxId && i.state === 'RUNNING'
    const mine = !seen.has(key(vm)) && !delegationOf(key(vm))
    return mine && (!inventory || inventory.some(running)) ? [vm] : []
  })
  for (const vm of byUrgency(ours)) {
    if (left(req) <= 0) return
    await change(client, vm, req, true).catch(() => {})
  }
}

// Renew known instances first. Never wait for the entire cloud inventory to protect a live chat.
async function renew(client: LuxorSandbox, req: Request) {
  const renewed = new Map<string, Candidate>()
  const seen = new Set<string>()
  const failures: (ReturnType<typeof failure> & { id: string })[] = []
  const pending = new Set(req.active)
  for (const instance of await reportWork([...pending])) pending.delete(instance)
  if (pending.size) {
    for (const [name, saved] of localRecords()) {
      const { boxId, sandboxId } = saved
      if (!boxId || !sandboxId) continue
      const vm: Candidate = { name, boxId, sandboxId, local: true, kind: 'managed' }
      if (!pending.has(key(vm)) || delegationOf(key(vm))) continue
      // What this tick has no time left for stays pending, which is the truth.
      if (left(req) <= 0) break
      seen.add(key(vm))
      try {
        const problem = await change(client, vm, req)
        if (problem) failures.push({ id: key(vm), ...failure(problem, false) })
        if (vm.state === 'RUNNING') {
          pending.delete(key(vm))
          renewed.set(key(vm), vm)
        }
      } catch {
        // Report unacknowledged activity without losing the remaining renewals.
      }
    }
  }
  return { pending: [...pending], renewed, failures, seen }
}

// Whether the hub or the provider knows anything by this name: a job in flight, a box, a VM.
// Throws when either of them cannot say.
export async function launched(name: string) {
  const client = provider()
  try {
    const found = (await reconcile(client)).filter((vm) => vm.name === name)
    return found.some((vm) => vm.kind !== 'pending' || vm.boxId || vm.sandboxId || vm.jobId)
  } finally {
    client.close()
  }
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
    const { pending, renewed, failures, seen } = await renew(client, req)
    const tick = req.action === 'tick'
    if (tick) await sound(req)
    const listed = req.hub === false ? Promise.reject(new Fault('hub')) : reconcile(client)
    const inventory = await listed.catch(async (error) => {
      // Only a hub that cannot be asked takes the local rule out of this computer's hands. When
      // the hub has answered, it was the provider's list that failed: every deadline is bounded
      // already, and stays.
      if (tick && req.hub !== true) await unmanaged(client, req, seen).catch(() => {})
      throw error
    })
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
    for (const vm of tick ? byUrgency(chosen) : chosen) {
      seen.add(key(vm))
      if (tick && left(req) <= 0) {
        failures.push({ id: key(vm), ...failure(new Fault('busy'), false) })
        continue
      }
      try {
        const problem = await change(client, vm, req)
        if (problem) failures.push({ id: key(vm), ...failure(problem, false) })
      } catch (error) {
        failures.push({ id: key(vm), ...failure(error, false) })
      }
    }
    if (tick) {
      // What is managed and not running needs nothing. Everything else of ours is looked at.
      for (const vm of inventory) if (vm.local && vm.kind === 'managed') seen.add(key(vm))
      await unmanaged(client, req, seen, inventory)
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
