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
  // A provider that takes longer than this has not answered. What it was asked may still happen.
  callMs: number
}
export const defaultPolicy: Policy = {
  idleMs: defaultIdleMs,
  windowMs: defaultWindowMs,
  lostMs: 5 * 60_000,
  ownerMs: 10 * 60_000,
  startMs: 3 * 60_000,
  consentMs: 5 * 60_000,
  callMs: 20_000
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
const hour = 60 * 60_000
const day = 24 * hour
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
  // Permissions are judged by a clock that never runs backwards.
  now() {
    this.ledger.highestTime = Math.max(this.clock(), this.ledger.highestTime)
    return this.ledger.highestTime
  }
  // Leases follow the real one, so that a clock that was wrong for a moment does not buy hours.
  private clock() {
    return (this.options.now ?? Date.now)()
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
  // Returns once nothing decided under the previous ones can still reach the provider.
  async use(bindings: Binding[]) {
    const before = this.bindings
    this.bindings = new Map(bindings.map((b) => [keyOf(b), b]))
    const now = this.clock()
    for (const [key, lease] of Object.entries(this.ledger.leases)) {
      if (this.bindings.has(key)) continue
      // Kept, because a single incomplete listing must not hand out a second budget.
      lease.lostAt ??= now
      // Whoever had it keeps the rest of the turn.
      lease.ownerUntil = Math.max(lease.ownerUntil ?? 0, now)
      if (now - lease.lostAt > 30 * day) delete this.ledger.leases[key]
    }
    for (const [id, o] of Object.entries(this.ledger.operations))
      if (!open(o) && o.updatedAt < now - 7 * day) delete this.ledger.operations[id]
    this.save()
    await Promise.all([...before.keys()].map((key) => this.queues.get(key)))
  }
  private binding(target: Target): Binding {
    const found = this.bindings.get(keyOf(target))
    if (!found)
      throw new AccessFault('stale_target', 'This workspace was replaced or is not managed here')
    if (found.until <= this.now()) throw new AccessFault('expired', 'This permission has ended')
    return found
  }
  // Asked again right before every change, because the answer can change while the provider thinks.
  private mine(target: Target) {
    const found = this.bindings.get(keyOf(target))
    return found !== undefined && found.until > this.now()
  }
  private async limited<T>(call: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        call,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('No answer')), this.policy.callMs)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  private async look(instance: string): Promise<Reading> {
    try {
      return await this.limited(this.provider.read(instance))
    } catch {
      // No answer is not an answer.
      return { state: 'unknown', hourlyUsd: 0 }
    }
  }

  // The lease of a running machine. A machine that is new here, or that the owner had to itself, starts
  // from the deadline it has. Taking over never adds time by itself.
  private async hold(binding: Binding): Promise<Lease | undefined> {
    const key = keyOf(binding)
    const existing = this.ledger.leases[key]
    const turnOver = existing?.ownerUntil !== undefined && !this.owned(existing)
    if (existing && !turnOver && (existing.state !== 'paused' || this.owned(existing)))
      return this.bounded(existing, binding)
    const reading = await this.look(binding.instance)
    if (reading.state === 'paused' || reading.state === 'terminated') {
      if (existing) this.stopped(existing)
      return existing
    }
    // Not knowing is no reason to act on what was true before the owner's turn.
    if (reading.state !== 'running') return
    const now = this.clock()
    const away = existing?.lostAt !== undefined && now - existing.lostAt > hour
    const same =
      existing &&
      existing.state !== 'paused' &&
      !existing.fresh &&
      !(away && existing.budgetAt <= now)
    const budgetAt = same ? existing.budgetAt : now + binding.budgetMs
    const lease: Lease = {
      ...targetOf(binding),
      instance: binding.instance,
      node: binding.node,
      epoch: (existing?.epoch ?? 0) + 1,
      state: 'armed',
      idleAt: reading.deadline ?? now + this.policy.idleMs,
      limitAt: same ? existing.limitAt : now + this.policy.windowMs,
      budgetAt,
      appliedAt: reading.deadline ?? 0,
      protected: 'none',
      sequence: existing?.sequence ?? 0
    }
    this.ledger.leases[key] = this.bounded(lease, binding)
    this.save()
    return lease
  }
  // No lease reaches further than its own rules allow from this moment, whatever wrote it.
  private bounded(lease: Lease, binding: Binding) {
    const now = this.clock()
    lease.budgetAt = Math.min(lease.budgetAt, now + binding.budgetMs)
    lease.idleAt = Math.min(lease.idleAt, now + this.policy.idleMs, lease.budgetAt)
    lease.limitAt = Math.min(Math.max(lease.limitAt, lease.idleAt), now + 7 * day, lease.budgetAt)
    return lease
  }
  private stopped(lease: Lease) {
    lease.state = 'paused'
    lease.protected = 'none'
    delete lease.ownerUntil
    delete lease.lostAt
    this.save()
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
    return lease.ownerUntil !== undefined && lease.ownerUntil > this.clock()
  }

  // The provider's deadline is the backstop. It sits a little behind the idle check here, so input
  // that arrives at the last moment does not lose to it, and it never passes the budget.
  private backstop(lease: Lease) {
    const slack = Math.round(this.policy.idleMs / 15)
    return Math.min(lease.idleAt + slack, lease.limitAt, lease.budgetAt)
  }
  // Sets the provider's own deadline and believes it only once it has been read back.
  private async apply(lease: Lease, reading?: Reading) {
    const until = this.backstop(lease)
    const slack = Math.max(1000, this.policy.idleMs / 90)
    const fits = (r: Reading) =>
      r.state === 'running' && r.deadline !== undefined && Math.abs(r.deadline - until) <= slack
    let now = reading ?? (await this.look(lease.instance))
    // During the owner's turn this service may add time for work, and do nothing else.
    const later = !this.owned(lease) || (now.deadline ?? 0) < until
    if (now.state === 'running' && !fits(now) && later && this.mine(lease)) {
      await this.limited(this.provider.setDeadline(lease.instance, until)).catch(() => {})
      now = await this.look(lease.instance)
    }
    if (now.state === 'paused' || now.state === 'terminated') this.stopped(lease)
    const confirmed = fits(now) || (this.owned(lease) && (now.deadline ?? 0) >= until)
    if (confirmed) lease.appliedAt = now.deadline!
    this.save()
    return confirmed
  }

  activity(from: { node?: string }, report: Params<'authority', 'activity'>) {
    return this.exclusive(report, async () => {
      const binding = this.binding(report)
      const { node } = from
      if (node !== undefined && node !== binding.node)
        throw new AccessFault('unauthorized', 'This report is about another workspace')
      const lease = await this.hold(binding)
      if (!lease) throw new AccessFault('unavailable', 'This workspace is not running')
      // Late, repeated and reordered reports change nothing. The owner's computer has its own clock.
      if (node !== undefined) {
        if (report.sequence <= lease.sequence) return this.view(lease)
        lease.sequence = report.sequence
      }
      const now = this.clock()
      const work = report.kind === 'input' || report.kind === 'working'
      if (lease.state === 'paused' || now >= lease.budgetAt) {
        this.save()
        return this.view(lease)
      }
      // A pause that has not happened yet is called off by somebody who is clearly there.
      if (lease.state === 'pausing' && work) {
        lease.state = 'armed'
        delete lease.ended
      }
      if (report.kind !== 'unknown') {
        // One idle interval from now, by this clock. A runtime cannot ask for more.
        lease.idleAt = now + this.policy.idleMs
        this.bounded(lease, binding)
      }
      if (report.kind === 'working') {
        lease.protected = 'active'
        lease.workingAt = now
      } else if (report.kind === 'finished') lease.protected = 'none'
      this.save()
      if (lease.state === 'armed' && !(await this.apply(lease)) && lease.protected === 'active') {
        lease.protected = 'lost'
        this.save()
      }
      return this.view(lease)
    })
  }

  // Safe to call late, twice or from several schedulers. Each decision is made from what is true now.
  async tick() {
    // A start made here is followed to its end even if the machine is no longer managed here.
    const adrift = Object.values(this.ledger.operations).filter(
      (o) => open(o) && !this.bindings.has(keyOf(o))
    )
    await Promise.all([
      ...adrift.map((o) => this.exclusive(o, () => this.settle(o)).catch(() => {})),
      ...[...this.bindings.values()].map((binding) =>
        this.exclusive(binding, async () => {
          await this.settle(binding)
          if (!this.mine(binding)) return
          const lease = await this.hold(binding)
          if (lease) await this.check(lease)
        }).catch((error) => this.options.trouble?.(error))
      )
    ])
  }
  private async check(lease: Lease) {
    if (lease.state === 'paused' || this.owned(lease)) return
    const now = this.clock()
    if (lease.protected === 'active' && now - (lease.workingAt ?? 0) > this.policy.lostMs) {
      lease.protected = 'lost'
      this.save()
    }
    let reading = await this.look(lease.instance)
    const due = Math.min(lease.idleAt, lease.limitAt, lease.budgetAt)
    if (lease.state === 'armed' && this.clock() < due) {
      // Also finds a machine that stopped by itself, and a deadline that a late request changed.
      if (reading.state !== 'unknown') await this.apply(lease, reading)
      return
    }
    lease.ended ??= now >= lease.budgetAt ? 'budget' : 'idle'
    lease.state = 'pausing'
    this.save()
    if (reading.state === 'running' && this.mine(lease)) {
      await this.limited(this.provider.pause(lease.instance)).catch(() => {})
      reading = await this.look(lease.instance)
    }
    // Only the provider's word ends it. Otherwise the next check asks again.
    if (reading.state === 'paused' || reading.state === 'terminated') this.stopped(lease)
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

  // `allowed` says whether this phone may still do this. It is asked again at the last moment.
  wake(
    device: string,
    request: Params<'authority', 'wake'>,
    allowed: () => boolean = () => true
  ): Promise<OperationView> {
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

      const reading = await this.look(binding.instance)
      const now = this.clock()
      const longest = Math.min(binding.maxLeaseMs, binding.budgetMs)
      const refusal =
        this.refusal(binding, reading) ??
        (!allowed() || !this.mine(binding)
          ? 'This phone may not start workspaces any more.'
          : Math.abs(now - consent.at) > this.policy.consentMs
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
      await this.limited(this.provider.resume(binding.instance, deadline)).catch(() => {})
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
    const lease = this.ledger.leases[keyOf(target)]
    if (!operation) return
    if (!lease || operation.submittedAt === undefined) {
      const submitted = operation.submittedAt !== undefined
      this.mark(operation, {
        state: submitted ? 'unknown' : 'failed',
        reason: submitted ? 'Check this workspace on your computer.' : 'Nothing was started.',
        mayBeBilling: submitted
      })
      return
    }
    // Whoever may use this machine now, a start made here is followed until its outcome is known.
    const { instance } = lease
    const ended = (reason: string) => {
      this.stopped(lease)
      this.mark(operation, { state: 'failed', reason, mayBeBilling: false })
    }
    const reading = await this.look(instance)
    if (operation.state === 'running_unverified') {
      if (reading.state === 'paused' || reading.state === 'terminated')
        ended('It was paused again before it answered.')
      return
    }
    if (reading.state === 'running') {
      if (await this.applyStarted(lease)) {
        this.mark(operation, {
          state: 'running_unverified',
          reason: undefined,
          deadline: lease.appliedAt
        })
        return
      }
      // Without a confirmed limit it does not keep running.
      await this.limited(this.provider.pause(instance)).catch(() => {})
      const after = await this.look(instance)
      if (after.state === 'paused' || after.state === 'terminated')
        return ended('Its time limit could not be set, so it was paused again.')
      this.mark(operation, {
        state: 'unknown',
        reason: 'Its time limit could not be confirmed.',
        mayBeBilling: true
      })
      return
    }
    const waited = this.clock() - operation.submittedAt
    if (reading.state === 'terminated') ended('The provider ended this workspace.')
    else if (reading.state === 'paused' && waited > this.policy.startMs)
      ended('The provider did not start it.')
    else if (reading.state === 'unknown') this.mark(operation, { state: 'unknown' })
    else if (operation.state === 'unknown') this.mark(operation, { state: 'pending' })
  }
  // A limit on a machine that was just started here is owed even if permission ended meanwhile.
  private async applyStarted(lease: Lease) {
    const until = this.backstop(lease)
    await this.limited(this.provider.setDeadline(lease.instance, until)).catch(() => {})
    const { state, deadline } = await this.look(lease.instance)
    const slack = Math.max(1000, this.policy.idleMs / 90)
    if (state !== 'running' || deadline === undefined || Math.abs(deadline - until) > slack)
      return false
    lease.appliedAt = deadline
    this.save()
    return true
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

  // Hands the machine to the owner's computer. Asking again renews the turn.
  reclaim(target: Target, fresh = false): Promise<Reply<'authority', 'reclaim'>> {
    return this.exclusive(target, async () => {
      const binding = this.binding(target)
      await this.settle(binding)
      const outstanding = this.outstanding(target)
      if (outstanding && outstanding.state !== 'running_unverified')
        throw new AccessFault('conflict', 'A start is still being confirmed. Try again shortly.')
      const now = this.clock()
      const key = keyOf(target)
      // A paused machine may have no lease yet. The owner still gets it to itself.
      const lease = ((await this.hold(binding)) ?? this.ledger.leases[key]) || {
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
      this.ledger.leases[key] = lease
      lease.epoch++
      lease.ownerUntil = now + this.policy.ownerMs
      if (fresh) lease.fresh = true
      this.save()
      return { lease: this.view(lease), outstanding: outstanding && this.show(outstanding) }
    })
  }
  leaseOf(target: Target) {
    return this.ledger.leases[keyOf(target)]
  }
}
