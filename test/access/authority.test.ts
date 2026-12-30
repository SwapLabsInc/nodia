import { relayed } from '../../src/access/protocol/schema'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { deliver, install } from '../../src/access/enroll'
import { connect } from '../../src/access/protocol/channel'
import { hex, random } from '../../src/access/protocol/bytes'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { AccessFault, type Binding, type OperationView } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { bundle, eventually, localGuest, Phone, reached, scratch, sweep } from './guest'
import { actor, day, network, targetOf, type Actor } from './network'

const programs = {
  authority: process.env.NODIA_TEST_AUTHORITY!,
  cloud: process.env.NODIA_TEST_CLOUD!
}
const idleMs = 3000
const policy = JSON.stringify({ idleMs, windowMs: 60_000, lostMs: 1500, startMs: 4000 })
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof AccessFault, String(error))
  assert.equal(error.code, expected)
  return true
}

function start(
  t: TestContext,
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  input?: string
) {
  const child = spawn(process.execPath, [program, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  t.after(() => child.kill('SIGKILL'))
  child.stdin!.end(input ?? '')
  const line = new Promise<string>((resolve, reject) => {
    createInterface({ input: child.stdout! }).once('line', resolve)
    child.once('exit', (c) => (c === 0 ? resolve('') : reject(new Error('exit ' + c))))
  })
  return { child, line }
}

// One paid machine with a real runtime in it, a real relay, and a provider and an authority that
// are processes of their own. The owner exists only as signatures made in advance.
async function world(
  t: TestContext,
  options: { state?: 'running' | 'paused'; budgetMs?: number } = {}
) {
  bundle()
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const net = await network([url])
  const [phone, reader] = await Promise.all([actor(), actor()])
  const home = scratch()
  t.after(() => sweep(home))
  const guest = localGuest(home)
  const target = targetOf(1)
  const runtime = await install(guest, { network: net.id, owner: net.owner.me.key, target })
  const directory = join(scratch(), 'authority')
  t.after(() => sweep(join(directory, '..')))
  const init = start(t, programs.authority, [
    'init',
    '--directory',
    directory,
    '--owner=' + net.owner.me.key,
    '--network',
    net.id
  ])
  const keys = JSON.parse(await init.line) as { key: string; seal: string }
  const binding: Binding = {
    ...target,
    node: runtime.node,
    provider: 'fake',
    instance: 'box.sb',
    wake: true,
    maxLeaseMs: 30_000,
    budgetMs: options.budgetMs ?? 60_000,
    until: Date.now() + day
  }
  const snapshot = (
    revision: number,
    devices: Parameters<typeof net.snapshot>[1]['devices'],
    bindings = [binding],
    revoked: string[] = []
  ) =>
    net.snapshot(revision, {
      devices,
      revoked,
      nodes: [
        { me: { key: runtime.node }, seal: runtime.seal, target } as unknown as Actor & {
          target: typeof target
        }
      ],
      authority: { ...keys, bindings }
    })
  const devices = [
    { ...phone, scopes: ['inventory' as const, 'attach' as const, 'wake' as const] },
    { ...reader, scopes: ['inventory' as const] }
  ]
  const one = await snapshot(1, devices)
  await deliver(guest, target, one)
  const cloud = start(t, programs.cloud, [
    'fake-cloud',
    JSON.stringify({
      machines: [{ instance: 'box.sb', home, state: 'running', deadline: Date.now() + idleMs * 2 }]
    })
  ])
  const api = `http://127.0.0.1:${await cloud.line}/`
  const ask = async (body: object) =>
    (await fetch(api, { method: 'POST', body: JSON.stringify(body) })).json()
  const inspect = () =>
    ask({ inspect: 'box.sb' }) as Promise<{
      calls: Record<'read' | 'resume' | 'pause' | 'setDeadline', number>
      machine: { state: string; deadline?: number }
      ranMs: number
    }>
  await start(t, programs.authority, ['apply', '--directory', directory], {}, JSON.stringify(one))
    .line
  let serving: ChildProcess | undefined
  async function serve() {
    const s = start(
      t,
      programs.authority,
      ['serve', '--directory', directory, '--provider', 'fake'],
      {
        NODIA_FAKE_PROVIDER_URL: api,
        NODIA_FAKE_POLICY: policy
      }
    )
    await s.line
    serving = s.child
  }
  const crash = async () => {
    const child = serving!
    child.kill('SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
  }
  if (options.state === 'paused') await ask({ call: 'pause', instance: 'box.sb' })
  await serve()
  async function authority(who: Actor) {
    return reached(async () => {
      const link = await connectRelay({
        url,
        identity: who.me,
        ticket: await net.ticket(who.me.key, 'device')
      })
      t.after(() => link.close())
      const peer = (await link.peers()).find((p) => p.role === 'authority')
      if (!peer) return link.close() as undefined
      return connect(await link.open(keys.key), who.me, {
        surface: 'authority',
        audience: keys.key
      })
    })
  }
  const tap = (): {
    operation: string
    consent: { maxLeaseMs: number; hourlyUsd: number; at: number }
  } & typeof target => ({
    operation: 'op-' + hex(random(16)),
    ...target,
    consent: { maxLeaseMs: 20_000, hourlyUsd: 0.5, at: Date.now() }
  })
  async function open(who = phone) {
    const p = new Phone(who)
    t.after(() => p.close())
    return reached(async () =>
      p.connect({ url, ticket: await net.ticket(who.me.key, 'device') }, runtime.node, target)
    )
  }
  return {
    net,
    phone,
    reader,
    guest,
    target,
    inspect,
    ask,
    serve,
    crash,
    authority,
    tap,
    open,
    snapshot,
    devices
  }
}
const size = { cols: 80, rows: 24 }

test('a task started from a phone finishes with nobody connected, and only then is the machine paused', async (t) => {
  const w = await world(t)
  // The same local command that `nodia agent -- CMD` runs. It is supervised, so its end is known.
  const home = w.guest.env.HOME!
  const task = spawn(
    'script',
    [
      '-qfec',
      `node "${home}/.nodia-runtime/${w.target.workspace}/runtime.cjs" agent ${w.target.workspace} -- sh -c 'sleep 8; echo finished > "$HOME/result"'`,
      '/dev/null'
    ],
    {
      env: w.guest.env,
      cwd: join(home, 'project'),
      stdio: ['pipe', 'ignore', 'ignore']
    }
  )
  // Started, however long this machine takes for it, and then its starter is gone.
  const terminals = join(home, '.nodia-runtime', w.target.workspace, 't')
  await eventually(
    () => existsSync(terminals) && readdirSync(terminals).some((f) => /json$/.test(f))
  )
  await wait(700)
  task.kill('SIGKILL')
  // Well past the idle interval, with every client gone.
  await wait(5500)
  const during = await w.inspect()
  assert.equal(during.machine.state, 'running')
  await eventually(async () => (await w.inspect()).machine.state === 'paused', 12_000)
  const { calls, ranMs } = await w.inspect()
  assert.ok(calls.pause <= 1 && calls.resume === 0)
  assert.ok(ranMs > 8000 && ranMs < 16_000, String(ranMs))

  // Asked for explicitly, it comes back with the result and the same directory.
  const a = await w.authority(w.phone)
  const status = await a.call('status', w.target)
  assert.deepEqual([status.observed.value, status.canWake], ['paused', true])
  const tap = w.tap()
  await a.call('wake', tap)
  const ready = await eventually(async () => {
    const o: OperationView = await a.call('operation', { operation: tap.operation })
    return o.state === 'attach_ready' && o
  }, 25_000)
  assert.ok(ready.deadline! <= tap.consent.at + tap.consent.maxLeaseMs)
  const p = await w.open()
  const shell = await p.channel.call('terminal.create', { kind: 'shell', ...size })
  await p.attach(shell)
  // By its full path: the login files of a machine may set another HOME, and some build machines do.
  await p.write(shell, `echo "result: $(cat '${home}/result')"\n`)
  await p.sees(/result: finished/)
})

test('killing the authority mid-start leads to one start, and killing it for good still ends in a pause', async (t) => {
  const w = await world(t, { state: 'paused' })
  // The provider starts the machine but its answer never arrives.
  await w.ask({ trouble: [{ call: 'resume', how: 'hang', times: 1 }] })
  const a = await w.authority(w.phone)
  const tap = w.tap()
  const lost = a.call('wake', tap)
  lost.catch(() => {})
  await eventually(async () => (await w.inspect()).calls.resume === 1)
  await w.crash()
  await assert.rejects(lost, code('unavailable'))
  await w.serve()
  const again = await w.authority(w.phone)
  assert.equal((await again.call('wake', tap)).operation, tap.operation)
  await eventually(
    async () =>
      (await again.call('operation', { operation: tap.operation })).state === 'attach_ready',
    25_000
  )
  assert.equal((await w.inspect()).calls.resume, 1)

  // Now everything that could ever stop it is gone, except the provider.
  const { pause } = (await w.inspect()).calls
  await w.crash()
  await eventually(async () => (await w.inspect()).machine.state === 'paused', 10_000)
  assert.equal((await w.inspect()).calls.pause, pause)
})

test('nobody without the permission can start or even influence a machine', async (t) => {
  const w = await world(t, { state: 'paused' })
  const before = (await w.inspect()).calls
  const read = await w.authority(w.reader)
  await assert.rejects(read.call('wake', w.tap()), code('unauthorized'))
  await assert.rejects(
    read.call('activity', { ...w.target, sequence: 1, kind: 'working', at: 1 }),
    code('unauthorized')
  )
  assert.equal((await read.call('status', w.target)).canWake, true)
  const a = await w.authority(w.phone)
  await assert.rejects(a.call('reclaim', { ...w.target, epoch: 1 }), code('unauthorized'))
  // The owner takes the phone away. The authority applies that to the channel that is already open.
  const owner = await connectRelay({
    url: relayed(await w.net.routes(w.net.owner.me.key, 'owner'))[0].relay,
    identity: w.net.owner.me,
    ticket: await w.net.ticket(w.net.owner.me.key, 'owner')
  })
  t.after(() => owner.close())
  const peer = (await owner.peers()).find((p) => p.role === 'authority')!.peer
  const o = await connect(await owner.open(peer), w.net.owner.me, {
    surface: 'authority',
    audience: peer
  })
  const next = await w.snapshot(2, w.devices.slice(1), undefined, [w.phone.me.key])
  assert.equal((await o.call('publish', { snapshot: next })).revision, 2)
  await a.closed
  await assert.rejects(w.authority(w.phone).then((c) => c.call('wake', w.tap())))
  const after = (await w.inspect()).calls
  assert.deepEqual(
    [after.resume, after.pause, after.setDeadline],
    [before.resume, before.pause, before.setDeadline]
  )
})
