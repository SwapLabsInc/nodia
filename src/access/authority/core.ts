import { createHash } from 'node:crypto'
import { idleMs as defaultIdleMs, windowMs as defaultWindowMs } from '../../policy'
import {
  AccessFault,
  type Binding,
  type OperationView,
  type Params,
  type Reply,
  type Target
} from '../protocol/schema'
import type { Provider, Reading } from './provider'
import type { Ledger, Lease, Operation, Store } from './store'

export type Policy = {
  idleMs: number
  windowMs: number
  // Reports of work this old no longer count as protection.
  lostMs: number
  ownerMs: number
  // How long an unanswered start may stay open before a paused reading settles it as not started.
  startMs: number
  consentMs: number
}
export const defaultPolicy: Policy = {
  idleMs: defaultIdleMs,
  windowMs: defaultWindowMs,
  lostMs: 5 * 60_000,
  ownerMs: 10 * 60_000,
  startMs: 3 * 60_000,
  consentMs: 5 * 60_000
}
type Options = {
  provider: Provider
  store: Store
  now?: () => number
  policy?: Partial<Policy>
  // A check that failed is repeated at the next one, but never in silence.
  trouble?: (error: unknown) => void
}
const keyOf = ({ workspace, incarnation, generation }: Target) =>
  [workspace, incarnation, generation].join('/')
const targetOf = ({ workspace, incarnation, generation }: Target): Target => ({
  workspace,
  incarnation,
  generation
})
const settled = ['attach_ready', 'blocked', 'failed']
const open = (o: Operation) => !settled.includes(o.state)

// The only writer of leases and operations. It records first, asks the provider once, and reports
// an outcome only after reading it back.
export class Authority {
  readonly policy: Policy
  private provider: Provider
  private ledger: Ledger
  private bindings = new Map<string, Binding>()
  private queues = new Map<string, Promise<unknown>>()

  constructor(private options: Options) {
    this.policy = { ...defaultPolicy, ...options.policy }
    this.provider = options.provider
    this.ledger = options.store.read()
  }
  now() {
    const now = Math.max((this.options.now ?? Date.now)(), this.ledger.highestTime)
    this.ledger.highestTime = now
    return now
  }
  private save() {
    this.options.store.save(this.ledger)
  }
  // One change at a time for each machine.
  private exclusive<T>(target: Target, task: () => Promise<T>): Promise<T> {
    const key = keyOf(target)
    const run = (this.queues.get(key) ?? Promise.resolve()).then(task, task)
    this.queues.set(
      key,
      run.catch(() => {})
    )
    return run
  }

  // Bindings come from the owner's newest signed directory, never from a phone or a runtime.
  use(bindings: Binding[]) {
    this.bindings = new Map(bindings.map((b) => [keyOf(b), b]))
    for (const key of Object.keys(this.ledger.leases))
      if (!this.bindings.has(key)) delete this.ledger.leases[key]
    const horizon = this.now() - 7 * 24 * 60 * 60_000
    for (const [id, o] of Object.entries(this.ledger.operations))
      if (!open(o) && o.updatedAt < horizon) delete this.ledger.operations[id]
    this.save()
  }
  private binding(target: Target): Binding {
    const found = this.bindings.get(keyOf(target))
    if (!found)
      throw new AccessFault('stale_target', 'This workspace was replaced or is not managed here')
    if (found.until <= this.now()) throw new AccessFault('expired', 'This permission has ended')
    return found
  }
  private async look(instance: string): Promise<Reading> {
    try {
      return await this.provider.read(instance)
    } catch {
      // No answer is not an answer.
      return { state: 'unknown', hourlyUsd: 0 }
    }
  }

  // Starts from the deadline the machine already has. Taking over never adds time by itself.
  private async adopt(binding: Binding): Promise<Lease | undefined> {
    const key = keyOf(binding)
    const existing = this.ledger.leases[key]
    if (existing && (existing.state !== 'paused' || this.owned(existing))) return existing
    const reading = await this.look(binding.instance)
    if (reading.state !== 'running') return existing
    const now = this.now()
    const until = reading.deadline ?? now + this.policy.idleMs
    const budgetAt = now + binding.budgetMs
    const lease: Lease = {
      ...targetOf(binding),
      instance: binding.instance,
      node: binding.node,
      epoch: (existing?.epoch ?? 0) + 1,
      state: 'armed',
      idleAt: Math.min(until, budgetAt),
      limitAt: Math.min(now + this.policy.windowMs, budgetAt),
      budgetAt,
      appliedAt: reading.deadline ?? 0,
      protected: 'none',
      sequence: existing?.sequence ?? 0
    }
    this.ledger.leases[key] = lease
    this.save()
    return lease
  }
  private view(lease: Lease): Reply<'authority', 'activity'> {
    return {
      epoch: lease.epoch,
      idleAt: lease.idleAt || undefined,
      limitAt: lease.limitAt || undefined,
      protected: lease.state === 'armed' ? lease.protected : 'none',
      ended: lease.ended
    }
  }
  private owned(lease: Lease) {
    return lease.ownerUntil !== undefined && lease.ownerUntil > this.now()
  }

  // The provider's deadline is the backstop. It sits a little behind the idle check here, so input
  // that arrives at the last moment does not lose to it, and it never passes the budget.
  private backstop(lease: Lease) {
    const slack = Math.round(this.policy.idleMs / 15)
    return Math.min(lease.idleAt + slack, lease.limitAt, lease.budgetAt)
  }
  // Sets the provider's own deadline and believes it only once it has been read back.
  private async apply(lease: Lease) {
    const until = this.backstop(lease)
    if (Math.abs(lease.appliedAt - until) <= this.policy.idleMs / 30) return true
    const { epoch } = lease
    await this.provider.setDeadline(lease.instance, until).catch(() => {})
    const reading = await this.look(lease.instance)
    if (lease.epoch !== epoch) return false
    const slack = Math.max(1000, this.policy.idleMs / 90)
    const confirmed =
      reading.state === 'running' &&
      reading.deadline !== undefined &&
      Math.abs(reading.deadline - until) <= slack
    if (confirmed) lease.appliedAt = until
    this.save()
    return confirmed
  }

  activity(from: { node?: string }, report: Params<'authority', 'activity'>) {
    return this.exclusive(report, async () => {
      const binding = this.binding(report)
      if (from.node !== undefined && from.node !== binding.node)
        throw new AccessFault('unauthorized', 'This report is about another workspace')
      const lease = await this.adopt(binding)
      if (!lease) throw new AccessFault('unavailable', 'This workspace is not running')
      // Late, repeated and reordered reports change nothing. The owner's computer has its own clock.
      if (from.node !== undefined) {
        if (report.sequence <= lease.sequence) return this.view(lease)
        lease.sequence = report.sequence
      }
      if (lease.state !== 'armed' || this.owned(lease)) {
        this.save()
        return this.view(lease)
      }
      const now = this.now()
      if (report.kind !== 'unknown') {
        // One idle interval from now, by this clock. A runtime cannot ask for more.
        lease.idleAt = Math.min(now + this.policy.idleMs, lease.budgetAt)
        lease.limitAt = Math.min(Math.max(lease.limitAt, lease.idleAt), lease.budgetAt)
      }
      if (report.kind === 'working') {
        lease.protected = 'active'
        lease.workingAt = now
      } else if (report.kind === 'finished') lease.protected = 'none'
      this.save()
      const applied = await this.apply(lease)
      if (!applied && lease.protected === 'active') {
        lease.protected = 'lost'
        this.save()
      }
      return this.view(lease)
    })
  }

  // Safe to call late, twice or from several schedulers. Each decision is made from what is true now.
  async tick() {
    await Promise.all(
      [...this.bindings.values()].map((binding) =>
        this.exclusive(binding, async () => {
          await this.settle(binding)
          const lease = await this.adopt(binding)
          if (lease) await this.check(lease)
        }).catch((error) => this.options.trouble?.(error))
      )
    )
  }
  private async check(lease: Lease) {
    if (lease.state === 'paused' || this.owned(lease)) return
    if (lease.ownerUntil !== undefined) {
      // The owner's turn is over. Whatever it set is the new starting point.
      delete lease.ownerUntil
      const reading = await this.look(lease.instance)
      if (reading.state === 'running' && reading.deadline) {
        lease.appliedAt = reading.deadline
        lease.idleAt = Math.min(reading.deadline, lease.budgetAt)
      }
      this.save()
    }
    const now = this.now()
    if (lease.protected === 'active' && now - (lease.workingAt ?? 0) > this.policy.lostMs) {
      lease.protected = 'lost'
      this.save()
    }
    if (lease.state === 'armed' && now < Math.min(lease.idleAt, lease.limitAt, lease.budgetAt)) {
      await this.apply(lease)
      return
    }
    lease.ended ??= now >= lease.budgetAt ? 'budget' : 'idle'
    lease.state = 'pausing'
    this.save()
    let reading = await this.look(lease.instance)
    if (reading.state === 'running') {
      await this.provider.pause(lease.instance).catch(() => {})
      reading = await this.look(lease.instance)
    }
    // Only the provider's word ends it. Otherwise the next check asks again.
    if (reading.state === 'paused' || reading.state === 'terminated') {
      lease.state = 'paused'
      lease.protected = 'none'
      this.save()
    }
  }

  async status(target: Target): Promise<Reply<'authority', 'status'>> {
    const binding = this.binding(target)
    const reading = await this.look(binding.instance)
    const lease = this.ledger.leases[keyOf(target)]
    const outstanding = this.outstanding(target)
    const refusal = this.refusal(binding, reading)
    return {
      ...targetOf(binding),
      observed: { value: reading.state, source: 'provider', at: this.now() },
      canWake: refusal === undefined && !outstanding,
      reason: refusal,
      hourlyUsd: reading.hourlyUsd || undefined,
      maxLeaseMs: Math.min(binding.maxLeaseMs, binding.budgetMs),
      lease: lease && this.view(lease),
      outstanding: outstanding && this.show(outstanding)
    }
  }
  // Why this machine may not be started now. Asking costs nothing and changes nothing.
  private refusal(binding: Binding, reading: Reading): string | undefined {
    const { boundedResume } = this.provider
    if (!binding.wake) return 'Starting this workspace from a phone is not allowed.'
    if (!boundedResume.supported) return boundedResume.reason
    if (binding.account && reading.account && binding.account !== reading.account)
      return 'This workspace moved to another provider account.'
    if (reading.state === 'unknown') return 'The provider did not answer.'
    if (reading.state !== 'paused') return 'This workspace is not paused.'
    if (reading.retentionUntil !== undefined && reading.retentionUntil <= this.now())
      return 'The provider no longer keeps this paused workspace.'
    return
  }
  private outstanding(target: Target) {
    const key = keyOf(target)
    return Object.values(this.ledger.operations).find((o) => keyOf(o) === key && open(o))
  }
  private show(o: Operation): OperationView {
    return {
      operation: o.operation,
      ...targetOf(o),
      state: o.state,
      reason: o.reason,
      mayBeBilling: o.mayBeBilling,
      deadline: o.deadline,
      updatedAt: o.updatedAt
    }
  }
  private mark(o: Operation, change: Partial<Operation>) {
    Object.assign(o, change, { updatedAt: this.now() })
    this.save()
  }

  wake(device: string, request: Params<'authority', 'wake'>): Promise<OperationView> {
    return this.exclusive(request, async () => {
      const { operation: id, consent } = request
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            device,
            keyOf(request),
            consent.maxLeaseMs,
            consent.hourlyUsd,
            consent.at
          ])
        )
        .digest('hex')
      const known = this.ledger.operations[id]
      if (known) {
        if (known.fingerprint !== fingerprint)
          throw new AccessFault('conflict', 'This request was already used for something else')
        await this.settle(known)
        return this.show(known)
      }
      const binding = this.binding(request)
      await this.settle(binding)
      // A second tap, or another phone, follows the start that is already under way.
      const running = this.outstanding(request)
      if (running) return this.show(running)

      const held = this.ledger.leases[keyOf(request)]
      if (held && this.owned(held))
        throw new AccessFault('unavailable', 'Your computer is changing this workspace right now')

      const now = this.now()
      const reading = await this.look(binding.instance)
      const longest = Math.min(binding.maxLeaseMs, binding.budgetMs)
      const refusal =
        this.refusal(binding, reading) ??
        (Math.abs(now - consent.at) > this.policy.consentMs
          ? 'This confirmation is too old. Confirm again.'
          : reading.hourlyUsd > consent.hourlyUsd + 1e-9 || consent.maxLeaseMs > longest
            ? 'The price or time limit changed. Check it and confirm again.'
            : undefined)
      const created: Operation = {
        operation: id,
        ...targetOf(request),
        device,
        fingerprint,
        state: refusal === undefined ? 'pending' : 'blocked',
        reason: refusal,
        mayBeBilling: false,
        createdAt: now,
        updatedAt: now
      }
      this.ledger.operations[id] = created
      if (refusal !== undefined) {
        this.save()
        return this.show(created)
      }
      const key = keyOf(request)
      const before = this.ledger.leases[key]
      const budgetAt = now + consent.maxLeaseMs
      const lease: Lease = {
        ...targetOf(request),
        instance: binding.instance,
        node: binding.node,
        epoch: (before?.epoch ?? 0) + 1,
        state: 'armed',
        idleAt: Math.min(now + this.policy.idleMs, budgetAt),
        limitAt: Math.min(now + this.policy.windowMs, budgetAt),
        budgetAt,
        appliedAt: 0,
        protected: 'none',
        sequence: before?.sequence ?? 0
      }
      this.ledger.leases[key] = lease
      const deadline = this.backstop(lease)
      // Everything needed to finish or undo this is on disk before the provider hears of it.
      this.mark(created, { submittedAt: now, mayBeBilling: true, deadline })
      await this.provider.resume(binding.instance, deadline).catch(() => {})
      await this.settle(created)
      return this.show(created)
    })
  }
  operation(id: string): Promise<OperationView> {
    const found = this.ledger.operations[id]
    if (!found) throw new AccessFault('not_found', 'Unknown request')
    return this.exclusive(found, async () => {
      await this.settle(found)
      return this.show(found)
    })
  }

  // Finds out what became of a start. It never submits a second one.
  private async settle(target: Target) {
    const operation = this.outstanding(target)
    if (!operation || operation.state === 'running_unverified') return
    const binding = this.bindings.get(keyOf(target))
    const lease = this.ledger.leases[keyOf(target)]
    if (!binding || !lease || operation.submittedAt === undefined) {
      this.mark(operation, {
        state: 'failed',
        reason: 'This workspace changed. Nothing was started.',
        mayBeBilling: operation.submittedAt !== undefined
      })
      return
    }
    const reading = await this.look(binding.instance)
    if (reading.state === 'running') {
      if (await this.apply(lease)) {
        this.mark(operation, { state: 'running_unverified', deadline: lease.appliedAt })
        return
      }
      // Without a confirmed limit it does not keep running.
      await this.provider.pause(binding.instance).catch(() => {})
      const after = await this.look(binding.instance)
      const stopped = after.state === 'paused' || after.state === 'terminated'
      if (stopped) lease.state = 'paused'
      this.mark(operation, {
        state: stopped ? 'failed' : 'unknown',
        reason: stopped
          ? 'Its time limit could not be set, so it was paused again.'
          : 'Its time limit could not be confirmed.',
        mayBeBilling: !stopped
      })
      return
    }
    const waited = this.now() - operation.submittedAt
    if (reading.state === 'paused' && waited > this.policy.startMs) {
      lease.state = 'paused'
      this.mark(operation, {
        state: 'failed',
        reason: 'The provider did not start it.',
        mayBeBilling: false
      })
    } else if (reading.state === 'terminated') {
      lease.state = 'paused'
      this.mark(operation, {
        state: 'failed',
        reason: 'The provider ended this workspace.',
        mayBeBilling: false
      })
    } else if (reading.state === 'unknown') this.mark(operation, { state: 'unknown' })
    else if (operation.state === 'unknown') this.mark(operation, { state: 'pending' })
  }
  // Starts that wait for proof that the right machine is usable.
  unverified(): { target: Target; node: string }[] {
    return Object.values(this.ledger.operations)
      .filter((o) => o.state === 'running_unverified')
      .flatMap((o) => {
        const binding = this.bindings.get(keyOf(o))
        return binding ? [{ target: targetOf(o), node: binding.node }] : []
      })
  }
  // The runtime of exactly this target has just answered a fresh challenge.
  verified(target: Target) {
    const operation = this.outstanding(target)
    if (operation?.state === 'running_unverified') this.mark(operation, { state: 'attach_ready' })
  }

  reclaim(target: Target): Promise<Reply<'authority', 'reclaim'>> {
    return this.exclusive(target, async () => {
      const binding = this.binding(target)
      await this.settle(binding)
      // A paused machine has no lease yet. The owner still gets it to itself.
      const now = this.now()
      const lease = ((await this.adopt(binding)) ?? this.ledger.leases[keyOf(target)]) || {
        ...targetOf(binding),
        instance: binding.instance,
        node: binding.node,
        epoch: 0,
        state: 'paused',
        idleAt: 0,
        limitAt: 0,
        budgetAt: now + binding.budgetMs,
        appliedAt: 0,
        protected: 'none',
        sequence: 0
      }
      this.ledger.leases[keyOf(target)] = lease
      const outstanding = this.outstanding(target)
      if (outstanding && outstanding.state !== 'running_unverified')
        throw new AccessFault('conflict', 'A start is still being confirmed. Try again shortly.')
      lease.epoch++
      lease.ownerUntil = now + this.policy.ownerMs
      this.save()
      return { lease: this.view(lease), outstanding: outstanding && this.show(outstanding) }
    })
  }
  leaseOf(target: Target) {
    return this.ledger.leases[keyOf(target)]
  }
}
