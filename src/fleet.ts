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
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { credentials } from './auth'
import { id, localHub } from './hub'
import {
  arm,
  back,
  bound,
  endOf,
  exclusive,
  hourly,
  policy,
  readLabel,
  readLease,
  saveState
} from './policy'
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
    active: new Set<string>(active)
  }
}
type Request = ReturnType<typeof request>

// What a tick waits for. Orca ends a tick after 45 seconds, and a tick that is cut off has looked
// after nobody. Machines are looked at side by side, so that one which is slow costs only itself:
// the lists and then the slowest machine together stay under that time.
export const patience = {
  hubMs: 5_000,
  pauseMs: 12_000,
  probeMs: 8_000,
  listMs: 10_000,
  machineMs: 28_000,
  turnMs: 2_000
}

// One look at one machine, and whether anybody still waits for what it finds.
type Turn = { waited: boolean }

// Waits no longer than that. What was waited for goes on by itself, because a request to the
// provider cannot be taken back, and it keeps the machine's lock until it has really ended. It is
// told that nobody waits any more.
function limited<T>(ms: number, task: Promise<T>, turn: Turn) {
  let timer: NodeJS.Timeout
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      turn.waited = false
      reject(new Error('This took too long'))
    }, ms)
  })
  return Promise.race([task, late]).finally(() => clearTimeout(timer))
}

// A few at a time, so that a fleet does not all knock at once. One that takes longer than its
// turn goes on beside the next, so that however many are slow, none of them waits for another.
// `task` deals with its own failures.
async function sideBySide<T>(items: T[], task: (item: T) => Promise<void>) {
  const waiting = [...items]
  const begun: Promise<void>[] = []
  const one = async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) {
      const work = task(item)
      begun.push(work)
      await Promise.race([work, delay(patience.turnMs, undefined, { ref: false })])
    }
  }
  await Promise.all(Array.from({ length: 6 }, one))
  await Promise.all(begun)
}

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

const report = z.object({
  active: z.boolean(),
  workedAt: z.number().optional(),
  inputAt: z.number().optional()
})

// Asks the workspace's own runtime when an agent last worked or somebody last typed there, and the
// guest what time it thinks it is: its clock stops while it is paused, so only the difference
// means anything here. No runtime, an error, a timeout or an answer that makes no sense is
// "unknown", which is the same as "nothing recent": only a clear answer keeps a machine running.
//
// `busy` is a program that has not ended, or an agent that has not said that it is done. That can
// be true for ever, of a server or of an agent that was interrupted, so it is worth what a build
// is. Only `at`, the last time somebody or something was heard from, carries past the limit.
async function seenAt(session: Session, dir: string, vm: Candidate) {
  const unknown: { busy: boolean; at?: number } = { busy: false }
  // Only phone access installs that runtime. Without it nothing new runs in the guest.
  if (!existsSync(join(root, 'access', 'state.json'))) return unknown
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
    if (result.exitCode !== 0 || result.status !== 'SUCCEEDED') return unknown
    const lines = Buffer.from(result.stdout).toString().trim().split('\n')
    const clock = lines.pop() ?? ''
    if (!/^\d{1,16}$/.test(clock)) return unknown
    const { active, workedAt, inputAt } = report.parse(JSON.parse(lines.join('\n')))
    // After the guest's own "now" cannot be, and proves nothing.
    const ages = [workedAt, inputAt].map((at) => Number(clock) - (at ?? NaN)).filter((a) => a >= 0)
    return { busy: active, at: ages.length ? Date.now() - Math.min(...ages) : undefined }
  } catch {
    return unknown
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
  hub: boolean,
  turn: Turn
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
  // Nothing takes this machine's lock to give it to an authority. From then on it is not ours.
  const handedOver = () => {
    if (req.action !== 'tick' || !delegationOf(key(vm))) return false
    if (active) throw new Fault('delegated')
    return true
  }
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
    const until = endOf(previous, now)
    const expired = until <= now
    // Ask the machine only near its deadline. After this computer was away that deadline can be
    // long past while an agent or somebody on a phone is still at work there.
    if (until - now <= 180000) {
      // A build defers the idle deadline and never the limit, and so does whatever else is busy
      // there. Both questions are put at once. A build that cannot be asked about is reported while there is time to ask again, and after
      // that it defers nothing.
      const idle = previous.limitAt > until && previous.limitAt > now
      const [{ at: seen, busy }, built] = await Promise.all([
        seenAt(session, dir, vm),
        idle && building(session).catch((error: unknown) => !expired && (error ?? new Error()))
      ])
      // Asking takes time, and an authority may have been given this machine meanwhile.
      if (handedOver()) return
      if (seen !== undefined && seen + policy.idleMs > Math.max(until, now)) {
        reason = 'active'
        since = seen
      } else if (idle && (busy || built === true)) reason = 'refresh'
      else if (built) throw built
      else if (!previous.graceUntil && now - until > back.missedMs) {
        // The provider's own deadline stays as it is, so nothing here can fail and come again.
        saveState(dir, { ...previous, graceUntil: now + back.graceMs })
        return
      } else if (!expired && previous.graceUntil) return
      else if (expired) {
        // A look that took so long that it was given up on has asked a provider too slow to be
        // believed: a question that got lost on the way is not a machine with nobody at work.
        // The next look decides, with its own time.
        if (!turn.waited) throw new Error('This took too long')
        const refused =
          hub &&
          (await Promise.resolve()
            .then(() => localHub(patience.pauseMs).action(box, 'pause'))
            .then(
              () => undefined,
              (error: unknown) => error ?? new Fault('hub')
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
  if (handedOver()) return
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

async function look(
  client: LuxorSandbox,
  vm: Candidate,
  dir: string,
  req: Request,
  hub: boolean,
  turn: Turn
) {
  const sandbox = id(vm.sandboxId)
  const session = await client.get(sandbox)
  try {
    if (session.id !== sandbox) throw new Fault('stale_instance')
    vm.state = session.state
    if (session.state === 'RUNNING') return await updateLease(session, vm, dir, req, hub, turn)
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
  direct = false,
  turn: Turn = { waited: true }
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
      if (delegationOf(key(vm))) return
      let unvouched: unknown
      const hub =
        !direct &&
        (await vouched(patience.hubMs).then(
          () => true,
          (error: unknown) => {
            unvouched = error ?? new Fault('hub')
            return false
          }
        ))
      readLease(dir, box, sandbox)
      return (await look(client, vm, dir, req, hub, turn)) ?? unvouched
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
        return look(client, vm, dir, req, true, turn)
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

// The state in words. Only what the provider said is repeated as running or paused. A machine
// that this computer does not manage is called unattached, and one whose records disagree is
// for a person to look at.
function stateLabel(vm: Candidate, deadline?: number) {
  const minutes = deadline === undefined ? NaN : Math.ceil((deadline - Date.now()) / 60_000)
  const state: Partial<Record<string, string>> = {
    RUNNING: minutes >= 1 && minutes <= 60 ? `Running, pauses in ${minutes} min` : 'Running',
    PAUSED: 'Paused',
    PAUSING: 'Pausing',
    RESUMING: 'Resuming',
    CREATING: 'Starting',
    TERMINATING: 'Shutting down',
    USER_SHUTDOWN: 'Shut down',
    TERMINATED: 'Gone'
  }
  // A machine that this computer is still making is neither attached nor anybody else's yet,
  // whatever the provider already shows of it.
  if (vm.kind === 'pending') return 'Being made'
  const known = state[vm.state ?? '']
  if (known && managed(vm)) return known
  if (known) return known + (vm.kind === 'conflict' ? ', needs review' : ', unattached')
  if (vm.kind === 'missing') return 'Not listed by Luxor'
  return vm.kind === 'conflict' ? 'Needs review' : 'Unknown'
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
      ? Math.min(vm.timeoutAt ?? Infinity, lease ? endOf(lease) : Infinity)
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
    // What a person called the workspace, when whoever made it said so.
    label: readLabel(dir),
    state: vm.state ?? vm.kind.toUpperCase(),
    stateLabel: stateLabel(vm, deadline && Number.isFinite(deadline) ? deadline : undefined),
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

// Whether an authority holds the lease of this machine. A record of that which cannot be read stops
// no list: each machine it could be about fails by itself, when something is to be done with it.
function elsewhere(vm: Candidate, unreadable = false) {
  try {
    return Boolean(delegationOf(key(vm)))
  } catch {
    return unreadable
  }
}

function selected(vm: Candidate, req: Request) {
  if (req.action === 'list') return false
  if (req.action === 'pauseAll') return actionable(vm) && vm.state === 'RUNNING'
  if (req.action === 'tick')
    return vm.kind === 'managed' && vm.state === 'RUNNING' && !elsewhere(vm)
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

// A client that asks the provider nothing more once it was closed, and neither do the sessions
// it gave out. A look that a tick gave up on goes on by itself and can outlive that tick's client:
// what it would ask then has nowhere to go, so it ends there.
function provider() {
  delete process.env.LUXOR_SANDBOX_GATEWAY_URL
  delete process.env.TENKI_SANDBOX_GATEWAY_URL
  const client = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
  let closed = false
  const whileOpen = <T extends object>(
    target: T,
    wrap?: (name: PropertyKey, result: unknown) => unknown
  ): T =>
    new Proxy(target, {
      get(_, name) {
        const value: unknown = Reflect.get(target, name, target)
        // Giving a session back asks nothing, and has to stay possible.
        if (typeof value !== 'function' || name === 'release') return value
        return (...args: unknown[]) => {
          if (target === client && name === 'close') closed = true
          else if (closed) throw new Error('This took too long')
          const result: unknown = value.apply(target, args)
          return wrap ? wrap(name, result) : result
        }
      }
    })
  return whileOpen(client, (name, result) =>
    name === 'get' ? (result as Promise<Session>).then((session) => whileOpen(session)) : result
  )
}

// Machines of ours that a tick does not reach through the hub: its list could not be had, or the
// provider shows them running and nothing manages them. The local rule holds for them all the
// same, and only the provider can still enforce it.
function strays(seen: Set<string>, inventory?: Candidate[]) {
  return [...localRecords()].flatMap(([name, { boxId, sandboxId }]): Candidate[] => {
    if (!boxId || !sandboxId) return []
    const vm: Candidate = { name, boxId, sandboxId, local: true, kind: 'managed' }
    const running = (i: Candidate) => i.sandboxId === sandboxId && i.state === 'RUNNING'
    const mine = !seen.has(key(vm)) && !elsewhere(vm)
    return mine && (!inventory || inventory.some(running)) ? [vm] : []
  })
}

// Renew known instances first. Never wait for the entire cloud inventory to protect a live chat.
async function renew(client: LuxorSandbox, req: Request) {
  const renewed = new Map<string, Candidate>()
  const failures: (ReturnType<typeof failure> & { id: string })[] = []
  const pending = new Set(req.active)
  const ours = [...localRecords()].flatMap(([name, { boxId, sandboxId }]): Candidate[] => {
    if (!boxId || !sandboxId) return []
    const vm: Candidate = { name, boxId, sandboxId, local: true, kind: 'managed' }
    return pending.has(key(vm)) && !elsewhere(vm) ? [vm] : []
  })
  // Chats in machines that an authority holds are reported to it, and no other chat waits for that.
  const none = new Set<string>()
  const told = pending.size ? reportWork([...pending]) : Promise.resolve(none)
  const reported = limited(patience.machineMs, told, { waited: true }).catch(() => none)
  await sideBySide(ours, async (vm) => {
    try {
      const turn = { waited: true }
      const problem = await limited(patience.machineMs, change(client, vm, req, false, turn), turn)
      if (problem) failures.push({ id: key(vm), ...failure(problem, false) })
      if (vm.state === 'RUNNING') {
        pending.delete(key(vm))
        renewed.set(key(vm), vm)
      }
    } catch {
      // Report unacknowledged activity without losing the remaining renewals.
    }
  })
  for (const instance of await reported) pending.delete(instance)
  return { pending: [...pending], renewed, failures }
}

// Whether the hub or the provider knows anything by this name: a job in flight, a box, a VM.
// Throws when either of them cannot say.
export async function launched(name: string) {
  const client = provider()
  try {
    const listed = Promise.resolve().then(() => localHub().inventory(AbortSignal.timeout(15000)))
    const found = (await reconcile(client, listed)).filter((vm) => vm.name === name)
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
    const tick = req.action === 'tick'
    const failures: (ReturnType<typeof failure> & { id: string })[] = []
    // One machine, with the time it gets when it is a tick that looks at it. A machine that only
    // the provider knows as ours is done what can be done for, and nothing is said about it.
    const tend = async (vm: Candidate, direct = false) => {
      try {
        const turn = { waited: true }
        const work = change(client, vm, req, direct, turn)
        const problem = await (tick ? limited(patience.machineMs, work, turn) : work)
        if (problem && !direct) failures.push({ id: key(vm), ...failure(problem, false) })
      } catch (error) {
        if (!direct) failures.push({ id: key(vm), ...failure(error, false) })
      }
    }
    const directly = (machines: Candidate[]) => sideBySide(machines, (vm) => tend(vm, true))
    // The chats start now and are waited for at the end. They do not wait for the lists.
    const renewing = renew(client, req)
    renewing.catch(() => {})
    // The hub's list and the provider's fail separately, and mean different things when they do.
    const boxes = Promise.resolve().then(() =>
      tick ? localHub(patience.hubMs).inventory() : localHub().inventory(AbortSignal.timeout(15000))
    )
    const hubListed = boxes.then(
      () => true,
      () => false
    )
    const listed = reconcile(client, boxes)
    const inventory = await (
      tick ? limited(patience.listMs, listed, { waited: true }) : listed
    ).catch(async (error) => {
      // A hub that cannot list its machines cannot say which of them are ours to pause, so the
      // local records and the provider have to do. When it was the provider's list that failed,
      // every deadline is bounded already, and stays.
      if (tick && !(await hubListed)) await directly(strays(new Set(req.active))).catch(() => {})
      await renewing.catch(() => {})
      throw error
    })
    const chosen = inventory.filter((vm) => selected(vm, req) && !(tick && req.active.has(key(vm))))
    if (req.target && chosen.length !== 1) throw new Fault('stale_instance', 'Stale workspace ID')
    // What is managed and not running needs nothing. Everything else of ours is looked at.
    const seen = new Set([...req.active, ...inventory.filter(managed).map(key)])
    const stray = tick ? strays(seen, inventory) : []
    // Taking a machine back from an authority goes through one connection as this owner, and a
    // second one replaces the first where they meet. Machines that have to be taken back are
    // therefore dealt with one after the other, beside all the rest.
    const held = tick ? [] : chosen.filter((vm) => elsewhere(vm, true))
    const inTurn = async () => {
      for (const vm of held) await tend(vm)
    }
    await Promise.all([
      sideBySide(
        chosen.filter((vm) => !held.includes(vm)),
        (vm) => tend(vm)
      ),
      inTurn(),
      directly(stray)
    ])
    const { pending, renewed, failures: unrenewed } = await renewing
    failures.unshift(...unrenewed)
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
    const remaining = inventory.filter((vm) => vm.state !== 'TERMINATED')
    const billed = req.action === 'tick' ? undefined : await costs(client, remaining)
    const machines = remaining.map((vm) => {
      try {
        // For every machine that can be reached now: the provider shows it running, this computer
        // holds its key, and nothing that was just tried on it failed.
        const sshCommand =
          vm.kind === 'managed' &&
          vm.local &&
          vm.state === 'RUNNING' &&
          existsSync(join(root, vm.name, 'identity')) &&
          !failures.some((f) => f.id === key(vm))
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
