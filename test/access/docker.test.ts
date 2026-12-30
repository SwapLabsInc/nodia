import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import {
  engine,
  imageOf,
  leavesForeign,
  local,
  reservesPort,
  scenario,
  service,
  serving,
  stage,
  up,
  type Stage
} from './container-host'
import { eventually, Phone } from './guest'
import { computer, defaultApp, openAt, pairPhone, pairWith, stateOf, typed } from './owner-computer'
import { actor } from './network'

await serving(() => import('../../src/workspaces/service'))

const skip = engine ? false : 'Set NODIA_TEST_DOCKER to run against a real engine'

describe('Docker on this computer', { concurrency: true, skip }, () => {
  let world: Stage
  before(async () => {
    world = await stage()
  })
  after(() => world.close())
  // Undone in reverse, so that what a step needs is still there when it is undone.
  function here(t: TestContext, relay: string | undefined = world.relay) {
    const pc = computer(relay, defaultApp)
    const undo: (() => unknown)[] = [() => pc.close()]
    t.after(async () => {
      for (const step of undo.reverse()) await step()
    })
    Object.assign(pc.env, world.env)
    return { ...local(pc), undo }
  }

  test('runs a workspace in a container', async (t) => {
    await scenario(here(t), world)
  })

  test('reserves one loopback port that stays the same', async (t) => {
    await reservesPort(here(t), world)
  })

  test('never touches a container that says it is another workspace', async (t) => {
    await leavesForeign(here(t), world)
  })

  test('keeps a container from before ports were reserved working', async (t) => {
    const { pc, docker, undo } = here(t)
    const workspaceId = 'ws-' + randomBytes(12).toString('hex')
    // Made by hand, as `nodia up` made it at commit a0fb2d6.
    const container = docker(
      'create',
      '--label',
      'io.swaplabs.nodia.workspace=' + workspaceId,
      '--name',
      'nodia-' + workspaceId,
      '--init',
      '--workdir',
      '/workspace',
      '--entrypoint',
      '/bin/sh',
      world.image,
      '-c',
      'while :; do sleep 3600; done'
    )
    undo.push(() => spawnSync(engine![0], [...engine!.slice(1), 'rm', '-f', container]))
    docker('start', container)
    const registry = join(pc.home, '.nodia', 'workspaces')
    mkdirSync(registry, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(registry, 'old.json'),
      JSON.stringify({
        version: 1,
        name: 'old',
        workspaceId,
        project: pc.project('old'),
        createdAt: 1_790_000_000_000,
        state: 'running',
        target: {
          provider: 'docker',
          socket: docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'),
          container
        }
      }),
      { mode: 0o600 }
    )
    const ran = await pc.nodia(['run', '--name', 'old', '--', 'pwd; exit 3'])
    assert.deepEqual([ran.stdout, ran.code], ['/workspace\n', 3])
    // It has no port, which is not the same as having a wrong one.
    assert.equal(service(pc, 'accessPort', 'old', workspaceId), undefined)
    assert.equal(service(pc, 'hostCommand', 'old', workspaceId, 'echo $HOME'), pc.home)
    for (const [command, state] of [
      ['pause', 'paused'],
      ['resume', 'running']
    ]) {
      assert.equal((await pc.nodia([command, '--name', 'old'])).code, 0)
      assert.equal(docker('inspect', '--format', '{{.State.Status}}', container), state)
    }
    assert.equal((await pc.nodia(['destroy', '--name', 'old', '--confirm'])).code, 0)
    assert.equal(docker('ps', '-aq', '--filter', 'id=' + container), '')
  })

  test('without a relay a phone opens a container at its own address, also after a restart', async (t) => {
    const place = here(t, '')
    const { pc, docker, undo } = place
    // Tailscale on this computer is what a phone comes in through. This one is the stand-in.
    const ts = pc.tailscale()
    const { workspaceId, container } = await up(place, 'shop', imageOf(world))
    undo.push(() => pc.nodia(['destroy', '--name', 'shop', '--confirm']))
    const port = service(pc, 'accessPort', 'shop', workspaceId) as number
    // And a container from before ports were reserved, made by hand as commit a0fb2d6 made it.
    const oldId = 'ws-' + randomBytes(12).toString('hex')
    const old = docker(
      'create',
      '--label',
      'io.swaplabs.nodia.workspace=' + oldId,
      '--name',
      'nodia-' + oldId,
      '--init',
      '--workdir',
      '/workspace',
      '--entrypoint',
      '/bin/sh',
      world.image,
      '-c',
      'while :; do sleep 3600; done'
    )
    undo.push(() => spawnSync(engine![0], [...engine!.slice(1), 'rm', '-f', old]))
    docker('start', old)
    writeFileSync(
      join(pc.home, '.nodia', 'workspaces', 'old.json'),
      JSON.stringify({
        version: 1,
        name: 'old',
        workspaceId: oldId,
        project: pc.project('old'),
        createdAt: 1_790_000_000_000,
        state: 'running',
        target: {
          provider: 'docker',
          socket: docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'),
          container: old
        }
      }),
      { mode: 0o600 }
    )

    const phone = await actor()
    const { paired } = await pairWith(pc, phone)
    const listed = await eventually(async () => {
      const l = await pc.rpc({ method: 'access.list' })
      return l.replication.acknowledged === 2 && l.rows.some((r) => r.direct) && l
    }, 60_000)
    // The one with a port is reached through it. The other says what to do about it. Both run on
    // this very computer, and the phone is told so.
    const shop = listed.rows.find((r) => r.workspace === workspaceId)!
    assert.deepEqual(shop.direct, [`https://127.0.0.1:${port}/`])
    assert.deepEqual(listed.enrollment.map((e) => [e.label, e.state, e.reason]).sort(), [
      ['old', 'failed', 'Create it again to open it from your phone.'],
      ['shop', 'enrolled', undefined]
    ])
    for (const row of listed.rows) assert.match(row.note!, /only while that computer is on/)
    assert.equal(listed.rows.find((r) => r.workspace === oldId)!.direct, undefined)
    assert.ok(ts.served().includes(port))

    const view = { ...paired, view: { ...paired.view, rows: [shop] } }
    const undoing = (step: () => unknown) => void undo.push(step)
    const first = await openAt(undoing, phone, view, shop)
    await typed(first, 'echo "in $(hostname) $(cat /workspace/a)"\n', /in [0-9a-f]{12} hi/)
    const [shell] = await first.channel.call('terminal.list', {})
    first.close()
    // The container restarts. It starts its runtime by itself, which listens where it did, and
    // nothing on the computer is asked to do anything.
    docker('restart', '-t', '1', container)
    const second = await eventually(() => openAt(undoing, phone, view, shop), 40_000)
    assert.deepEqual(
      (await second.channel.call('terminal.list', {})).map((i) => [i.life, i.state]),
      [[shell.life, 'lost']]
    )
    assert.equal(service(pc, 'accessPort', 'shop', workspaceId), port)
    assert.deepEqual(stateOf(pc).addresses[workspaceId].made, { kind: 'here', port })

    // The last phone goes, and with it what was served for the container.
    await pc.rpc({ method: 'access.devices.revoke', device: phone.me.key })
    assert.ok(!ts.served().includes(port))
  })

  test('a phone keeps working in a real container after the computer that made it is gone', async (t) => {
    const place = here(t)
    const { pc, docker, undo } = place
    // The runner holds output back until the end, which is no help when a step hangs.
    const step = (name: string) =>
      appendFileSync(
        process.env.NODIA_TEST_LOG ?? '/dev/null',
        `${name} at ${Math.round(performance.now() / 1000)} s\n`
      )
    const { container } = await up(place, 'shop', imageOf(world))
    undo.push(() => pc.nodia(['destroy', '--name', 'shop', '--confirm']))

    step('container created')
    const phone = await actor()
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(phone, invited, digits.resolve)
    pairing.catch(digits.reject)
    await pc.rpc({
      method: 'access.pair.approve',
      invitation: invited.invitation,
      verification: await digits.promise,
      scopes: ['inventory', 'attach'],
      acceptShellAccess: true
    })
    step('approved')
    const paired = await pairing
    step('phone has the directory')
    await pc.rpc({ method: 'access.sync' })
    const listed = await pc.rpc({ method: 'access.list' })
    assert.deepEqual(
      listed.enrollment.map((e) => [e.state, e.reason]),
      [['enrolled', undefined]]
    )
    assert.equal(listed.replication.acknowledged, 1)
    // It runs on this very computer, so the phone must not be told otherwise.
    assert.equal(listed.replication.independentCopy, false)
    assert.match(listed.rows[0].note!, /only while that computer is on/)

    step('paired and enrolled')
    const [row] = listed.rows
    const target = {
      workspace: row.workspace,
      incarnation: row.incarnation,
      generation: row.generation
    }
    const open = async () => {
      const p = new Phone(phone)
      undo.push(() => p.close())
      return eventually(
        () =>
          p.connect({ url: world.relay, ticket: paired.view.routes[0].ticket }, row.node!, target),
        40_000
      )
    }
    // No Nodia process is left on the computer. What keeps running is inside the container.
    await eventually(() => spawnSync('pgrep', ['-f', `HOME=${pc.home}`]).status !== 0)
    const first = await open()
    const shell = await first.channel.call('terminal.create', { kind: 'shell', cols: 90, rows: 30 })
    await first.attach(shell)
    await first.write(shell, 'echo "me=$$ $(hostname) $(stty size) $(ls /workspace)"\n')
    const [, pid] = await first.sees(new RegExp(`me=(\\d+) ${container.slice(0, 12)} 30 90 a`))
    first.close()

    step('shell used')
    // Frozen for longer than the runtime tolerates, like a paused machine with its memory kept.
    docker('pause', container)
    await new Promise((resolve) => setTimeout(resolve, 23_000))
    docker('unpause', container)
    const second = await open()
    await second.attach(shell, first.cursor)
    await second.write(shell, 'echo "still=$$"\n')
    assert.equal((await second.sees(/still=(\d+)/))[1], pid)
    second.close()

    step('back after a freeze')
    // A restart ends every program. That is reported as cut off, and nothing pretends to continue
    // it. The container starts its runtime by itself, so nothing here asks Nodia to.
    docker('restart', '-t', '1', container)
    const third = await open()
    step('back after a restart')
    const after = await third.channel.call('terminal.list', {})
    assert.deepEqual(
      after.map((i) => [i.life, i.state]),
      [[shell.life, 'lost']]
    )

    step('listed')
    const usage = docker(
      'exec',
      container,
      'sh',
      '-c',
      'for p in /proc/[0-9]*; do c=$(tr "\\0" " " < $p/cmdline 2>/dev/null); case "$c" in *runtime.cjs*daemon*) case "$c" in node*|/usr*) grep VmRSS $p/status; cat $p/stat | cut -d" " -f14,15;; esac;; esac; done'
    )
    t.diagnostic('daemon in the container: ' + usage.replace(/\s+/g, ' '))
  })
})
