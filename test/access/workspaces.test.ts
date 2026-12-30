import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import {
  engine,
  freePort,
  imageOf,
  listening,
  local,
  remote,
  sshd,
  stage,
  up,
  type Stage
} from './container-host'
import { eventually, sweep } from './guest'
import { actor } from './network'
import { computer, pairPhone, type Computer } from './owner-computer'

// Undone in reverse, so that what a step needs is still there when it is undone.
function undoing(t: TestContext) {
  const undo: (() => unknown)[] = []
  t.after(async () => {
    for (const step of undo.reverse()) await step()
  })
  return undo
}
const registry = (pc: Computer) => {
  const dir = join(pc.home, '.nodia', 'workspaces')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

// Everything here runs with the stand-in for Docker, whatever engine the machine has.
describe('workspaces', { concurrency: true }, () => {
  let world: Stage
  before(async () => {
    world = await stage(false)
  })
  after(() => world.close())
  function owner(t: TestContext, relay?: string) {
    const undo = undoing(t)
    const pc = computer(relay)
    undo.push(() => pc.close())
    return { pc, undo }
  }
  const onMachine = (pc: Computer, name: string, more: string[] = []) =>
    pc.nodia(['up', '--name', name, '--provider', 'ssh', '--host', 'one', ...more], {
      cwd: pc.project(name)
    })

  test("a machine gets its first workspace past another workspace's record that cannot be read", async (t) => {
    const { pc } = owner(t)
    writeFileSync(join(registry(pc), 'torn.json'), '{"version":1,"name":"torn"', { mode: 0o600 })
    writeFileSync(join(registry(pc), 'later.json'), '{"version":2,"name":"later","target":[]}', {
      mode: 0o600
    })
    const made = await onMachine(pc, 'shop', ['--json'])
    assert.equal(made.code, 0, made.stderr)
    assert.equal(JSON.parse(made.stdout).state, 'running')
    // Asked for by name, such a record is an error still: one sentence that names the workspace,
    // and nothing of a parser's own.
    for (const name of ['torn', 'later']) {
      const refused = await onMachine(pc, name)
      assert.notEqual(refused.code, 0, name)
      assert.match(
        refused.stderr,
        new RegExp(`^Nodia: [^\\n{}\\[\\]]*\\b${name}\\b[^\\n{}\\[\\]]*\\n$`)
      )
    }
  })

  test('what Docker on a machine amounts to is said also when its first workspace fails in setup', async (t) => {
    const { pc } = owner(t)
    const cwd = pc.project('shop')
    writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\nsetup:\n  - exit 3\n')
    const command = ['up', '--name', 'shop', '--trust', '--provider', 'ssh', '--host', 'one']
    const failed = await pc.nodia(command, { cwd })
    assert.notEqual(failed.code, 0)
    assert.match(failed.stderr, /Setup step 1/)
    assert.match(failed.stderr, /full control/)
    // Once for a machine is enough.
    assert.doesNotMatch((await pc.nodia(command, { cwd })).stderr, /full control/)
  })

  test('a long script made mostly of quotes runs in a workspace on this computer', async (t) => {
    const { pc } = owner(t)
    await up(local(pc, true), 'shop', imageOf(world))
    const script = `printf %s "${"'".repeat(90_000)}" | wc -c`
    const ran = await pc.nodia(['run', '--name', 'shop', '--', script])
    assert.deepEqual([ran.code, ran.stdout.trim()], [0, '90000'], ran.stderr)
  })

  test('phones hear that a workspace runs when a resume could not put its ports out', async (t) => {
    const { pc } = owner(t, world.relay)
    const place = local(pc, true)
    const { container } = await up(place, 'shop', imageOf(world))
    const phone = await actor()
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(phone, invited, digits.resolve)
    pairing.catch(digits.reject)
    await pc.rpc({
      method: 'access.pair.approve',
      invitation: invited.invitation,
      verification: await digits.promise,
      scopes: ['inventory'],
      acceptShellAccess: true
    })
    await pairing
    await pc.rpc({ method: 'access.sync' })
    // What the phones were last told. Asking for it tells them nothing new.
    const told = async () => (await pc.rpc({ method: 'access.list' })).rows[0]?.observed.value
    assert.equal(await told(), 'running')
    assert.equal((await pc.nodia(['pause', '--name', 'shop'])).code, 0)
    await eventually(async () => (await told()) === 'paused', 40_000)
    // Off its network, it can run and its ports cannot be out.
    place.docker('network', 'disconnect', 'bridge', container)
    const resumed = await pc.nodia(['resume', '--name', 'shop'])
    assert.notEqual(resumed.code, 0)
    assert.match(resumed.stderr, /nodia shell/)
    await eventually(async () => (await told()) === 'running', 40_000)
  })

  test('a port from nodia.yaml that another program holds is named, at creation and at a later start', async (t) => {
    const { pc, undo } = owner(t)
    const place = local(pc, true)
    const port = await freePort()
    const config = `${imageOf(world)}ports: [${port}]\n`
    const held = async (words: string[], cwd: string, says: RegExp) => {
      const squatter = await listening(port)
      undo.push(() => squatter.close())
      const failed = await pc.nodia(words, { cwd })
      await new Promise((resolve) => squatter.close(resolve))
      assert.notEqual(failed.code, 0)
      assert.match(failed.stderr, says)
    }
    const early = pc.project('early')
    writeFileSync(join(early, 'nodia.yaml'), 'version: 1\n' + config)
    const named = new RegExp(`Port ${port} from nodia\\.yaml is in use`)
    await held(['up', '--name', 'early', '--trust'], early, named)
    const { container } = await up(place, 'shop', config)
    place.docker('stop', '-t', '1', container)
    await held(['resume', '--name', 'shop'], pc.root, new RegExp(`Port ${port} belongs to this`))
  })

  test(
    'a docker outside the PATH that another account could have put there is not run',
    { skip: sshd ? false : 'No sshd here' },
    async (t) => {
      const { pc, undo } = owner(t)
      const place = await remote(pc, { outside: true, pretend: true })
      undo.push(async () => {
        await place.host.stop()
        sweep(place.host.home)
      })
      if (place.bin !== join(place.host.home, '.docker', 'bin'))
        return t.skip('This machine has a docker in a place that is looked in first')
      // Writes down every time it is run.
      const ran = join(pc.root, 'ran')
      writeFileSync(ran, '')
      copyFileSync(join(place.bin, 'docker'), join(place.bin, 'docker-engine'))
      chmodSync(join(place.bin, 'docker-engine'), 0o755)
      writeFileSync(
        join(place.bin, 'docker'),
        `#!/bin/sh\necho ran >> "${ran}"\nexec "${place.bin}/docker-engine" "$@"\n`
      )
      const times = () => readFileSync(ran, 'utf8').length
      await up(place, 'shop', imageOf(world))
      const run = () => pc.nodia(['run', '--name', 'shop', '--', 'echo', 'inside'])
      assert.equal((await run()).stdout, 'inside\n')

      // Somebody else may write to the folder, or to the file, or neither is this account's. The
      // last is shown by an account that is told it is another: nothing here can change an owner.
      const id = join(pc.root, 'tools', 'id')
      const doubts: [() => void, () => void][] = [
        [() => chmodSync(place.bin, 0o757), () => chmodSync(place.bin, 0o755)],
        [
          () => chmodSync(join(place.bin, 'docker'), 0o775),
          () => chmodSync(join(place.bin, 'docker'), 0o755)
        ],
        [
          () => {
            renameSync(id, id + '-real')
            writeFileSync(id, `#!/bin/sh\n[ "$1" = -u ] && echo 4242 || exec "${id}-real" "$@"\n`)
            chmodSync(id, 0o755)
          },
          () => renameSync(id + '-real', id)
        ]
      ]
      for (const [doubt, settle] of doubts) {
        doubt()
        const before = times()
        const refused = await run()
        settle()
        assert.notEqual(refused.code, 0)
        assert.equal(times(), before)
      }
      assert.equal((await run()).stdout, 'inside\n')
    }
  )

  for (const real of engine ? [false, true] : [false])
    test(`a workspace returns to the networks that a failed start took it off, and to no other, with ${real ? 'a real engine' : 'the stand-in'}`, async (t) => {
      const { pc, undo } = owner(t)
      const actual = real ? await stage(true) : world
      if (real) undo.push(() => actual.close())
      Object.assign(pc.env, actual.env)
      const place = local(pc, !real)
      const { docker } = place
      const second = 'nodia-test-' + randomBytes(6).toString('hex')
      if (real) {
        docker('network', 'create', second)
        undo.push(() => spawnSync(engine![0], [...engine!.slice(1), 'network', 'rm', second]))
      }
      const { container } = await up(place, 'shop', imageOf(actual))
      undo.push(() => pc.nodia(['destroy', '--name', 'shop', '--confirm']))
      const port = Number(
        docker(
          'inspect',
          '--format',
          '{{index .Config.Labels "io.swaplabs.nodia.access-port"}}',
          container
        )
      )
      const networks = () =>
        Object.keys(
          JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Networks}}', container))
        ).sort()
      const out = () => docker('port', container)
      const resume = () => pc.nodia(['resume', '--name', 'shop'])
      // Stopped, and started while somebody else has its port.
      const blocked = async (start: () => Promise<unknown> | unknown) => {
        docker('stop', '-t', '1', container)
        const squatter = await listening(port)
        try {
          await start()
        } finally {
          await new Promise((resolve) => squatter.close(resolve))
        }
      }

      // The engine takes it off one of its networks then. Which one is the engine's own affair.
      docker('network', 'connect', second, container)
      const both = ['bridge', second].sort()
      await blocked(async () => assert.notEqual((await resume()).code, 0))
      assert.deepEqual(networks(), both)
      assert.equal((await resume()).code, 0)
      assert.deepEqual(networks(), both)
      assert.equal(out(), `${port}/tcp -> 127.0.0.1:${port}`)

      // A start that somebody else made, and that nobody repaired: its failure is on record, and
      // the container goes back on the network it was made on.
      docker('network', 'disconnect', second, container)
      await blocked(() => assert.throws(() => docker('start', container)))
      assert.deepEqual(networks(), [])
      assert.equal((await resume()).code, 0)
      assert.deepEqual(networks(), ['bridge'])
      assert.equal(out(), `${port}/tcp -> 127.0.0.1:${port}`)

      // Taken off every network on purpose, it stays that way: paused and resumed, or stopped and
      // started. The resume says that its ports are not out, and how to change that.
      docker('network', 'disconnect', 'bridge', container)
      assert.equal((await pc.nodia(['pause', '--name', 'shop'])).code, 0)
      for (const round of ['paused', 'stopped']) {
        if (round === 'stopped') docker('stop', '-t', '1', container)
        const alone = await resume()
        assert.notEqual(alone.code, 0, round)
        assert.match(alone.stderr, /network connect/, round)
        assert.equal(docker('inspect', '--format', '{{.State.Status}}', container), 'running')
        assert.deepEqual(networks(), [], round)
      }
    })
})
