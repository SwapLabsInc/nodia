import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { after, before, describe, test, type TestContext } from 'node:test'
import { startRelay } from '../../src/access/relay/server'
import {
  beyond,
  crash,
  engine,
  freePort,
  installed,
  register,
  silence,
  type Beside,
  imageOf,
  leavesForeign,
  remote,
  reservesPort,
  scenario,
  service,
  serving,
  sshHost,
  sshd,
  stage,
  standIn,
  up,
  type Stage
} from './container-host'
import { eventually, Phone, sweep } from './guest'
import { actor, type Actor } from './network'
import {
  computer,
  defaultApp,
  installTailscale,
  openAt,
  pairPhone,
  pairWith,
  stateOf,
  switchOff,
  typed,
  type Computer
} from './owner-computer'

await serving(() => import('../../src/workspaces/service'))

async function pair(pc: Computer, phone: Actor) {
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
  const { view } = await pairing
  await pc.rpc({ method: 'access.sync' })
  const { rows, replication } = await pc.rpc({ method: 'access.list' })
  assert.deepEqual([replication.acknowledged, replication.independentCopy], [1, true])
  return { ticket: view.routes[0].ticket, node: rows[0].node! }
}
// Undone in reverse, so that what a step needs is still there when it is undone.
function undoing(t: TestContext) {
  const undo: (() => unknown)[] = []
  t.after(async () => {
    for (const step of undo.reverse()) await step()
  })
  return undo
}

describe('an SSH machine', { concurrency: true, skip: sshd ? false : 'No sshd here' }, () => {
  let world: Stage
  before(async () => {
    world = await stage()
  })
  after(() => world.close())
  async function machine(
    t: TestContext,
    options?: Parameters<typeof remote>[1],
    relay: string | undefined = world.relay
  ) {
    const undo = undoing(t)
    const pc = computer(relay, defaultApp)
    undo.push(() => pc.close())
    Object.assign(pc.env, world.env)
    const place = await remote(pc, options)
    undo.push(async () => {
      await place.host.stop()
      sweep(place.host.home)
    })
    return { ...place, undo }
  }

  test('runs a workspace in a container exactly as this computer does', async (t) => {
    await scenario(await machine(t), world)
  })

  test('keeps a phone session in a container when its owner is gone, also after a reboot', async (t) => {
    const place = await machine(t)
    const { pc, docker, host } = place
    const { workspaceId, container } = await up(place, 'shop', imageOf(world))
    place.undo.push(async () => {
      await host.start()
      await pc.nodia(['destroy', '--name', 'shop', '--confirm'])
    })
    // Nothing is installed yet, and a broken runtime of somebody else's must not matter either.
    const broken = `"$HOME/.nodia-runtime/ws-${'0'.repeat(24)}"`
    const run = (script: string) => pc.nodia(['run', '--name', 'shop', '--', script])
    await run(`mkdir -p ${broken} && echo 'process.exit(3)' > ${broken}/runtime.cjs`)
    docker('restart', '-t', '1', container)
    assert.equal((await run(`cat a && rm -r ${broken}`)).stdout, 'hi\n')

    const phone = await actor()
    const { ticket, node } = await pair(pc, phone)
    const open = async () => {
      const p = new Phone(phone)
      place.undo.push(() => p.close())
      return eventually(() => p.connect({ url: world.relay, ticket }, node), 40_000)
    }
    // The only way back to the machine for the owner is gone. The runtime dialled out by itself.
    await host.stop()
    const first = await open()
    const shell = await first.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
    await first.attach(shell)
    await first.write(shell, 'echo "in $(pwd)"\n')
    await first.sees(/in \S*\/workspace/)
    first.close()

    // The machine restarts. Every program in the container ends, and nobody is there to help.
    crash(place, container)
    if (engine)
      await eventually(
        () =>
          docker('inspect', '--format', '{{.RestartCount}} {{.State.Status}}', container) ===
          '1 running'
      )
    const second = await open()
    const listed = await second.channel.call('terminal.list', {})
    assert.deepEqual(
      listed.map((i) => [i.life, i.state]),
      [[shell.life, 'lost']]
    )
    const again = await second.channel.call('terminal.create', {
      kind: 'shell',
      cols: 80,
      rows: 24
    })
    await second.attach(again)
    await second.write(again, 'echo "back in $(pwd)"\n')
    await second.sees(/back in \S*\/workspace/)

    // The host is off for the computer too. It says so and forgets nothing.
    const offline = await pc.rpc({ method: 'access.sync' })
    assert.equal(offline.replication.pending, 0)
    assert.deepEqual(
      (await pc.rpc({ method: 'access.list' })).rows.map((r) => r.workspace),
      [workspaceId]
    )
  })

  test('without a relay a phone comes in through Tailscale on the machine, also after a restart with the owner away', async (t) => {
    const place = await machine(t, {}, '')
    const { pc, docker, host, undo } = place
    // The machine's own Tailscale, which this one stands in for before anything can ask.
    const ts = installTailscale(host.bin)
    const { workspaceId, container } = await up(place, 'shop', imageOf(world))
    undo.push(async () => {
      await host.start()
      await pc.nodia(['destroy', '--name', 'shop', '--confirm'])
    })
    const port = service(pc, 'accessPort', 'shop', workspaceId) as number
    // Beside it a directory workspace from before containers, as commit a0fb2d6 left it.
    const atticId = 'ws-' + 'c3'.repeat(12)
    const base = join(host.home, '.nodia-' + atticId)
    mkdirSync(join(base, 'repo'), { recursive: true, mode: 0o700 })
    writeFileSync(join(base, 'owner'), atticId)
    writeFileSync(
      join(pc.home, '.nodia', 'workspaces', 'attic.json'),
      JSON.stringify({
        version: 1,
        name: 'attic',
        workspaceId: atticId,
        project: pc.project('attic'),
        createdAt: 1_790_000_000_000,
        state: 'running',
        target: { provider: 'ssh', host: 'devbox' }
      }),
      { mode: 0o600 }
    )
    undo.push(() => rmSync(join(host.home, '.nodia-runtime'), { recursive: true, force: true }))

    const phone = await actor()
    const { paired } = await pairWith(pc, phone)
    const listed = await eventually(async () => {
      const l = await pc.rpc({ method: 'access.list' })
      return l.replication.acknowledged === 2 && l.rows.every((r) => r.direct) && l
    }, 60_000)
    const row = (id: string) => listed.rows.find((r) => r.workspace === id)!
    // The container is reached through the port it reserved, where its runtime listens on every
    // interface of the container. The directory workspace is the machine itself, and listens on
    // loopback at a port that was free there. Neither is said to depend on this computer.
    assert.deepEqual(row(workspaceId).direct, [`https://127.0.0.1:${port}/`])
    const { addresses } = stateOf(pc)
    assert.deepEqual(addresses[workspaceId].listen, { host: '0.0.0.0', port })
    const attic = addresses[atticId].listen
    assert.equal(attic.host, '127.0.0.1')
    assert.notEqual(attic.port, port)
    assert.deepEqual(ts.served().sort(), [port, attic.port].sort())
    assert.deepEqual(
      listed.rows.map((r) => r.note),
      [undefined, undefined]
    )
    assert.equal(listed.replication.independentCopy, true)

    // The machine no longer lets the owner in, and the owner's computer is off.
    await host.stop()
    const back = await switchOff(pc)
    const view = { ...paired, view: { ...paired.view, rows: listed.rows } }
    const undoing = (step: () => unknown) => void undo.push(step)
    const first = await openAt(undoing, phone, view, row(workspaceId))
    await typed(first, 'echo "in $(pwd)"\n', /in \S*\/workspace/)
    const [shell] = await first.channel.call('terminal.list', {})
    first.close()
    await typed(
      await openAt(undoing, phone, view, row(atticId)),
      'echo "in $(pwd)"\n',
      new RegExp(`in ${base}/repo`)
    )
    // The container restarts by itself. Its runtime comes back at the same address.
    crash(place, container)
    if (engine)
      await eventually(
        () =>
          docker('inspect', '--format', '{{.RestartCount}} {{.State.Status}}', container) ===
          '1 running'
      )
    const second = await eventually(() => openAt(undoing, phone, view, row(workspaceId)), 40_000)
    assert.deepEqual(
      (await second.channel.call('terminal.list', {})).map((i) => [i.life, i.state]),
      [[shell.life, 'lost']]
    )
    second.close()

    // Back on. The container is destroyed, so it cannot be asked for its machine any more, and
    // what Tailscale served for it there is taken away all the same.
    back()
    await host.start()
    assert.equal((await pc.nodia(['destroy', '--name', 'shop', '--confirm'])).code, 0)
    await eventually(() => !ts.served().includes(port), 30_000)
    assert.deepEqual(ts.served(), [attic.port])
    assert.match((await pc.nodia(['access', 'status'])).stdout, /\tattic\tTailscale\t/)
  })

  test('starts a container that has no Node.js for an installed runtime', async (t) => {
    const place = await machine(t)
    const { pc, docker } = place
    // Made by a program this time, which is told nothing beside its answer.
    const cwd = pc.project('bare')
    writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\n' + imageOf(world, true))
    const request = { version: 1, method: 'portable.up', name: 'bare', trust: true }
    const made = await pc.nodia(['rpc'], {
      cwd,
      input: JSON.stringify({ ...request, provider: 'ssh', host: 'devbox' })
    })
    place.undo.push(() => pc.nodia(['destroy', '--name', 'bare', '--confirm']))
    assert.equal(made.stderr, '')
    const { workspaceId } = JSON.parse(made.stdout).result
    const container = docker('ps', '-aq', '--no-trunc', '--filter', `name=nodia-${workspaceId}`)
    const run = (script: string) => pc.nodia(['run', '--name', 'bare', '--', script])
    const installed = `"$HOME/.nodia-runtime/ws-${'0'.repeat(24)}"`
    await run(`mkdir -p ${installed} && : > ${installed}/runtime.cjs`)
    docker('restart', '-t', '1', container)
    const back = await run(
      `command -v node; test -f ${installed}/runtime.cjs && cat a; rm -r ${installed}`
    )
    assert.deepEqual([back.stdout, back.code], ['hi\n', 0])
  })

  test('keeps a paused workspace down when its machine restarts', async (t) => {
    // Its docker is outside the PATH of the session, where a Mac has it.
    const place = await machine(t, { outside: true })
    const { pc, docker } = place
    const { container } = await up(place, 'shop', imageOf(world))
    place.undo.push(() => pc.nodia(['destroy', '--name', 'shop', '--confirm']))
    const now = () =>
      docker(
        'inspect',
        '--format',
        '{{.HostConfig.RestartPolicy.Name}} {{.State.Status}}',
        container
      )
    const did = async (command: string) =>
      assert.equal((await pc.nodia([command, '--name', 'shop'])).code, 0, command)
    assert.equal(now(), 'unless-stopped running')
    await did('pause')
    crash(place, container)
    await eventually(() => now() === 'no exited')
    // Long enough for an engine that meant to start it again.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(now(), 'no exited')
    assert.equal(JSON.parse((await pc.nodia(['ls', '--json'])).stdout)[0].state, 'paused')
    await did('resume')
    assert.equal(now(), 'unless-stopped running')
    assert.equal((await pc.nodia(['run', '--name', 'shop', '--', 'cat', 'a'])).stdout, 'hi\n')

    // A pause or a resume that was cut short is finished by the next one, whichever it is.
    docker('update', '--restart', 'no', container)
    await did('resume')
    assert.equal(now(), 'unless-stopped running')
    docker('pause', container)
    await did('pause')
    assert.equal(now(), 'no paused')
    await did('resume')
    assert.equal(now(), 'unless-stopped running')
  })

  test('does not let a silent machine hold up a workspace on another', async (t) => {
    const place = await machine(t)
    const { pc } = place
    const { workspaceId } = await up(place, 'near', imageOf(world))
    place.undo.push(() => pc.nodia(['destroy', '--name', 'near', '--confirm']))
    silence(pc, 'farbox')
    const far = 'ws-' + randomBytes(12).toString('hex')
    register(place, 'far', far, 'running', 'f'.repeat(64), 'farbox')
    const seen = service(pc, 'beside', 'near', workspaceId, 'far', far) as Beside
    // The commands for both are there at once, the healthy one answers, and the process was
    // free meanwhile. The port of the silent one is given up at the limit that was asked for.
    assert.equal(seen.output, 'fine', JSON.stringify(seen))
    assert.ok(
      seen.built < 1000 && seen.answered < 5000 && seen.stalled < 1000,
      JSON.stringify(seen)
    )
    assert.notEqual(seen.port, 'answered')
    assert.ok(seen.gaveUp >= 1400 && seen.gaveUp < 5000, JSON.stringify(seen))
  })

  test('reserves one loopback port that stays the same', async (t) => {
    await reservesPort(await machine(t), world)
  })

  test('never touches a container that says it is another workspace', async (t) => {
    await leavesForeign(await machine(t), world)
  })

  test('says what is wrong with Docker there and creates nothing', async (t) => {
    const undo = undoing(t)
    const pc = computer()
    undo.push(() => pc.close())
    const sockets = join(pc.root, 'sockets')
    mkdirSync(sockets)
    // A socket nobody may use, and one that nothing listens on any more.
    const locked = createServer().listen(join(sockets, 'denied'))
    undo.push(() => locked.close())
    await new Promise((resolve) => locked.once('listening', resolve))
    const closed = await freePort()
    // The account's Docker points somewhere else under each of these names for the machine.
    const engines = {
      'box-stopped': `unix://${sockets}/stopped`,
      'box-denied': `unix://${sockets}/denied`,
      'box-elsewhere': 'tcp://192.0.2.1:2375'
    }
    // And here its client is set to a context that it does not have.
    const odd = 'Host box-odd\n  SetEnv DOCKER_CONTEXT=nodia-test-no-such-context\n'
    const host = await sshHost(pc, {
      path: join(pc.root, 'remote-bin'),
      names: [...Object.keys(engines), 'box-odd', 'box-broken'],
      client:
        odd +
        Object.entries(engines)
          .map(([name, at]) => `Host ${name}\n  SetEnv DOCKER_HOST=${at}\n`)
          .join('') +
        `Host box-gone\n  HostName 127.0.0.1\n  Port ${closed}\n`
    })
    undo.push(async () => {
      await host.stop()
      sweep(host.home)
    })
    const cwd = pc.project('shop')
    const refusal = async (name: string) => {
      const r = await pc.nodia(
        ['up', '--name', 'shop', '--provider', 'ssh', '--host', name, '--json'],
        {
          cwd
        }
      )
      assert.notEqual(r.code, 0, name)
      assert.equal(r.stdout, '')
      return r.stderr
    }
    const said: Record<string, string> = {}
    said['box-gone'] = await refusal('box-gone')
    // This computer with nothing but Git on its PATH.
    const tools = join(pc.root, 'git-only')
    mkdirSync(tools)
    const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    symlinkSync(git, join(tools, 'git'))
    const none = await pc.nodia(['up', '--name', 'shop', '--json'], { cwd, env: { PATH: tools } })
    assert.notEqual(none.code, 0)
    assert.match(none.stderr, /https:\/\/docs\.docker\.com\/engine\/install\//)
    said['this computer'] = none.stderr
    // The account's PATH has no docker in it either. Where the machine has none in the usual
    // places beyond it, that is the same answer, and one that cannot be run is another.
    const outside = join(host.home, '.docker', 'bin')
    if (!installed) {
      assert.equal(await refusal('devbox'), none.stderr.replaceAll('this computer', 'devbox'))
      mkdirSync(outside, { recursive: true })
      symlinkSync(join(pc.root, 'no-such-docker'), join(outside, 'docker'))
      said['box-broken'] = await refusal('box-broken')
      rmSync(join(outside, 'docker'))
    }
    // From here on there is a client, still outside the PATH: where Docker Desktop puts it. Which
    // engine it would talk to depends on the name used.
    const client = beyond(host.home, host.bin)
    if (engine) {
      // The real client, without the rights that NODIA_TEST_DOCKER may add.
      const real = execFileSync('/bin/sh', ['-c', `command -v ${engine.at(-1)}`], {
        encoding: 'utf8'
      })
      mkdirSync(client, { recursive: true })
      writeFileSync(join(client, 'docker'), `#!/bin/sh\nexec ${real.trim()} "$@"\n`, {
        mode: 0o755
      })
    } else standIn(client)
    chmodSync(join(sockets, 'denied'), 0)
    for (const name of [...Object.keys(engines), 'box-odd']) said[name] = await refusal(name)
    // Every problem has an answer of its own, and each names the machine it is about. The last
    // one is for whatever Nodia cannot tell, which is not allowed to pass for one of the others.
    const answers = Object.entries(said).map(([name, text]) =>
      text.replaceAll(`ssh ${name} `, '').replaceAll(name, 'HOST')
    )
    assert.equal(new Set(answers).size, Object.keys(said).length, JSON.stringify(said))
    assert.ok(answers.length >= 6)
    for (const answer of answers) assert.match(answer, /HOST/)
    // Who may use Docker controls the machine. Among the refusals that is said where access is
    // asked for, and nowhere else.
    assert.deepEqual(
      Object.keys(said).filter((name) => /full control/.test(said[name])),
      ['box-denied']
    )
    // This computer answers for its own Docker in the same words. A context that was chosen counts
    // before DOCKER_HOST here, as it did before containers on SSH machines. Docker itself decides
    // the other way round.
    const contexts = join(pc.home, '.docker-stand-in', 'contexts')
    mkdirSync(contexts, { recursive: true })
    writeFileSync(join(contexts, 'far'), engines['box-elsewhere'])
    for (const [name, env] of [
      ['box-stopped', { DOCKER_HOST: engines['box-stopped'] }],
      ['box-elsewhere', { DOCKER_HOST: engines['box-elsewhere'] }],
      ['box-elsewhere', { DOCKER_CONTEXT: 'far', DOCKER_HOST: engines['box-stopped'] }],
      ['box-odd', { DOCKER_CONTEXT: 'nodia-test-no-such-context' }]
    ] as const) {
      const here = await pc.nodia(['up', '--name', 'shop', '--json'], { cwd, env })
      assert.notEqual(here.code, 0)
      // Here a command to try needs no `ssh HOST` in front.
      const same = said[name].replaceAll(`ssh ${name} `, '').replaceAll(name, 'this computer')
      assert.equal(here.stderr, same, JSON.stringify(env))
    }
    assert.deepEqual(
      readdirSync(host.home).filter((entry) => entry !== '.docker'),
      []
    )
    assert.equal(existsSync(join(pc.home, '.nodia', 'workspaces', 'shop.json')), false)
    assert.equal((await pc.nodia(['ls', '--json'])).stdout.trim(), '[]')
  })

  test('keeps a directory workspace from before containers working, and its marker in charge', async (t) => {
    const undo = undoing(t)
    const relay = await startRelay({ origins: ['https://app.example'] })
    undo.push(() => relay.close())
    const url = `http://127.0.0.1:${relay.port}/`
    const pc = computer(url)
    undo.push(() => pc.close())
    const host = await sshHost(pc)
    undo.push(async () => {
      await host.stop()
      sweep(host.home)
    })
    // Written by hand, as `nodia up --provider ssh` left it at commit a0fb2d6.
    const workspaceId = 'ws-' + 'a1'.repeat(12)
    const base = join(host.home, '.nodia-' + workspaceId)
    mkdirSync(join(base, 'repo'), { recursive: true, mode: 0o700 })
    writeFileSync(join(base, 'owner'), workspaceId)
    writeFileSync(join(base, 'repo', 'a'), 'hi\n')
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
        target: { provider: 'ssh', host: 'devbox' }
      }),
      { mode: 0o600 }
    )
    const listed = JSON.parse((await pc.nodia(['ls', '--json'])).stdout)
    assert.deepEqual(listed, [
      { name: 'old', workspaceId, provider: 'ssh', state: 'running', createdAt: 1_790_000_000_000 }
    ])
    const ran = await pc.nodia(['run', '--name', 'old', '--', 'cat a; pwd; exit 3'])
    assert.deepEqual([ran.stdout, ran.code], [`hi\n${base}/repo\n`, 3])
    // There the machine is the workspace, and nothing was reserved on it.
    assert.equal(service(pc, 'hostCommand', 'old', workspaceId, 'pwd'), `${base}/repo`)
    assert.equal(service(pc, 'accessPort', 'old', workspaceId), undefined)
    const paused = await pc.nodia(['pause', '--name', 'old'])
    assert.notEqual(paused.code, 0)
    assert.match(paused.stderr, /cannot pause/)

    const phone = await actor()
    const { ticket, node } = await pair(pc, phone)
    await host.stop()
    const p = await new Phone(phone).connect({ url, ticket }, node)
    undo.push(() => p.close())
    const shell = await p.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
    await p.attach(shell)
    await p.write(shell, 'echo "in $(pwd)"\n')
    await p.sees(new RegExp(`in ${base}/repo`))

    // Somebody else's directory in the same place is not touched, by `access disable` or by destroy.
    await host.start()
    writeFileSync(join(base, 'owner'), 'someone-else')
    const { removed, pending } = await pc.rpc({ method: 'access.disable', confirm: true })
    assert.deepEqual([removed, pending], [[], [workspaceId]])
    assert.ok(readdirSync(join(host.home, '.nodia-runtime')).includes(workspaceId))
    // Revocation did not need that connection: the runtime heard it through the relay.
    await p.channel.closed
    assert.notEqual((await pc.nodia(['destroy', '--name', 'old', '--confirm'])).code, 0)
    assert.ok(existsSync(join(base, 'repo', 'a')))
    writeFileSync(join(base, 'owner'), workspaceId)
    assert.equal((await pc.nodia(['destroy', '--name', 'old', '--confirm'])).code, 0)
    assert.equal(existsSync(base), false)
    assert.equal((await pc.nodia(['ls', '--json'])).stdout.trim(), '[]')
    rmSync(join(host.home, '.nodia-runtime'), { recursive: true, force: true })
  })
})
