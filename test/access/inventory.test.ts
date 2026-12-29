import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { scratch, sweep } from './guest'

test('one machine known twice is one workspace, and a cloud listing alone adds none', async (t) => {
  const home = scratch()
  t.after(() => sweep(home))
  process.env.HOME = home
  // These modules read HOME when they load.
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
  // One local record of an Orca machine is what allows the fleet to be asked at all.
  mkdirSync(join(home, '.nodia', 'nodia-' + 'd'.repeat(24)), { recursive: true })
  const vm = (c: string, instanceId: string | undefined, state: string, current = true) =>
    ({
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
      vm('d', 'box4.sb4', 'PAUSED'),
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
    ['My feature', 'paused', 'provider', 'orca']
  ])
  assert.deepEqual(
    found.excluded.map((e) => e.workspace),
    [id('c'), id('e')]
  )

  const live = state as unknown as Parameters<typeof reconcile>[0]
  reconcile(live, found)
  assert.equal(live.rows.length, 3)
  // The provider cannot be asked: keep what was last known and call nothing deleted.
  const failed = await discover(state, async () => {
    throw new Error('offline')
  })
  assert.equal(failed.partial, true)
  reconcile(live, failed)
  assert.deepEqual(live.rows.map((r) => r.workspace).sort(), [id('a'), id('b'), id('d')])
  assert.equal(live.tombstones.length, 0)

  // A restore gives the same workspace a new machine. The old one is retired, not merged.
  const before = targetFor(live, found.candidates[2])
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
