import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Authority } from '../../src/access/authority/core'
import { FakeCloud, fakeProvider } from '../../src/access/authority/fake'
import { memoryStore } from '../../src/access/authority/store'
import { AccessFault, type Binding, type Params } from '../../src/access/protocol/schema'
import { targetOf } from './network'

const minute = 60_000
const node = 'n'.repeat(43)
const target = targetOf(1)
const code = (expected: string) => (error: unknown) =>
  error instanceof AccessFault && error.code === expected

function world(binding: Partial<Binding> = {}, machine: Parameters<FakeCloud['add']>[1] = {}) {
  let now = 1_800_000_000_000
  const cloud = new FakeCloud(() => now)
  cloud.add('box.sb', {
    deadline: machine.state === 'paused' ? undefined : now + 15 * minute,
    ...machine
  })
  const store = memoryStore()
  const bound: Binding = {
    ...target,
    node,
    provider: 'fake',
    instance: 'box.sb',
    wake: true,
    maxLeaseMs: 120 * minute,
    budgetMs: 600 * minute,
    until: now + 7 * 24 * 60 * minute,
    ...binding
  }
  const make = (bounded = true) => {
    const a = new Authority({
      provider: fakeProvider((call, i, at) => cloud.call(call, i, at), bounded),
      store,
      now: () => now
    })
    a.use([bound])
    return a
  }
  let sequence = 0
  const report = (kind: Params<'authority', 'activity'>['kind'], over: object = {}) => ({
    ...target,
    kind,
    sequence: ++sequence,
    at: now,
    ...over
  })
  return {
    cloud,
    make,
    bound,
    report,
    pass: (ms: number) => void (now += ms),
    now: () => now,
    tap: (operation: string, over: object = {}) => ({
      operation: 'op-' + operation.padStart(32, '0'),
      ...target,
      consent: { maxLeaseMs: 60 * minute, hourlyUsd: 0.5, at: now, ...over }
    })
  }
}

test('work keeps a machine up past the idle interval, and the end of work pauses it once', async () => {
  const w = world()
  const a = w.make()
  await a.tick()
  for (let i = 0; i < 90; i++) {
    await a.activity({ node }, w.report('working'))
    w.pass(minute)
    await a.tick()
  }
  assert.equal(w.cloud.machine('box.sb').state, 'running')
  const { idleAt } = await a.activity({ node }, w.report('finished'))
  // Looking, connecting and repeated or older reports do not move the clock.
  for (let i = 0; i < 14; i++) {
    w.pass(minute)
    await a.status(target)
    await a.activity({ node }, w.report('unknown'))
    await a.activity({ node }, w.report('working', { sequence: 3 }))
    await a.tick()
  }
  assert.equal(a.leaseOf(target)!.idleAt, idleAt)
  assert.equal(w.cloud.machine('box.sb').state, 'running')
  w.pass(minute)
  await Promise.all([a.tick(), a.tick()])
  await a.tick()
  assert.equal(w.cloud.machine('box.sb').state, 'paused')
  assert.ok(w.cloud.calls.pause <= 1)
  assert.equal(a.leaseOf(target)!.ended, 'idle')
})

test('silence is not work, and no report outlives the approved budget', async () => {
  const w = world({ budgetMs: 60 * minute })
  const a = w.make()
  await a.activity({ node }, w.report('working'))
  const before = a.leaseOf(target)!.idleAt
  w.pass(6 * minute)
  await a.tick()
  assert.equal((await a.status(target)).lease!.protected, 'lost')
  assert.equal(a.leaseOf(target)!.idleAt, before)
  // Reports resume. A runtime that claims to be busy for ever still stops at the budget.
  for (let i = 0; i < 70; i++) {
    await a.activity({ node }, w.report('working')).catch(() => {})
    w.pass(minute)
    await a.tick()
  }
  assert.equal(w.cloud.machine('box.sb').state, 'paused')
  assert.ok(w.cloud.ranMs('box.sb') <= 60 * minute)
  assert.equal(a.leaseOf(target)!.ended, 'budget')
  await assert.rejects(
    a.activity({ node: 'x'.repeat(43) }, w.report('working')),
    code('unauthorized')
  )
  await assert.rejects(
    a.activity({ node }, w.report('working', targetOf(1, 2))),
    code('stale_target')
  )
})

test('input that arrives first always beats a scheduled pause', async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(15 * minute - 1)
  const input = a.activity({ node }, w.report('input'))
  w.pass(1)
  // This check was due by the old deadline. It has to look again before it acts.
  await Promise.all([input, a.tick()])
  assert.equal(w.cloud.machine('box.sb').state, 'running')
  assert.equal(w.cloud.calls.pause, 0)
  // Hours late, and delivered three times.
  w.pass(5 * 60 * minute)
  await Promise.all([a.tick(), a.tick(), a.tick()])
  assert.equal(w.cloud.machine('box.sb').state, 'paused')
})

test('a lost pause reply is not reported as paused until the provider says so', async () => {
  const w = world({}, { deadline: undefined })
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(16 * minute)
  w.cloud.machine('box.sb').deadline = undefined
  w.cloud.machine('box.sb').state = 'running'
  w.cloud.trouble = [
    { call: 'pause', how: 'refuse', times: 1 },
    { call: 'read', how: 'lose-reply', times: 0 }
  ]
  await a.tick()
  assert.equal(a.leaseOf(target)!.state, 'pausing')
  assert.equal(w.cloud.machine('box.sb').state, 'running')
  // The next pause works, but nobody hears about it.
  w.cloud.trouble = [
    { call: 'pause', how: 'lose-reply', times: 1 },
    { call: 'read', how: 'refuse', times: 0 }
  ]
  await a.tick()
  assert.equal(w.cloud.machine('box.sb').state, 'paused')
  assert.equal(a.leaseOf(target)!.state, 'paused')
  w.cloud.trouble = [{ call: 'read', how: 'refuse', times: 9 }]
  assert.equal((await a.status(target)).observed.value, 'unknown')
})

test('taps in any number start one machine once', async () => {
  const w = world({}, { state: 'paused' })
  const a = w.make()
  const same = w.tap('1')
  const all = await Promise.all([
    ...Array.from({ length: 10 }, () => a.wake('phone', same)),
    ...Array.from({ length: 10 }, (_, i) => a.wake('phone', w.tap(String(i + 2))))
  ])
  assert.equal(w.cloud.calls.resume, 1)
  assert.deepEqual([...new Set(all.map((o) => o.operation))], [same.operation])
  assert.equal(all[0].state, 'running_unverified')
  await assert.rejects(
    a.wake('phone', { ...same, consent: { ...same.consent, maxLeaseMs: 1 } }),
    code('conflict')
  )
  // Reports are not proof. Only a fresh answer from the runtime of this generation is.
  await a.activity({ node }, w.report('working'))
  assert.equal((await a.operation(same.operation)).state, 'running_unverified')
  a.verified(targetOf(1, 2))
  assert.equal((await a.operation(same.operation)).state, 'running_unverified')
  a.verified(target)
  assert.equal((await a.operation(same.operation)).state, 'attach_ready')
  assert.equal(w.cloud.machine('box.sb').deadline, w.now() + 16 * minute)
  for (let i = 0; i < 70; i++) {
    await a.activity({ node }, w.report('working')).catch(() => {})
    w.pass(minute)
    await a.tick()
  }
  // The person approved an hour, not whatever the work would like.
  assert.ok(w.cloud.ranMs('box.sb') <= 60 * minute)
})

test('nothing is started when anything about the request is not as approved', async () => {
  const cases: [string, ReturnType<typeof world>, boolean, object][] = [
    ['not allowed', world({ wake: false }, { state: 'paused' }), true, {}],
    ['unbounded provider', world({}, { state: 'paused' }), false, {}],
    ['retention over', world({}, { state: 'paused', retentionUntil: 1 }), true, {}],
    ['price went up', world({}, { state: 'paused', hourlyUsd: 0.9 }), true, {}],
    ['longer than allowed', world({}, { state: 'paused' }), true, { maxLeaseMs: 9000 * minute }],
    ['old confirmation', world({}, { state: 'paused' }), true, { at: 5 }],
    [
      'another account',
      world({ account: 'a'.repeat(64) }, { state: 'paused', account: 'b'.repeat(64) }),
      true,
      {}
    ]
  ]
  for (const [name, w, bounded, consent] of cases) {
    const o = await w.make(bounded).wake('phone', w.tap('1', consent))
    assert.equal(o.state, 'blocked', name)
    assert.equal(o.mayBeBilling, false, name)
    const { resume, setDeadline, pause } = w.cloud.calls
    assert.deepEqual([resume, setDeadline, pause], [0, 0, 0], name)
  }
  const w = world({}, { state: 'paused' })
  const a = w.make()
  await assert.rejects(a.wake('phone', { ...w.tap('1'), ...targetOf(1, 2) }), code('stale_target'))
  a.use([])
  await assert.rejects(a.wake('phone', w.tap('2')), code('stale_target'))
  assert.equal(w.cloud.calls.resume, 0)
})

test('a start whose outcome is unknown stays unknown, and is never submitted again', async () => {
  const w = world({}, { state: 'paused' })
  const a = w.make()
  w.cloud.trouble = [
    { call: 'resume', how: 'lose-reply', times: 1 },
    { call: 'setDeadline', how: 'refuse', times: 9 },
    { call: 'pause', how: 'refuse', times: 9 }
  ]
  w.cloud.bounded = false
  const tap = w.tap('1')
  const first = await a.wake('phone', tap)
  // It runs without a limit and could not be stopped. That has to be said, not smoothed over.
  assert.deepEqual([first.state, first.mayBeBilling], ['unknown', true])
  w.cloud.trouble = []
  const later = await a.wake('phone', tap)
  assert.equal(w.cloud.calls.resume, 1)
  assert.equal(later.state, 'running_unverified')
  assert.ok(w.cloud.machine('box.sb').deadline)

  const refused = world({}, { state: 'paused' })
  const b = refused.make()
  refused.cloud.trouble = [{ call: 'resume', how: 'refuse', times: 1 }]
  assert.equal((await b.wake('phone', refused.tap('1'))).state, 'pending')
  refused.pass(4 * minute)
  const settled = await b.operation(refused.tap('1').operation)
  assert.deepEqual(
    [settled.state, settled.mayBeBilling, refused.cloud.calls.resume],
    ['failed', false, 1]
  )
})

test("the owner's turn: nothing is stopped or shortened, and work still adds time", async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(7 * minute)
  // A checkpoint, say: the machine is claimed, and nothing sets a new deadline.
  const { lease } = await a.reclaim(target)
  assert.ok(lease.epoch >= 2)
  await a.tick()
  const left = () => (w.cloud.machine('box.sb').deadline! - w.now()) / minute
  assert.equal(Math.round(left()), 9)
  await a.activity({}, w.report('working'))
  assert.equal(Math.round(left()), 16)
  // The owner sets a longer deadline by hand. Reports during the turn never pull it back.
  w.cloud.machine('box.sb').deadline = w.now() + 40 * minute
  await a.activity({ node }, w.report('working'))
  await a.tick()
  assert.equal(Math.round(left()), 40)
  assert.equal(w.cloud.calls.pause, 0)
})

test("the end of the owner's turn starts from what is true then", async () => {
  // One unanswered reading at that moment is no reason to pause a machine with time left.
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(5 * minute)
  await a.reclaim(target)
  w.cloud.machine('box.sb').deadline = w.now() + 15 * minute
  w.pass(10 * minute + 1)
  w.cloud.trouble = [{ call: 'read', how: 'refuse', times: 1 }]
  await a.tick()
  await a.tick()
  assert.equal(w.cloud.calls.pause, 0)
  assert.equal(w.cloud.machine('box.sb').state, 'running')

  // Paused and started again by hand near the end of a budget: that is a new one.
  const v = world({ budgetMs: 60 * minute })
  const b = v.make()
  for (let i = 0; i < 59; i++) {
    await b.activity({ node }, v.report('working'))
    v.pass(minute)
  }
  await b.reclaim(target, true)
  v.cloud.machine('box.sb').deadline = v.now() + 15 * minute
  for (let i = 0; i < 40; i++) {
    v.pass(minute)
    await b.activity({ node }, v.report('working'))
    await b.tick()
  }
  assert.equal(v.cloud.machine('box.sb').state, 'running')
  // A checkpoint is not. The approved hour still ends when it was going to.
  const u = world({ budgetMs: 60 * minute })
  const c = u.make()
  for (let i = 0; i < 90; i++) {
    if (i === 30) await c.reclaim(target)
    await c.activity({ node }, u.report('working')).catch(() => {})
    u.pass(minute)
    await c.tick()
  }
  assert.ok(u.cloud.ranMs('box.sb') <= 60 * minute, String(u.cloud.ranMs('box.sb') / minute))
})

test('somebody typing calls off a pause that did not happen', async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(15 * minute)
  w.cloud.trouble = [{ call: 'pause', how: 'refuse', times: 1 }]
  await a.tick()
  assert.equal(a.leaseOf(target)!.state, 'pausing')
  await a.activity({ node }, w.report('input'))
  await a.tick()
  assert.equal(a.leaseOf(target)!.state, 'armed')
  assert.equal(w.cloud.machine('box.sb').state, 'running')
})

// Holds back the next reading, so that something else can happen while a decision waits for it.
function slowRead(w: ReturnType<typeof world>) {
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  const call = w.cloud.call.bind(w.cloud)
  w.cloud.call = async (...args) => {
    const reading = await call(...args)
    if (args[0] === 'read') {
      w.cloud.call = call
      reached.resolve()
      await gate.promise
    }
    return reading
  }
  return { reached: reached.promise, go: gate.resolve }
}
test('losing the permission stops a decision that was already being made', async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(15 * minute)
  const read = slowRead(w)
  const ticking = a.tick()
  await read.reached
  let told = false
  const used = a.use([]).then(() => (told = true))
  await Promise.resolve()
  // The owner is not told that it has the machine back while something is still under way.
  assert.equal(told, false)
  read.go()
  await Promise.all([ticking, used])
  assert.equal(w.cloud.calls.pause, 0)

  const v = world({}, { state: 'paused' })
  const b = v.make()
  let allowed = true
  const slow = slowRead(v)
  const waking = b.wake('phone', v.tap('1'), () => allowed)
  await slow.reached
  allowed = false
  slow.go()
  assert.equal((await waking).state, 'blocked')
  assert.equal(v.cloud.calls.resume, 0)

  // Bindings that ran out are as good as none.
  const u = world({ until: 1_800_000_000_000 + 5 * minute })
  const c = u.make()
  await c.activity({ node }, u.report('input'))
  u.pass(20 * minute)
  u.cloud.machine('box.sb').deadline = u.now() + 60 * minute
  u.cloud.machine('box.sb').state = 'running'
  await c.tick()
  assert.equal(u.cloud.calls.pause, 0)
})

test('one incomplete directory does not hand out a second budget', async () => {
  const w = world({ budgetMs: 60 * minute })
  const a = w.make()
  for (let i = 0; i < 120; i++) {
    if (i === 50) await a.use([])
    if (i === 52) await a.use([w.bound])
    await a.activity({ node }, w.report('working')).catch(() => {})
    w.pass(minute)
    await a.tick()
  }
  assert.ok(w.cloud.ranMs('box.sb') <= 60 * minute, String(w.cloud.ranMs('box.sb') / minute))
})

test('a clock that was wrong for a moment does not buy hours', async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('input'))
  w.pass(360 * minute)
  w.cloud.machine('box.sb').state = 'running'
  await a.activity({ node }, w.report('input'))
  w.pass(-360 * minute)
  for (let i = 0; i < 30 && w.cloud.machine('box.sb').state === 'running'; i++) {
    await a.tick()
    w.pass(minute)
  }
  assert.equal(w.cloud.machine('box.sb').state, 'paused')
})

test('a start that never answered does not stand in the way of the next one', async () => {
  const w = world({}, { state: 'paused' })
  const a = w.make()
  const first = w.tap('1')
  assert.equal((await a.wake('phone', first)).state, 'running_unverified')
  for (let i = 0; i < 20; i++) {
    w.pass(minute)
    await a.tick()
  }
  const over = await a.operation(first.operation)
  assert.deepEqual([over.state, over.mayBeBilling], ['failed', false])
  assert.equal((await a.wake('phone', w.tap('2'))).state, 'running_unverified')
  assert.equal(w.cloud.calls.resume, 2)
})

test('a provider that never answers holds up one call, not everything after it', async () => {
  const w = world()
  const a = new Authority({
    provider: fakeProvider((call, i, at) => w.cloud.call(call, i, at), true),
    store: memoryStore(),
    now: w.now,
    policy: { callMs: 50 }
  })
  void a.use([w.bound])
  w.cloud.trouble = [{ call: 'setDeadline', how: 'hang', times: 1 }]
  await a.activity({ node }, w.report('input'))
  await a.activity({ node }, w.report('working'))
  await a.tick()
  assert.ok((await a.reclaim(target)).lease.epoch > 0)
})
