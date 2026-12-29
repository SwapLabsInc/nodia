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

test("while the owner's computer holds the lease, this service changes nothing", async () => {
  const w = world()
  const a = w.make()
  await a.activity({ node }, w.report('working'))
  const { lease } = await a.reclaim(target)
  assert.ok(lease.epoch >= 2)
  const calls = { ...w.cloud.calls }
  w.pass(9 * minute)
  await a.activity({ node }, w.report('working'))
  await a.tick()
  assert.deepEqual(
    [w.cloud.calls.pause, w.cloud.calls.setDeadline],
    [calls.pause, calls.setDeadline]
  )
  // Work that the owner's computer can see protects the machine like any other.
  w.pass(2 * minute)
  await a.tick()
  await a.activity({}, w.report('working'))
  w.pass(10 * minute)
  await a.tick()
  assert.equal(w.cloud.machine('box.sb').state, 'running')
})
