import { directly, relayed } from '../../src/access/protocol/schema'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, test, type TestContext } from 'node:test'
import { connect } from '../../src/access/protocol/channel'
import { hex, random } from '../../src/access/protocol/bytes'
import { connectRelay } from '../../src/access/protocol/relay-client'
import type { Payloads, Row } from '../../src/access/protocol/schema'
import { openEnvelope, supersedes, verifySnapshot } from '../../src/access/protocol/snapshot'
import { startRelay } from '../../src/access/relay/server'
import { eventually, Phone, reached, sweep } from './guest'
import {
  ask,
  commandLine,
  computer,
  defaultApp,
  luxorCloud,
  luxorMachines,
  openAt,
  pairPhone,
  pairWith,
  plain,
  settled,
  stateOf,
  switchOff,
  typed,
  type Paired
} from './owner-computer'
import { actor } from './network'

await commandLine(async () => ({
  ...(await import('../../src/access/owner')),
  ...(await import('../../src/access/address/luxor')),
  ...(await import('../../src/errors'))
}))

const idleMs = 4000
// Speaks Claude Code's hook contract: the settings it was given decide what runs when.
const agent = `#!/usr/bin/env node
const { execSync } = require('node:child_process'), { writeFileSync } = require('node:fs')
const { hooks } = JSON.parse(process.argv[process.argv.indexOf('--settings') + 1])
const fire = (event) => hooks[event].forEach((h) => h.hooks.forEach((x) => execSync(x.command, { input: '{}' })))
fire('SessionStart')
console.log('ready')
process.stdin.on('data', (text) => {
  fire('UserPromptSubmit')
  console.log('working')
  setTimeout(() => { writeFileSync(process.env.HOME + '/answer', 'forty-two'); fire('Stop'); console.log('finished') }, ${idleMs * 2})
})
`

async function withRelay(t: TestContext) {
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const pc = computer(url)
  const names = ['checkout', 'billing'] as const
  const homes = Object.fromEntries(names.map((n) => [n, join(pc.hosts, n)])) as Record<
    (typeof names)[number],
    string
  >
  const cleanup: (() => unknown)[] = [() => pc.close(), ...names.map((n) => () => sweep(homes[n]))]
  t.after(async () => {
    for (const step of cleanup.reverse()) await step()
  })

  // Two Luxor machines as Nodia records them. A stand-in for the local AgentBox hub confirms who they are,
  // and a stand-in `ssh` reaches them. Creating them through the real service is not part of this test.
  const machines = { checkout: ['a', 'box1', 'sb1'], billing: ['b', 'box2', 'sb2'] } as const
  const hubWrites: string[] = []
  const hub = createServer((request, response) => {
    if (request.method !== 'GET') hubWrites.push(request.url!)
    const found = Object.values(machines).find(([, box]) => request.url!.endsWith(box))
    if (!found) return void response.writeHead(404).end('{}')
    const [letter, id, sandboxId] = found
    response.end(
      JSON.stringify({ id, provider: 'tenki', sandboxId, name: 'nodia-' + letter.repeat(24) })
    )
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => hub.close())
  pc.env.AGENTBOX_RELAY_PORT = String((hub.address() as AddressInfo).port)
  mkdirSync(join(pc.home, '.agentbox', 'hub'), { recursive: true })
  writeFileSync(join(pc.home, '.agentbox', 'hub', 'token'), 'local')
  const wsOf = (n: (typeof names)[number]) => 'ws-' + machines[n][0].repeat(24)
  function add(name: (typeof names)[number]) {
    const [letter, boxId, sandboxId] = machines[name]
    const at = Date.now() + 3_600_000
    const dir = join(pc.home, '.nodia', 'nodia-' + letter.repeat(24))
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({ boxId, sandboxId, limitAt: at, idleAt: at })
    )
    mkdirSync(join(pc.home, '.nodia', 'workspaces'), { recursive: true })
    writeFileSync(
      join(pc.home, '.nodia', 'workspaces', name + '.json'),
      JSON.stringify({
        version: 1,
        name,
        workspaceId: wsOf(name),
        project: pc.home,
        createdAt: Date.now(),
        state: 'running',
        target: { provider: 'luxor', instance: `${boxId}.${sandboxId}` }
      })
    )
  }
  writeFileSync(
    join(pc.root, 'bin', 'ssh'),
    `#!/bin/sh
for a; do case "$a" in ProxyCommand=*sb1*) h=checkout;; ProxyCommand=*sb2*) h=billing;; esac; last=$a; done
export HOME="${pc.hosts}/$h" SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH="${pc.hosts}/$h/bin:$PATH"
cd "$HOME" && exec /bin/sh -c "$(printf %s "$last" | sed "1s#/workspace#$HOME#")"
`
  )
  for (const n of names) {
    mkdirSync(join(homes[n], 'bin'), { recursive: true })
    writeFileSync(join(homes[n], 'bin', 'claude'), agent)
    chmodSync(join(homes[n], 'bin', 'claude'), 0o755)
    writeFileSync(join(homes[n], '.profile'), `export PATH="$HOME/bin:$PATH"\n`)
  }

  // One machine, one pairing, then a second machine that nobody scans for.
  add('checkout')
  const phone = await actor()
  const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
  const digits = Promise.withResolvers<string>()
  const pairing = pairPhone(phone, invited, digits.resolve)
  pairing.catch(digits.reject)
  const verification = await digits.promise
  await pc.rpc({
    method: 'access.pair.approve',
    invitation: invited.invitation,
    verification,
    scopes: ['inventory', 'attach'],
    acceptShellAccess: true
  })
  let known: Paired = await pairing
  add('billing')

  // The provider and the lifecycle authority are processes of their own, somewhere else.
  const elsewhere = (program: string, args: string[], env: NodeJS.ProcessEnv = {}, input = '') => {
    const child = spawn(process.execPath, [program, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['pipe', 'pipe', 'inherit']
    })
    cleanup.push(() => child.kill('SIGKILL'))
    child.stdin!.end(input)
    return new Promise<string>((resolve) => {
      createInterface({ input: child.stdout! }).once('line', resolve)
      child.once('exit', () => resolve(''))
    })
  }
  const api = `http://127.0.0.1:${await elsewhere(process.env.NODIA_TEST_CLOUD!, [
    'fake-cloud',
    JSON.stringify({
      machines: names.map((n) => ({
        instance: `${machines[n][1]}.${machines[n][2]}`,
        home: homes[n],
        state: 'running',
        deadline: Date.now() + 14_000
      }))
    })
  ])}/`
  const inspect = async (n: (typeof names)[number]) =>
    (
      await fetch(api, {
        method: 'POST',
        body: JSON.stringify({ inspect: `${machines[n][1]}.${machines[n][2]}` })
      })
    ).json() as Promise<{
      calls: Record<'resume' | 'pause' | 'setDeadline', number>
      machine: { state: string }
      ranMs: number
    }>
  const directory = join(pc.root, 'authority')
  const manifest = JSON.parse(known.verified.snapshot.manifest.body) as { network: string }
  const keys = JSON.parse(
    await elsewhere(process.env.NODIA_TEST_AUTHORITY!, [
      'init',
      '--directory',
      directory,
      '--owner=' + known.owner,
      '--network',
      manifest.network
    ])
  )
  const set = await pc.nodia([
    'access',
    'authority',
    'set',
    '--key=' + keys.key,
    '--seal=' + keys.seal,
    '--wake',
    ...names.map(wsOf)
  ])
  assert.match(set.stdout, /has not answered yet/)
  const { stdout: first } = await pc.nodia(['access', 'authority', 'snapshot'])
  await elsewhere(process.env.NODIA_TEST_AUTHORITY!, ['apply', '--directory', directory], {}, first)
  await elsewhere(
    process.env.NODIA_TEST_AUTHORITY!,
    ['serve', '--directory', directory, '--provider', 'fake'],
    {
      NODIA_FAKE_PROVIDER_URL: api,
      NODIA_FAKE_POLICY: JSON.stringify({ idleMs, windowMs: 120_000, lostMs: 2000, startMs: 5000 })
    }
  )
  // The phone was paired before starting was possible, so it is allowed to now, by hand.
  await eventually(async () => {
    await pc.rpc({ method: 'access.sync' })
    return (await pc.nodia(['devices', 'allow', phone.me.key, 'start'])).code === 0
  }, 30_000)
  const listed = await eventually(async () => {
    await pc.rpc({ method: 'access.sync' })
    const l = await pc.rpc({ method: 'access.list' })
    return (
      l.rows.length === 2 &&
      l.rows.every((r) => r.capabilities.wake) &&
      l.replication.pending === 0 &&
      l
    )
  }, 30_000)

  // Off. Not only idle: nothing of this computer's Nodia can be read any more.
  await eventually(async () => {
    const { spawnSync } = await import('node:child_process')
    return spawnSync('pgrep', ['-f', join(pc.home)]).status !== 0
  })
  const off = pc.home + '.off'
  renameSync(pc.home, off)

  async function refresh(): Promise<Payloads['device']> {
    const [{ relay: at, ticket }] = relayed(known.view.routes)
    const link = await connectRelay({ url: at, identity: phone.me, ticket })
    try {
      for (const { peer } of (await link.peers()).filter((p) => p.role === 'node')) {
        const channel = await connect(await link.open(peer), phone.me, {
          surface: 'runtime',
          audience: peer
        })
        const { snapshot } = await channel.call('directory.fetch', {
          have: { epoch: known.view.epoch, revision: known.view.revision }
        })
        channel.close()
        if (!snapshot) continue
        const next = await verifySnapshot(snapshot, known.owner, phone.me.key)
        if (supersedes(known.verified, next))
          known = {
            ...known,
            verified: next,
            view: await openEnvelope('device', next, phone.me.key, phone.keys.seal)
          }
      }
    } finally {
      link.close()
    }
    return known.view
  }
  const targetOf = ({ workspace, incarnation, generation }: Row) => ({
    workspace,
    incarnation,
    generation
  })
  const open = async (row: Row) => {
    const p = new Phone(phone)
    cleanup.push(() => p.close())
    return reached(() =>
      p.connect({ url, ticket: known.view.routes[0].ticket }, row.node!, targetOf(row))
    )
  }
  const authority = async () => {
    const link = await connectRelay({
      url,
      identity: phone.me,
      ticket: known.view.routes[0].ticket
    })
    cleanup.push(() => link.close())
    return connect(await link.open(keys.key), phone.me, {
      surface: 'authority',
      audience: keys.key
    })
  }
  const view = await refresh()
  assert.deepEqual(view.rows.map((r) => r.label).sort(), ['billing', 'checkout'])
  assert.equal(view.revision, listed.replication.revision)
  const billing = view.rows.find((r) => r.label === 'billing')!
  const one = await open(billing)
  const shell = await one.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
  await one.attach(shell)
  await one.write(shell, 'echo "me=$$"\n')
  const [, pid] = await one.sees(/me=(\d+)/)
  one.close()

  // Nobody types and nothing works, so both stop. Looking at the list does not keep them up.
  const quiet = Date.now()
  while (Date.now() - quiet < idleMs - 1500) {
    await refresh()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  await eventually(async () => {
    const both = await Promise.all(names.map(inspect))
    return both.every((m) => m.machine.state === 'paused')
  }, 15_000)
  const asleep = (await inspect('billing')).calls
  assert.equal(asleep.resume, 0)

  // Exactly one is started, by name, after a confirmation.
  const wake = async () => {
    const a = await authority()
    const status = await a.call('status', targetOf(billing))
    const operation = 'op-' + hex(random(16))
    await a.call('wake', {
      operation,
      ...targetOf(billing),
      consent: { maxLeaseMs: status.maxLeaseMs!, hourlyUsd: status.hourlyUsd!, at: Date.now() }
    })
    await eventually(
      async () => (await a.call('operation', { operation })).state === 'attach_ready',
      30_000
    )
  }
  await wake()
  assert.equal((await inspect('checkout')).machine.state, 'paused')
  const two = await open(billing)
  assert.deepEqual(
    (await two.channel.call('terminal.list', {})).map((i) => i.life),
    [shell.life]
  )
  await two.attach(shell)
  await two.write(shell, 'echo "same=$$"\n')
  assert.equal((await two.sees(/same=(\d+)/))[1], pid)
  const claude = await two.channel.call('terminal.create', { kind: 'claude', cols: 80, rows: 24 })
  await two.attach(claude)
  await two.sees(/ready/)
  await two.write(claude, 'what is the answer?\n')
  await two.sees(/working/)
  const began = Date.now()
  two.close()

  // The phone is gone. Work outlasts the idle interval, then its end is what lets the machine stop.
  await eventually(async () => (await inspect('billing')).machine.state === 'paused', 40_000)
  assert.ok(Date.now() - began > idleMs * 2, 'paused during work')
  await wake()
  const three = await open(billing)
  await three.attach(claude)
  await three.sees(/finished/)
  await three.attach(shell)
  await three.write(shell, 'echo "answer: $(cat "$HOME/answer")"\n')
  await three.sees(/answer: forty-two/)
  three.close()

  // Back on. The computer reads what happened and changes nothing on the machines.
  const before = (await inspect('billing')).calls
  renameSync(off, pc.home)
  // What the registry knows once somebody has looked: both stopped when nobody was working.
  await eventually(async () => (await inspect('billing')).machine.state === 'paused', 15_000)
  for (const n of names) {
    const record = join(pc.home, '.nodia', 'workspaces', n + '.json')
    writeFileSync(
      record,
      JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), state: 'paused' })
    )
  }
  hubWrites.length = 0
  await pc.rpc({ method: 'access.sync' })
  const home = await pc.rpc({ method: 'access.list' })
  assert.deepEqual(home.rows.map((r) => r.workspace).sort(), names.map(wsOf).sort())
  assert.deepEqual(home.rows.map(targetOf), listed.rows.map(targetOf))
  assert.deepEqual(home.tombstones, [])
  const after = (await inspect('billing')).calls
  assert.equal(after.resume, 2)
  assert.equal(before.resume, 2)
  assert.deepEqual(hubWrites, [])

  // Taking the leases back counts only once the service has said that it let go. Then it really has:
  // it does not pause the machine that it was about to, and the local record is not hours old.
  const removed = await pc.nodia(['access', 'authority', 'remove'])
  assert.match(removed.stdout, /keeps every lease again/, removed.stderr)
  const local = (n: (typeof names)[number]) =>
    JSON.parse(
      readFileSync(
        join(pc.home, '.nodia', 'nodia-' + machines[n][0].repeat(24), 'state.json'),
        'utf8'
      )
    )
  assert.ok(local('billing').idleAt > Date.now() + 10 * 60_000)
  const { pause } = (await inspect('billing')).calls
  await new Promise((resolve) => setTimeout(resolve, idleMs + 1000))
  assert.equal((await inspect('billing')).calls.pause, pause)
  assert.equal((await pc.rpc({ method: 'access.capabilities' })).wake, false)
  t.diagnostic(
    'billed ' +
      Math.round((await inspect('billing')).ranMs / 1000) +
      ' s and ' +
      Math.round((await inspect('checkout')).ranMs / 1000) +
      ' s'
  )
}

async function alone(t: TestContext) {
  const pc = computer(undefined, defaultApp)
  const cloud = await luxorCloud()
  const machines = await luxorMachines(pc, cloud)
  const cleanup: (() => unknown)[] = [() => pc.close(), () => cloud.close(), () => machines.close()]
  t.after(async () => {
    for (const step of cleanup.reverse()) await step()
  })
  const undo = (step: () => unknown) => void cleanup.push(step)
  const billing = machines.add('billing', 'b')
  const checkout = machines.add('checkout', 'c')
  const phone = await actor()
  const { paired } = await pairWith(pc, phone)
  await settled(pc, 2)
  // Each machine has an address of its own, and one more address leads to the newer of the two.
  const shared = () => cloud.addresses().find((a) => a.slug === stateOf(pc).home.slug)?.session
  assert.equal(cloud.addresses().length, 3)
  assert.equal(shared(), checkout.sandboxId)

  // Off. Nothing of the owner's runs, and there never was a relay.
  const back = await switchOff(pc)
  const both = await eventually(async () => {
    const next = await ask(phone, paired)
    return next.view.rows.length === 2 && next.view.rows.every((r) => r.node && r.direct) && next
  }, 25_000)
  assert.deepEqual(both.view.rows.map((r) => r.label).sort(), ['billing', 'checkout'])
  assert.deepEqual(
    both.view.routes.map((r) => r.relay),
    [undefined]
  )
  const row = (view: Paired, label: string) => view.view.rows.find((r) => r.label === label)!
  for (const label of ['billing', 'checkout'])
    await typed(
      await openAt(undo, phone, both, row(both, label)),
      'echo "in $(pwd)"\n',
      new RegExp(`in ${label === 'billing' ? billing.home : checkout.home}`)
    )
  // A phone that knows nothing but the shared address finds the newest machine behind it, and
  // only that one: a server of one runtime forwards for nobody else.
  const home = both.view.home!
  assert.ok(!both.view.rows.some((r) => r.direct!.includes(home)))
  await typed(await openAt(undo, phone, both, row(both, 'checkout'), home), 'echo hi\n', /hi/)
  const [way] = directly(both.view.routes, home)
  const link = await connectRelay({ url: plain(way.relay), identity: phone.me, ticket: way.ticket })
  undo(() => link.close())
  await assert.rejects(link.open(row(both, 'billing').node!), /offline|unavailable/i)

  // Back on, and a third machine. The phone learns of it from whichever answers, and the shared
  // address has moved there without changing.
  back()
  const third = machines.add('third', 'd')
  await pc.rpc({ method: 'access.sync' })
  const three = await eventually(async () => {
    const next = await ask(phone, both)
    return next.view.rows.filter((r) => r.node && r.direct).length === 3 && next
  }, 25_000)
  assert.equal(three.view.home, home)
  assert.equal(shared(), third.sandboxId)
  await typed(
    await openAt(undo, phone, three, row(three, 'third'), home),
    'echo "in $(pwd)"\n',
    new RegExp(`in ${third.home}`)
  )
  // Nothing changed, so the next pass moves nothing and makes nothing.
  const moves = () => cloud.calls.filter((c) => ['expose', 'bind', 'unbind', 'delete'].includes(c))
  const before = moves().length
  await pc.rpc({ method: 'access.sync' })
  assert.equal(moves().length, before)

  // The newest one is paused: the shared address goes to the newest that still runs, and the
  // paused machine keeps its own for when it is back.
  machines.pause('third', 'd')
  await pc.rpc({ method: 'access.sync' })
  assert.equal(shared(), checkout.sandboxId)
  assert.equal(cloud.addresses().length, 4)
  assert.equal(stateOf(pc).home.url, home)
  // Luxor would give it another name this time. Then nobody is told a shared address at all.
  cloud.settings.rehost = true
  machines.pause('third', 'd', false)
  await pc.rpc({ method: 'access.sync' })
  assert.equal(shared(), undefined)
  assert.equal(stateOf(pc).home.url, undefined)
  const renamed = await eventually(async () => {
    const next = await ask(phone, three)
    return next.view.revision > three.view.revision && next
  })
  assert.equal(renamed.view.home, undefined)
  await pc.rpc({ method: 'access.sync' })
  assert.equal(shared(), undefined)

  // The newest is paused once more, and the shared address is made anew on the one that runs.
  machines.pause('third', 'd')
  await pc.rpc({ method: 'access.sync' })
  assert.equal(shared(), checkout.sandboxId)
  // A machine that is left out gives its address back. One that is paused keeps its own, and both
  // go with the last phone, whether their machine runs or not.
  assert.equal((await pc.nodia(['access', 'exclude', billing.workspaceId])).code, 0)
  assert.deepEqual(
    cloud
      .addresses()
      .map((a) => a.session)
      .sort(),
    [checkout.sandboxId, checkout.sandboxId, third.sandboxId]
  )
  await pc.rpc({ method: 'access.devices.revoke', device: phone.me.key })
  assert.deepEqual(cloud.addresses(), [])
  assert.deepEqual(stateOf(pc).leaving ?? [], [])
}

// Each has its own computer, machines and provider, so neither waits for the other.
describe('the whole way', { concurrency: true }, () => {
  test(
    'create, pair once, turn the computer off, idle, wake one, work, recover, come back',
    withRelay
  )
  test(
    'no relay anywhere: pair through one machine, switch the computer off, open both, learn of a third',
    alone
  )
})
