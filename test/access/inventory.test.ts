import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { scratch, sweep } from './guest'

// The modules read HOME when they load, which is once for this file.
const home = scratch()
process.env.HOME = home
after(() => sweep(home))

test('one machine known twice is one workspace, and a cloud listing alone adds none', async () => {
  const { discover, targetFor } = await import('../../src/access/owner/inventory')
  const { reconcile } = await import('../../src/access/owner/publish')
  const registry = join(home, '.nodia', 'workspaces')
  mkdirSync(registry, { recursive: true })
  const id = (c: string) => 'ws-' + c.repeat(24)
  const portable = (name: string, c: string, target: object, state = 'running') =>
    writeFileSync(
      join(registry, name + '.json'),
      JSON.stringify({
        version: 1,
        name,
        workspaceId: id(c),
        project: '/p',
        createdAt: 5,
        state,
        target
      })
    )
  portable('cloud', 'a', { provider: 'luxor', instance: 'box1.sb1' }, 'paused')
  portable('box', 'b', { provider: 'docker', socket: 'unix:///s', container: 'c'.repeat(64) })
  portable('half', 'c', { provider: 'ssh', host: 'h' }, 'creating')
  // The registry allows longer names than a phone's list, which one of them must not hold up.
  portable('n'.repeat(128), 'f', {
    provider: 'docker',
    socket: 'unix:///s',
    container: 'e'.repeat(64)
  })
  // One local record of an Orca machine is what allows the fleet to be asked at all.
  mkdirSync(join(home, '.nodia', 'nodia-' + 'd'.repeat(24)), { recursive: true })
  const vm = (
    c: string,
    instanceId: string | undefined,
    state: string,
    current = true,
    label?: string
  ) =>
    ({
      label,
      workspaceId: id(c),
      instanceId,
      state,
      current,
      hourly: 0.3,
      name: 'nodia-' + c.repeat(24)
    }) as never
  const fleet = async () => ({
    machines: [
      vm('a', 'box1.sb1', 'RUNNING'),
      vm('d', 'box4.sb4', 'PAUSED', true, 'Renamed since'),
      vm('e', undefined, 'RUNNING', false),
      vm('d', 'box3.sb3', 'PAUSED', false)
    ]
  })
  const state = {
    network: 'n',
    labels: { [id('d')]: 'My feature' },
    include: 'all',
    selected: [],
    excluded: [],
    failures: {},
    bindings: [],
    nodes: [],
    rows: [],
    tombstones: [],
    direct: {}
  } as never
  const found = await discover(state, fleet)
  const seen = found.candidates.map((c) => [c.label, c.observed.value, c.observed.source, c.origin])
  assert.deepEqual(seen, [
    ['box', 'running', 'registry', 'cli'],
    // The provider's reading replaces the registry's older one.
    ['cloud', 'running', 'provider', 'cli'],
    ['n'.repeat(80), 'running', 'registry', 'cli'],
    // The name beside the machine is newer than the one it was paired under.
    ['Renamed since', 'paused', 'provider', 'orca']
  ])
  assert.deepEqual(
    found.excluded.map((e) => e.workspace),
    [id('c'), id('e')]
  )

  const live = state as unknown as Parameters<typeof reconcile>[0]
  reconcile(live, found)
  assert.equal(live.rows.length, 4)
  // The provider cannot be asked: keep what was last known and call nothing deleted.
  const failed = await discover(state, async () => {
    throw new Error('offline')
  })
  assert.equal(failed.partial, true)
  reconcile(live, failed)
  assert.deepEqual(live.rows.map((r) => r.workspace).sort(), [id('a'), id('b'), id('d'), id('f')])
  assert.equal(live.tombstones.length, 0)

  // A restore gives the same workspace a new machine. The old one is retired, not merged.
  const before = targetFor(live, found.candidates[3])
  const restored = await discover(state, async () => ({
    machines: [vm('a', 'box1.sb1', 'RUNNING'), vm('d', 'box9.sb9', 'RUNNING')]
  }))
  reconcile(live, restored)
  const row = live.rows.find((r) => r.workspace === id('d'))!
  assert.equal(row.generation, before.generation + 1)
  assert.notEqual(row.incarnation, before.incarnation)
  assert.deepEqual(
    live.tombstones.map((d) => [d.incarnation, d.reason]),
    [[before.incarnation, 'replaced']]
  )

  // A portable record that disagrees with the fleet is not guessed at.
  const moved = await discover(state, async () => ({ machines: [vm('a', 'box7.sb7', 'RUNNING')] }))
  assert.ok(moved.excluded.some((e) => e.workspace === id('a') && /disagree/.test(e.reason)))
})

test('a container that was made again is another incarnation, wherever its engine is', async () => {
  rmSync(join(home, '.nodia'), { recursive: true, force: true })
  const { discover, targetFor } = await import('../../src/access/owner/inventory')
  const { reconcile } = await import('../../src/access/owner/publish')
  const registry = join(home, '.nodia', 'workspaces')
  mkdirSync(registry, { recursive: true })
  const id = (c: string) => 'ws-' + c.repeat(24)
  const record = (name: string, c: string, target: object) =>
    writeFileSync(
      join(registry, name + '.json'),
      JSON.stringify({
        version: 1,
        name,
        workspaceId: id(c),
        project: '/p',
        createdAt: 5,
        state: 'running',
        target
      })
    )
  const socket = 'unix:///s'
  const there = (container: string) => ({ provider: 'ssh', host: 'box', socket, container })
  record('contained', 'a', there('1'.repeat(64)))
  // From before SSH machines ran containers: the machine is the workspace.
  record('directory', 'b', { provider: 'ssh', host: 'box' })
  record('local', 'c', { provider: 'docker', socket, container: '3'.repeat(64) })
  record('cloud', 'd', { provider: 'luxor', instance: 'box1.sb1' })
  const state = {
    network: 'n',
    labels: {},
    include: 'all',
    selected: [],
    excluded: [],
    failures: {},
    bindings: [],
    nodes: [],
    rows: [],
    tombstones: [],
    direct: {}
  } as unknown as Parameters<typeof reconcile>[0]
  const first = await discover(state)
  // Where each one's address would be made, and whether a port was reserved for it.
  assert.deepEqual(
    first.candidates.map((c) => [c.label, c.place.kind, 'port' in c.place && !!c.place.port]),
    [
      ['cloud', 'luxor', false],
      ['contained', 'machine', true],
      ['directory', 'machine', false],
      ['local', 'here', true]
    ]
  )
  // Only a container on this computer stops being reachable when the computer is off.
  assert.deepEqual(
    first.candidates.filter((c) => c.note).map((c) => c.label),
    ['local']
  )
  reconcile(state, first)
  const before = Object.fromEntries(first.candidates.map((c) => [c.label, targetFor(state, c)]))

  // The same workspace, and its container on the machine is another one now.
  record('contained', 'a', there('2'.repeat(64)))
  const second = await discover(state)
  reconcile(state, second)
  const after = Object.fromEntries(second.candidates.map((c) => [c.label, targetFor(state, c)]))
  assert.equal(after.contained.generation, before.contained.generation + 1)
  assert.notEqual(after.contained.incarnation, before.contained.incarnation)
  assert.deepEqual(
    state.tombstones.map((d) => [d.incarnation, d.reason]),
    [[before.contained.incarnation, 'replaced']]
  )
  for (const same of ['directory', 'local', 'cloud']) assert.deepEqual(after[same], before[same])
})

test('a look takes nothing for deleted that it could not have seen', async () => {
  rmSync(join(home, '.nodia'), { recursive: true, force: true })
  const { reconcile } = await import('../../src/access/owner/publish')
  const id = (c: string) => 'ws-' + c.repeat(24)
  const row = (c: string, at: number) => ({
    workspace: id(c),
    incarnation: 'inc-' + c.repeat(24),
    generation: 1,
    label: c,
    provider: 'ssh',
    origin: 'cli',
    observed: { value: 'running', source: 'registry', at },
    capabilities: { attach: false, wake: false, idle: 'none' }
  })
  const state = {
    network: 'n',
    labels: {},
    include: 'all',
    selected: [],
    excluded: [],
    failures: {},
    direct: {},
    bindings: [],
    nodes: [],
    // One workspace that was there before the look began, and one that was created after.
    rows: [row('a', 1000), row('b', 3000)],
    tombstones: []
  } as unknown as Parameters<typeof reconcile>[0]
  const nothing = { candidates: [], excluded: [], partial: false }
  // A look that was not taken under the lock of a pass removes nothing at all.
  reconcile(state, { ...nothing, at: 5000 }, false)
  assert.deepEqual([state.rows.length, state.tombstones.length], [2, 0])
  // One that was: what it had the chance to see and did not see is gone, and the rest stays.
  reconcile(state, { ...nothing, at: 2000 })
  assert.deepEqual(
    state.rows.map((r) => r.label),
    ['b']
  )
  assert.deepEqual(
    state.tombstones.map((d) => [d.workspace, d.reason]),
    [[id('a'), 'deleted']]
  )
})
