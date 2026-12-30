import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp } from 'node:http'
import { createServer, type AddressInfo, type Socket as Tcp } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { random, toBase64, utf8 } from '../../src/access/protocol/bytes'
import {
  deliver,
  install,
  remove,
  status,
  type Guest,
  type GuestActivity
} from '../../src/access/enroll'
import { accept } from '../../src/access/protocol/channel'
import { routeId } from '../../src/access/protocol/keys'
import { invitationLink, mailboxForSecret } from '../../src/access/protocol/pairing'
import type { Pipe } from '../../src/access/protocol/pipe'
import { connectRelay } from '../../src/access/protocol/relay-client'
import {
  AccessFault,
  directly,
  type Bodies,
  type Snapshot,
  type Target
} from '../../src/access/protocol/schema'
import { takeLock } from '../../src/access/runtime/store'
import { sign } from '../../src/access/protocol/signed'
import { forReader, openEnvelope, verifySnapshot } from '../../src/access/protocol/snapshot'
import { startRelay } from '../../src/access/relay/server'
import {
  bundle,
  daemonPid,
  directSnapshot,
  eventually,
  patient,
  freePort,
  knock,
  localGuest,
  Phone,
  reached,
  scratch,
  socketTo,
  sweep,
  type Placed
} from './guest'
import { actor, day, network, targetOf, type Actor } from './network'
import { defaultApp, pairPhone } from './owner-computer'

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof AccessFault, String(error))
  assert.equal(error.code, expected, error.message)
  return true
}
type Node = { guest: Guest; home: string; target: Target; me: { key: string }; seal: string }

async function world(t: TestContext, count = 1, options: { websocket?: boolean } = {}) {
  bundle()
  const relay = await startRelay({ origins: ['https://app.example'], ...options })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const net = await network([url])
  const nodes: Node[] = []
  for (let i = 1; i <= count; i++) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home)
    const target = targetOf(i)
    const installed = await install(guest, { network: net.id, owner: net.owner.me.key, target })
    nodes.push({ guest, home, target, me: { key: installed.node }, seal: installed.seal })
  }
  const asActors = (list: Node[]) => list as unknown as (Actor & { target: Target })[]
  const snapshot = (
    revision: number,
    input: Parameters<typeof net.snapshot>[1] & { on?: Node[] }
  ) => {
    const { on = nodes, ...rest } = input
    return net.snapshot(revision, { ...rest, nodes: asActors(on) })
  }
  const phones: Phone[] = []
  t.after(() => phones.forEach((p) => p.close()))
  async function phone(who: Actor, node = nodes[0], target?: Target) {
    const p = new Phone(who)
    phones.push(p)
    const ticket = await net.ticket(who.me.key, 'device')
    // The runtime registers itself, so a phone may simply have to wait for it.
    return reached(() => p.connect({ url, ticket }, node.me.key, target))
  }
  return { relay, net, nodes, snapshot, phone, url }
}
const size = { cols: 80, rows: 24 }

// This file, started again by one of its own tests: tries for a lock at one moment with others.
if (process.env.NODIA_TEST_LOCK) {
  while (Date.now() < Number(process.env.NODIA_TEST_AT));
  console.log(takeLock(process.env.NODIA_TEST_LOCK) ? 'taken' : 'busy')
  await new Promise((resolve) => setTimeout(resolve, 400))
  process.exit(0)
}
const envs = new Map<string, NodeJS.ProcessEnv>()
// Runtimes that answer at addresses of their own. No relay runs anywhere.
async function alone(t: TestContext, count = 1) {
  bundle()
  const net = await network([])
  const nodes: (Node & Placed & { url: string })[] = []
  for (let i = 1; i <= count; i++) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home)
    const target = targetOf(i)
    const port = await freePort()
    const url = `http://127.0.0.1:${port}/`
    const installed = await install(guest, {
      network: net.id,
      owner: net.owner.me.key,
      target,
      direct: { listen: { host: '127.0.0.1', port }, url, origins: ['https://app.example/'] }
    })
    nodes.push({ guest, home, target, me: { key: installed.node }, seal: installed.seal, url })
    envs.set(home, guest.env)
  }
  const snapshot = (revision: number, input: Omit<Parameters<typeof directSnapshot>[2], 'nodes'>) =>
    directSnapshot(net, revision, { ...input, nodes })
  const phones: Phone[] = []
  t.after(() => phones.forEach((p) => p.close()))
  async function phone(who: Actor, node = nodes[0], ms?: number) {
    const p = new Phone(who)
    phones.push(p)
    const ticket = await net.ticket(who.me.key, 'device')
    return reached(() => p.connect({ url: node.url, ticket }, node.me.key, node.target), ms)
  }
  const run = (n: Node, command: string) =>
    n.guest.run(
      `node "$HOME/.nodia-runtime/${n.target.workspace}/runtime.cjs" ${command} ${n.target.workspace}`
    )
  return { net, nodes, snapshot, phone, run }
}

for (const websocket of [true, false])
  test(`a phone rejoins the same live program after the first client is gone${websocket ? '' : ', over HTTP only'}`, async (t) => {
    const w = await world(t, 1, { websocket })
    const [desktop, mobile] = await Promise.all([actor(), actor()])
    assert.deepEqual(
      await deliver(
        w.nodes[0].guest,
        w.nodes[0].target,
        await w.snapshot(1, { devices: [desktop, mobile] })
      ),
      { epoch: 1, revision: 1 }
    )
    const first = await w.phone(desktop, w.nodes[0], w.nodes[0].target)
    const shell = await first.channel.call('terminal.create', { kind: 'shell', ...size })
    await first.attach(shell)
    await first.write(shell, 'echo pid=$$ size=$(stty size)\n')
    const [, pid] = await first.sees(/pid=(\d+) size=24 80/)
    first.close()

    const second = await w.phone(mobile)
    const [listed] = await second.channel.call('terminal.list', {})
    assert.equal(listed.life, shell.life)
    const attached = await second.attach(listed)
    assert.equal(attached.gap, false)
    await second.sees(new RegExp('pid=' + pid))
    second.output = ''
    // Nobody else is here, so the phone may type at once.
    await second.write(listed, 'echo again=$$\n')
    assert.equal((await second.sees(/again=(\d+)/))[1], pid)

    const back = await w.phone(desktop)
    assert.equal((await back.attach(listed)).info.writer, 'other')
    await assert.rejects(back.write(listed, 'echo no\n'), code('not_writer'))
    assert.equal(
      (await back.channel.call('terminal.claim', { terminal: listed.terminal, life: listed.life }))
        .writer,
      'you'
    )
    await eventually(() => second.infos.some((i) => i.writer === 'other'))
    await assert.rejects(second.write(listed, 'echo no\n'), code('not_writer'))
    // Whoever typed leaves. The only one still there is told that it may type, and does.
    back.close()
    await eventually(() => second.infos.at(-1)?.writer === 'you')
    // It was only away for a moment, and nobody typed meanwhile.
    const returned = await w.phone(desktop)
    assert.equal((await returned.attach(listed)).info.writer, 'you')
    await eventually(() => second.infos.at(-1)?.writer === 'other')
    returned.close()
    await eventually(() => second.infos.at(-1)?.writer === 'you')
    await second.write(listed, 'echo mine=$$\n')
    const late = await w.phone(desktop)
    assert.equal((await late.attach(listed)).info.writer, 'other')
    await second.write(listed, 'echo home=$$; exit 3\n')
    assert.equal((await second.sees(/home=(\d+)/))[1], pid)
    assert.equal(
      (await eventually(() => second.infos.find((i) => i.state === 'exited'))).exitCode,
      3
    )
    await assert.rejects(second.write(listed, 'x'), code('stale_target'))
  })

test('killing the network process loses neither the program nor a byte of its output', async (t) => {
  const w = await world(t)
  const phone = await actor()
  await deliver(w.nodes[0].guest, w.nodes[0].target, await w.snapshot(1, { devices: [phone] }))
  const before = await w.phone(phone)
  const shell = await before.channel.call('terminal.create', { kind: 'shell', ...size })
  await before.attach(shell, 0)
  await before.write(
    shell,
    'stty -echo; i=0; while [ $i -lt 400 ]; do i=$((i+1)); echo "line $i."; sleep 0.01; done; echo pid=$$\n'
  )
  await before.sees(/line 50\./)
  const pid = daemonPid(w.nodes[0].home, w.nodes[0].target)
  process.kill(pid, 'SIGKILL')
  await before.channel.closed
  const after = await w.phone(phone)
  assert.notEqual(daemonPid(w.nodes[0].home, w.nodes[0].target), pid)
  const { gap } = await after.attach(shell, before.cursor)
  assert.equal(gap, false)
  await after.sees(/pid=\d+/)
  assert.deepEqual([...before.gaps, ...after.gaps], [])
  const lines = [...(before.output + after.output).matchAll(/line (\d+)\./g)].map((m) =>
    Number(m[1])
  )
  assert.deepEqual(
    lines,
    Array.from({ length: 400 }, (_, i) => i + 1)
  )
})

test('a runtime that was away learns the newest directory from a sibling and never goes back', async (t) => {
  const w = await world(t, 3)
  const [a, b, c] = w.nodes
  const phone = await actor()
  const one = await w.snapshot(1, { devices: [phone] })
  for (const n of w.nodes) await deliver(n.guest, n.target, one)
  const run = (n: Node, command: string) =>
    n.guest.run(
      `node "$HOME/.nodia-runtime/${n.target.workspace}/runtime.cjs" ${command} ${n.target.workspace}`
    )
  await run(b, 'stop')
  const two = await w.snapshot(2, { devices: [phone] })
  await deliver(a.guest, a.target, two)
  // The third runtime was told by its sibling, not by the owner.
  await eventually(async () => (await status(c.guest, c.target)).version?.revision === 2)
  assert.equal((await status(b.guest, b.target)).running, false)
  await run(a, 'stop')
  await run(b, 'start')
  await eventually(async () => (await status(b.guest, b.target)).version?.revision === 2)

  const foreign = await network([w.url])
  const bad: [Snapshot, string][] = [
    [await w.snapshot(2, { devices: [phone, await actor()] }), 'conflict'],
    [await w.snapshot(3, { devices: [phone], epoch: 2 }), 'rollback'],
    [await foreign.snapshot(9, {}), 'unauthorized']
  ]
  for (const [snapshot] of bad) await assert.rejects(deliver(b.guest, b.target, snapshot))
  assert.equal((await deliver(b.guest, b.target, one)).revision, 2)
  await run(b, 'stop')
  await run(b, 'start')
  assert.equal((await status(b.guest, b.target)).version?.revision, 2)
  // The phone can fetch that revision from this sibling, and gets only its own envelope.
  const p = await w.phone(phone, b)
  const { snapshot } = await p.channel.call('directory.fetch', { have: { epoch: 1, revision: 1 } })
  assert.deepEqual(Object.keys(snapshot!.envelopes), [phone.me.key])
  assert.equal(snapshot!.manifest.body, two.manifest.body)
})

test('access follows the newest revision on channels that are already open', async (t) => {
  const w = await world(t, 2)
  const [node, sibling] = w.nodes
  const [phone, reader, other] = await Promise.all([actor(), actor(), actor()])
  const everyone = [phone, { ...reader, scopes: ['inventory' as const] }, other]
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: everyone }))
  const live = await w.phone(phone)
  const shell = await live.channel.call('terminal.create', { kind: 'shell', ...size })
  await live.attach(shell)
  const listOnly = await w.phone(reader)
  assert.equal((await listOnly.channel.call('directory.version', {})).revision, 1)
  const { terminal, life } = shell
  for (const attempt of [
    () => listOnly.channel.call('terminal.list', {}),
    () => listOnly.attach(shell),
    () => listOnly.write(shell, 'id\n'),
    () => listOnly.channel.call('terminal.create', { kind: 'shell', ...size }),
    () => listOnly.channel.call('terminal.claim', { terminal, life })
  ])
    await assert.rejects(attempt(), code('unauthorized'))
  await assert.rejects(w.phone(phone, node, targetOf(1, 2)), code('stale_target'))

  const steady = await w.phone(other)
  await deliver(
    node.guest,
    node.target,
    await w.snapshot(2, { devices: [other], revoked: [phone.me.key] })
  )
  assert.match(await live.channel.closed, /peer|closed|revoked/)
  await assert.rejects(w.phone(phone), code('revoked'))
  assert.equal((await steady.channel.call('terminal.list', {})).length, 1)

  // A sibling runtime is trusted with ciphertext, not with terminals.
  const keys = JSON.parse(
    readFileSync(
      join(sibling.home, '.nodia-runtime', sibling.target.workspace, 'identity.json'),
      'utf8'
    )
  ).keys
  const { importKeys, identity } = await import('../../src/access/protocol/keys')
  const pair = await importKeys(keys)
  const p = new Phone({ me: await identity(pair.sign), keys: pair, seal: sibling.seal })
  t.after(() => p.close())
  await p.connect({ url: w.url, ticket: await w.net.ticket(sibling.me.key, 'node') }, node.me.key)
  assert.equal((await p.channel.call('directory.version', {})).revision, 2)
  await assert.rejects(p.channel.call('terminal.list', {}), code('unauthorized'))
  await assert.rejects(p.write(shell, 'id\n'), code('unauthorized'))
})

test('a runtime with an address of its own needs no relay, and forwards for nobody else', async (t) => {
  bundle()
  const relay = await startRelay({ origins: ['https://app.example'] })
  const net = await network([`http://127.0.0.1:${relay.port}/`])
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  const home = scratch()
  t.after(() => sweep(home))
  const guest = localGuest(home)
  const target = targetOf(1)
  const url = `http://127.0.0.1:${port}/`
  const { node, seal } = await install(guest, {
    network: net.id,
    owner: net.owner.me.key,
    target,
    direct: { listen: { host: '127.0.0.1', port }, url, origins: ['https://app.example/'] }
  })
  const [phone, sibling] = await Promise.all([actor(), actor()])
  const nodes = [{ me: { key: node }, seal, target } as unknown as Actor & { target: Target }]
  await deliver(guest, target, await net.snapshot(1, { devices: [phone], nodes }))
  await relay.close()
  const p = new Phone(phone)
  t.after(() => p.close())
  const ticket = await net.ticket(phone.me.key, 'device')
  await reached(() => p.connect({ url, ticket }, node, target))
  const shell = await p.channel.call('terminal.create', { kind: 'shell', ...size })
  await p.attach(shell)
  await p.write(shell, 'echo "direct $((6*7))"\n')
  await p.sees(/direct 42/)
  // A sibling may call this runtime here. Nobody can find it or reach it through this address.
  const calling = await connectRelay({
    url,
    identity: sibling.me,
    ticket: await net.ticket(sibling.me.key, 'node')
  })
  t.after(() => calling.close())
  const link = await connectRelay({ url, identity: phone.me, ticket })
  t.after(() => link.close())
  assert.deepEqual(await link.peers(), [{ peer: node, role: 'node' }])
  await assert.rejects(link.open(sibling.me.key), code('unavailable'))
  await assert.rejects(
    connectRelay({
      url,
      identity: sibling.me,
      ticket: await net.ticket(sibling.me.key, 'authority')
    }),
    code('unauthorized')
  )
})

test('nonsense from an admitted phone ends its own channel and nothing else', async (t) => {
  const w = await world(t)
  const [node] = w.nodes
  const [reader, other] = await Promise.all([actor(), actor()])
  await deliver(
    node.guest,
    node.target,
    await w.snapshot(1, { devices: [{ ...reader, scopes: ['inventory'] }, other] })
  )
  const steady = await w.phone(other)
  const pid = daemonPid(node.home, node.target)
  for (const text of ['null', '[]', '7', '{"i":1,"m":"__proto__","p":null}', '{']) {
    const p = await w.phone(reader)
    ;(p.channel as unknown as { frame: (kind: number, body: Uint8Array) => void }).frame(
      0,
      utf8(text)
    )
    await Promise.race([p.channel.closed, new Promise((resolve) => setTimeout(resolve, 200))])
    p.close()
  }
  assert.deepEqual(await steady.channel.call('terminal.list', {}), [])
  assert.equal(daemonPid(node.home, node.target), pid)
})

test('a workspace that was left out stops serving, and works again once it is back in', async (t) => {
  const w = await world(t, 2)
  const [node] = w.nodes
  const phone = await actor()
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [phone] }))
  const p = await w.phone(phone)
  const out = await w.snapshot(2, { devices: [phone], on: w.nodes.slice(1) })
  assert.equal((await deliver(node.guest, node.target, out)).revision, 2)
  await p.channel.closed
  await eventually(async () => !(await status(node.guest, node.target)).running)
  assert.equal(
    (await deliver(node.guest, node.target, await w.snapshot(3, { devices: [phone] }))).revision,
    3
  )
  assert.deepEqual(await (await w.phone(phone)).channel.call('terminal.list', {}), [])
})

test('an ended window stays ended when the clock is set back', async (t) => {
  const w = await world(t)
  const [node] = w.nodes
  const phone = await actor()
  await deliver(
    node.guest,
    node.target,
    await w.snapshot(1, { devices: [{ ...phone, until: Date.now() + 3000 }] })
  )
  const p = await w.phone(phone)
  await eventually(async () =>
    p.channel.call('terminal.list', {}).then(
      () => false,
      (e) => e.code === 'expired'
    )
  )
  const dir = join(node.home, '.nodia-runtime', node.target.workspace)
  const run = (command: string) =>
    node.guest.run(`node "${dir}/runtime.cjs" ${command} ${node.target.workspace}`)
  await run('stop')
  // What a machine whose clock went back an hour looks like to the runtime.
  writeFileSync(join(dir, 'clock'), String(Date.now() + 3_600_000))
  await run('start')
  await deliver(
    node.guest,
    node.target,
    await w.snapshot(2, { devices: [{ ...phone, until: Date.now() + 60_000 }] })
  )
  await assert.rejects(w.phone(phone), code('expired'))
})

test('input is applied once, and lost scrollback is reported', async (t) => {
  const w = await world(t)
  const phone = await actor()
  await deliver(w.nodes[0].guest, w.nodes[0].target, await w.snapshot(1, { devices: [phone] }))
  const p = await w.phone(phone)
  const shell = await p.channel.call('terminal.create', { kind: 'shell', ...size })
  await p.attach(shell)
  await p.write(shell, 'n=0; stty -echo\n')
  const id = '00000000000000aa'
  assert.deepEqual(await p.write(shell, 'n=$((n+1)); echo "n=$n;"\n', id), { duplicate: false })
  assert.deepEqual(await p.write(shell, 'n=$((n+1)); echo "n=$n;"\n', id), { duplicate: true })
  p.close()
  // The same phone, reconnected, cannot repeat it either.
  const again = await w.phone(phone)
  assert.deepEqual(await again.write(shell, 'n=$((n+1)); echo "n=$n;"\n', id), { duplicate: true })
  await again.attach(shell, 0)
  await again.write(
    shell,
    'echo "total=$n;"; head -c 1500000 /dev/zero | tr "\\0" x; echo; echo "done;"\n'
  )
  await again.sees(/total=1;/)
  await again.sees(/done;/, 20_000)
  again.close()
  const late = await w.phone(phone)
  const { gap, cursor } = await late.attach(shell, 0)
  assert.equal(gap, true)
  assert.ok(cursor > 400_000)
})

test('installation refuses what it cannot run and leaves neighbours alone', async (t) => {
  const program = bundle()
  const home = scratch()
  t.after(() => sweep(home))
  const net = await network([])
  const [one, two] = [targetOf(1), targetOf(2)]
  const input = { network: net.id, owner: net.owner.me.key }
  const guest = localGuest(home)
  const bin = join(home, 'bin')
  await guest.run(
    `mkdir -p "${bin}"; printf '#!/bin/sh\\nexit 1\\n' > "${bin}/node"; chmod +x "${bin}/node"`
  )
  const old = localGuest(home, { PATH: `${bin}:${process.env.PATH}` })
  await assert.rejects(install(old, { ...input, target: one }), /Install Node\.js 22\.15/)
  const damaged: Guest = {
    run: (s, i) => guest.run(s, i && i.length > 100_000 ? i.subarray(1) : i)
  }
  await assert.rejects(install(damaged, { ...input, target: one }), /damaged while copying/)
  assert.equal((await status(guest, one)).installed, false)

  const first = await install(guest, { ...input, target: one })
  await install(guest, { ...input, target: two })
  assert.deepEqual(await install(guest, { ...input, target: one }), first)
  assert.notEqual((await install(guest, { ...input, target: targetOf(1, 2) })).node, first.node)
  assert.equal(
    readFileSync(join(home, '.nodia-runtime', one.workspace, 'runtime.cjs'), 'utf8'),
    program
  )
  await remove(guest, targetOf(1, 2))
  assert.equal((await status(guest, one)).installed, false)
  assert.equal((await status(guest, two)).installed, true)
})

test('a phone pairs through a workspace and opens a terminal there, with no relay anywhere', async (t) => {
  const w = await alone(t)
  const { net } = w
  const [node] = w.nodes
  await deliver(node.guest, node.target, await w.snapshot(1, {}))
  const until = Date.now() + 60_000
  // What the owner's computer brings: a key and a route made up for this one invitation, and the
  // owner's word that this workspace may hold its mailbox.
  async function invitation(by = net.owner, change: Partial<Bodies['mailbox-pass']> = {}) {
    const [me, signer] = await Promise.all([actor(), actor()])
    const route = await routeId(signer.me.key)
    const secret = toBase64(random(32))
    const mailbox = await mailboxForSecret(secret)
    const issued = { route, peer: me.me.key, issuedAt: Date.now(), expiresAt: until }
    return {
      identity: me.me,
      secret,
      mailbox,
      ticket: await sign('route-ticket', { ...issued, role: 'owner' }, signer.me),
      pass: await sign('mailbox-pass', { ...issued, mailbox, ...change }, by.me)
    }
  }
  type Invited = Awaited<ReturnType<typeof invitation>>
  const lodge = ({ secret: _secret, ...hello }: Invited, incoming?: (pipe: Pipe) => void) =>
    connectRelay({ url: node.url, ...hello, incoming })
  // The owner's half of pairing, with the person who compares the two numbers left out.
  const approve = (pipe: Pipe) =>
    void accept<'pairing'>(pipe, net.owner.me, (device) => {
      let seal = ''
      return {
        welcome: { software: 'test' },
        callers: () => ['candidate'],
        handlers: {
          'pair.begin': (begun) => {
            seal = begun.seal
            return { nonce: toBase64(random(32)), network: net.id }
          },
          'pair.reveal': async () => {
            const admitted = await w.snapshot(2, {
              devices: [{ me: { key: device }, seal } as Actor]
            })
            await deliver(node.guest, node.target, admitted)
            return { owner: net.owner.me.key, snapshot: forReader(admitted, device) }
          }
        }
      }
    }).catch(() => {})

  const good = await invitation()
  const host = await lodge(good, approve)
  t.after(() => host.close())
  const newcomer = await actor()
  const link = invitationLink(defaultApp, {
    v: 1,
    meet: node.url,
    mailbox: good.mailbox,
    owner: net.owner.me.key,
    secret: good.secret,
    expiresAt: until
  })
  const { view } = await pairPhone(newcomer, { link }, () => {})
  assert.equal(view.revision, 2)
  // The address it was paired through is all the new phone needs to open the workspace.
  const [row] = view.rows
  const [way] = directly(view.routes, row.direct![0])
  const p = new Phone(newcomer)
  t.after(() => p.close())
  await reached(() => p.connect({ url: way.relay, ticket: way.ticket }, row.node!, node.target))
  const shell = await p.channel.call('terminal.create', { kind: 'shell', ...size })
  await p.attach(shell)
  await p.write(shell, 'echo "paired $((6*7))"\n')
  await p.sees(/paired 42/)

  const stranger = await actor()
  const other = await invitation()
  const refused: [Invited, string][] = [
    [await invitation(stranger), 'unauthorized'],
    [await invitation(net.owner, { mailbox: other.mailbox }), 'unauthorized'],
    [await invitation(net.owner, { peer: stranger.me.key }), 'unauthorized'],
    [await invitation(net.owner, { route: net.route }), 'unauthorized'],
    [await invitation(net.owner, { expiresAt: Date.now() - 1 }), 'expired']
  ]
  for (const [bad, expected] of refused) await assert.rejects(lodge(bad), code(expected))
  // A route of somebody's own making gets nowhere without the owner's word.
  const { pass: _pass, secret: _secret, ...bare } = other
  await assert.rejects(connectRelay({ url: node.url, ...bare }), code('unauthorized'))

  // A member of the network finds the workspace here, and never the computer that is pairing.
  const member = await connectRelay({ url: node.url, identity: newcomer.me, ticket: way.ticket })
  t.after(() => member.close())
  assert.deepEqual(await member.peers(), [{ peer: node.me.key, role: 'node' }])
  await assert.rejects(member.open(good.identity.key), code('unavailable'))
  // A candidate reaches the mailbox it was invited to, and its host reaches nothing at all.
  const candidate = await connectRelay({
    url: node.url,
    identity: stranger.me,
    mailbox: good.mailbox
  })
  t.after(() => candidate.close())
  await assert.rejects(candidate.open(node.me.key), code('unavailable'))
  await assert.rejects(host.open(node.me.key), code('unavailable'))
  await assert.rejects(host.peers(), code('unavailable'))
})

test('strangers crowding a workspace keep no paired phone out and disturb no terminal', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const [first, second] = await Promise.all([actor(), actor()])
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [first, second] }))
  const open = await w.phone(first)
  const shell = await open.channel.call('terminal.create', { kind: 'shell', ...size })
  await open.attach(shell, 0)
  await open.write(
    shell,
    'stty -echo; i=0; while :; do i=$((i+1)); echo "line $i."; sleep 0.02; done\n'
  )
  await open.sees(/line 5\./)

  // They all arrive from this machine, as everybody does behind one proxy, and never say who they are.
  const crowd = new Set<ReturnType<typeof socketTo>>()
  const stranger = () => {
    const ws = socketTo(node.url)
    crowd.add(ws)
    ws.on('error', () => {})
    ws.on('close', () => crowd.delete(ws))
  }
  for (let i = 0; i < 300; i++) stranger()
  const more = setInterval(stranger, 5)
  t.after(() => {
    clearInterval(more)
    for (const ws of crowd) ws.terminate()
  })
  await new Promise((resolve) => setTimeout(resolve, 500))

  const started = Date.now()
  const late = await w.phone(second, node, 3000)
  assert.ok(Date.now() - started < 2000 * patient, `connecting took ${Date.now() - started} ms`)
  assert.equal((await late.channel.call('terminal.list', {})).length, 1)
  const lines = () => [...open.output.matchAll(/line (\d+)\./g)].map((m) => Number(m[1]))
  const reached = lines().length
  await eventually(() => lines().length > reached + 25)
  assert.deepEqual(open.gaps, [])
  assert.deepEqual(
    lines(),
    Array.from({ length: lines().length }, (_, i) => i + 1)
  )
})

test('runtimes with only addresses of their own pass a directory on at once, past a sibling that never answers', async (t) => {
  const w = await alone(t, 3)
  // Takes the connection and says nothing, like a machine that was paused a moment ago.
  const held = new Set<Tcp>()
  let dialled = 0
  const silent = createServer((socket) => {
    dialled++
    held.add(socket)
    socket.on('error', () => {})
    // Reading is how it notices that the other side has let go.
    socket.resume().on('close', () => held.delete(socket))
  }).listen(0, '127.0.0.1')
  await once(silent, 'listening')
  t.after(() => {
    for (const socket of held) socket.destroy()
    silent.close()
  })
  const { port } = silent.address() as AddressInfo
  const absent = [{ key: (await actor()).me.key, direct: [`http://127.0.0.1:${port}/`] }]
  const one = await w.snapshot(1, { absent })
  for (const n of w.nodes) await deliver(n.guest, n.target, one)
  // Whom a runtime asks is left to chance, so one publication proves little. Several do.
  for (let revision = 2; revision <= 9; revision++) {
    const at = w.nodes[revision % 3]
    await deliver(at.guest, at.target, await w.snapshot(revision, { absent }))
    const started = Date.now()
    await eventually(async () => {
      const all = await Promise.all(w.nodes.map((n) => status(n.guest, n.target)))
      return all.every((s) => s.version?.revision === revision)
    })
    assert.ok(
      Date.now() - started < 3000 * patient,
      `revision ${revision} took ${Date.now() - started} ms`
    )
  }
  // A newer revision does not wait behind the sibling that is not answering. Whoever was still
  // being waited for when it arrived is let go of at once.
  const [a, b, c] = w.nodes
  await deliver(a.guest, a.target, await w.snapshot(10, { absent }))
  await eventually(() => held.size > 0)
  const waitedFor = [...held]
  await deliver(a.guest, a.target, await w.snapshot(11, { absent }))
  const arrived = Date.now()
  await eventually(() => !waitedFor.some((socket) => held.has(socket)))
  assert.ok(Date.now() - arrived < 1500 * patient, `still waiting after ${Date.now() - arrived} ms`)
  // One that was stopped asks when it is started. Nobody has to deliver to it.
  await w.run(c, 'stop')
  await deliver(a.guest, a.target, await w.snapshot(12, { absent }))
  await eventually(async () => (await status(b.guest, b.target)).version?.revision === 12)
  await w.run(c, 'start')
  await eventually(async () => (await status(c.guest, c.target)).version?.revision === 12)
  // Nobody stayed connected for this, or is still waiting for the sibling that never answered.
  // Each address is left with the runtime it belongs to.
  assert.ok(dialled > 0)
  await eventually(() => held.size === 0)
  for (const n of w.nodes)
    await eventually(async () => {
      const health = (await (await fetch(n.url + 'healthz')).json()) as { connections: number }
      return health.connections === 1
    })
})

test('a sibling that answers without end is read no further than a relay would send', async (t) => {
  const w = await alone(t, 1)
  // Whoever answers at a sibling's address may have been broken into. This one lets a runtime in
  // over either transport and then never stops: one message over a WebSocket, one reply over HTTP.
  // Enough to tell a reader that stops from one that does not, and no danger to this machine.
  const most = 64 * 1024 * 1024
  const chunk = Buffer.alloc(256 * 1024, 0x20)
  let took = 0
  let asked = 0
  const held = new Set<Tcp>()
  const endless = (write: (done: (error?: Error | null) => void) => void) => {
    let sent = 0
    const more = (error?: Error | null) => {
      if (error || sent >= most) return
      took = Math.max(took, (sent += chunk.length))
      write(more)
    }
    more()
  }
  const hostile = createHttp((request, response) => {
    request.resume()
    asked++
    response.on('error', () => {})
    response.writeHead(200, { 'content-type': 'application/json' })
    if (request.url !== '/v1/poll') return void response.end('{"session":"s"}')
    endless((done) => void response.write(chunk, done))
  })
  hostile.on('connection', (socket) => {
    held.add(socket)
    socket.on('close', () => held.delete(socket))
  })
  const { WebSocketServer } = await import('ws')
  new WebSocketServer({ server: hostile }).on('connection', (ws) => {
    asked++
    ws.on('error', () => {})
    endless((done) => ws.send(chunk, { fin: false, binary: true }, done))
  })
  await new Promise<void>((resolve) => hostile.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const socket of held) socket.destroy()
    hostile.close()
  })
  const { port } = hostile.address() as AddressInfo
  const absent = [{ key: (await actor()).me.key, direct: [`http://127.0.0.1:${port}/`] }]
  const [node] = w.nodes
  await deliver(node.guest, node.target, await w.snapshot(1, { absent }))
  await eventually(() => asked > 0)
  // It has let go of the sibling, and is none the worse for having asked.
  await eventually(() => held.size === 0, 30_000)
  // What the system itself takes in counts too, and is several megabytes on some machines.
  assert.ok(took < 40 * 1024 * 1024, `the runtime took ${took} bytes from one connection`)
  assert.equal((await status(node.guest, node.target)).version?.revision, 1)
})

test('after a revocation a phone that was away gets in on the older route, and the revoked one on none', async (t) => {
  const w = await alone(t, 2)
  const { net } = w
  const [told, other] = w.nodes
  const [revoked, away] = await Promise.all([actor(), actor()])
  const one = await w.snapshot(1, { devices: [revoked, away] })
  for (const n of w.nodes) await deliver(n.guest, n.target, one)
  // What each phone holds from before, and all that the one that was away will ever have heard.
  const old = {
    revoked: await net.ticket(revoked.me.key, 'device'),
    away: await net.ticket(away.me.key, 'device')
  }
  const live = await w.phone(revoked, other)

  // The owner revokes one phone and moves to a new route. The older route stays for a while, for
  // whoever has not heard, and both now say who is no longer welcome.
  const fresh = await actor()
  const route = await routeId(fresh.me.key)
  const gone = [revoked.me.key]
  const routes = async (peer: string, role: 'device' | 'node') => {
    const issued = { route, peer, role, issuedAt: Date.now(), expiresAt: Date.now() + day }
    const newer = { ticket: await sign('route-ticket', issued, fresh.me) }
    const older = { ticket: await net.ticket(peer, role) }
    if (role === 'device') return [newer, older]
    return [
      {
        ...newer,
        denials: await sign('route-denials', { route, revision: 1, peers: gone }, fresh.me)
      },
      { ...older, denials: await net.denials(1, gone) }
    ]
  }
  const two = await w.snapshot(2, { devices: [away], revoked: gone, routes })
  // Only one runtime is told. Its sibling does not know the new route yet, and hears all the same.
  await deliver(told.guest, told.target, two)
  await eventually(async () => (await status(other.guest, other.target)).version?.revision === 2)
  // Whichever notices first ends it: the runtime, or its own server at the door.
  assert.match(await live.channel.closed, /relay|peer|closed|revoked/)

  const p = new Phone(away)
  t.after(() => p.close())
  await reached(() => p.connect({ url: other.url, ticket: old.away }, other.me.key, other.target))
  const { snapshot } = await p.channel.call('directory.fetch', { have: { epoch: 1, revision: 1 } })
  assert.equal(snapshot!.manifest.body, two.manifest.body)
  const turnedAway = (url: string) =>
    connectRelay({ url, identity: revoked.me, ticket: old.revoked }).then(
      (link) => void link.close(),
      (error) => error instanceof AccessFault && error.code === 'revoked'
    )
  for (const n of w.nodes) await eventually(() => turnedAway(n.url))

  // Once the owner stops listing the older route, a ticket for it leads nowhere any more.
  const waiting = await connectRelay({ url: other.url, identity: away.me, ticket: old.away })
  const left = new Promise<string>((resolve) => (waiting.onclose = resolve))
  const three = await w.snapshot(3, {
    devices: [away],
    revoked: gone,
    routes: async (peer, role) => (await routes(peer, role)).slice(0, 1)
  })
  await deliver(other.guest, other.target, three)
  assert.equal(await left, 'expired')
  await assert.rejects(
    connectRelay({ url: other.url, identity: away.me, ticket: old.away }),
    code('unauthorized')
  )
  const verified = await verifySnapshot(snapshot, net.owner.me.key, away.me.key)
  const view = await openEnvelope('device', verified, away.me.key, away.keys.seal)
  const again = new Phone(away)
  t.after(() => again.close())
  await reached(() =>
    again.connect({ url: other.url, ticket: view.routes[0].ticket }, other.me.key, other.target)
  )
})

// The process that owns one terminal: the parent of the program it started.
function hostOf(terminal: string) {
  const inside = execFileSync('/bin/sh', [
    '-c',
    `grep -lz "^NODIA_TERMINAL=.*/t/${terminal.slice(3)}.sock$" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; true`
  ])
    .toString()
    .split('\n')
    .filter(Boolean)
    .map(Number)
  const parents = inside.map((pid) =>
    Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1])
  )
  return parents.find((pid) => !inside.includes(pid))!
}

test('activity is answered by the terminals themselves, whatever state the rest is in', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const { workspace } = node.target
  const activity = async (): Promise<GuestActivity> => JSON.parse(await w.run(node, 'activity'))
  const elsewhere = scratch()
  t.after(() => sweep(elsewhere))
  assert.equal(
    await localGuest(elsewhere).run(
      `node "${process.env.NODIA_TEST_RUNTIME}" activity ${workspace}`
    ),
    '{"active":false}\n'
  )
  assert.deepEqual(await activity(), { active: false })

  const who = await actor()
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [who] }))
  const p = await w.phone(who)
  const shell = await p.channel.call('terminal.create', { kind: 'shell', ...size })
  await p.attach(shell)
  const onPhone = Date.now()
  await p.write(shell, 'echo typed\n')
  // Somebody typing is not a program at work.
  const typed = await activity()
  assert.equal(typed.active, false)
  assert.ok(typed.inputAt! >= onPhone && typed.inputAt! <= Date.now())
  // A terminal that has stopped answering is not taken for work. With no other terminal there,
  // nothing is at work, and the answer still comes in time.
  const silent = hostOf(shell.terminal)
  process.kill(silent, 'SIGSTOP')
  const asked = Date.now()
  assert.deepEqual(await activity(), { active: false })
  assert.ok(Date.now() - asked < 3000 * patient, `answering took ${Date.now() - asked} ms`)
  process.kill(silent, 'SIGCONT')

  // A task started from the person's own keyboard, which then types into it.
  const dir = join(node.home, '.nodia-runtime', workspace)
  const desk = spawn(
    process.execPath,
    [join(dir, 'runtime.cjs'), 'agent', workspace, '--', 'sleep', '300'],
    { env: envs.get(node.home), stdio: ['pipe', 'ignore', 'ignore'] }
  )
  t.after(() => desk.kill('SIGKILL'))
  await eventually(async () => (await activity()).active)
  const atDesk = Date.now()
  desk.stdin.write('x')
  await eventually(async () => ((await activity()).inputAt ?? 0) >= atDesk)

  await w.run(node, 'stop')
  assert.equal((await status(node.guest, node.target)).running, false)
  const down = await activity()
  assert.equal(down.active, true)
  assert.ok(down.inputAt! >= atDesk)
  // Asking started nothing.
  assert.equal((await status(node.guest, node.target)).running, false)

  // Nor does it hide the terminals that do answer.
  process.kill(silent, 'SIGSTOP')
  const started = Date.now()
  assert.deepEqual(await activity(), down)
  assert.ok(Date.now() - started < 3000 * patient, `answering took ${Date.now() - started} ms`)
})

test('work is reported to the authority over a relay that was switched on after the address', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const { workspace } = node.target
  await deliver(node.guest, node.target, await w.snapshot(1, {}))
  // The runtime is at its own address first, and nowhere else.
  await eventually(async () => JSON.parse(await w.run(node, 'status')).connected === 1)
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const at = `http://127.0.0.1:${relay.port}/`
  const authority = await actor()
  const heard: string[] = []
  const listening = await connectRelay({
    url: at,
    identity: authority.me,
    ticket: await w.net.ticket(authority.me.key, 'authority'),
    incoming: (pipe) =>
      void accept<'authority'>(pipe, authority.me, () => ({
        welcome: { software: 'test' },
        callers: () => ['node'],
        handlers: {
          activity: ({ kind }) => {
            heard.push(kind)
            return { epoch: 1, protected: 'active' }
          }
        }
      })).catch(() => {})
  })
  t.after(() => listening.close())
  await deliver(
    node.guest,
    node.target,
    await w.snapshot(2, {
      authority: authority.me.key,
      routes: async (peer, role) => [{ relay: at, ticket: await w.net.ticket(peer, role) }]
    })
  )
  const desk = spawn(
    process.execPath,
    [
      join(node.home, '.nodia-runtime', workspace, 'runtime.cjs'),
      'agent',
      workspace,
      '--',
      'sleep',
      '300'
    ],
    { env: envs.get(node.home), stdio: ['pipe', 'ignore', 'ignore'] }
  )
  t.after(() => desk.kill('SIGKILL'))
  await eventually(() => heard.includes('working'))
})

test('a runtime whose process is wedged is replaced when it is started, and its terminals stay', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const who = await actor()
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [who] }))
  const before = await w.phone(who)
  const shell = await before.channel.call('terminal.create', { kind: 'shell', ...size })
  // It holds its lock and answers nothing, as a version before this one could while stopping.
  const pid = daemonPid(node.home, node.target)
  process.kill(pid, 'SIGSTOP')
  rmSync(join(node.home, '.nodia-runtime', node.target.workspace, 'control.sock'))
  await w.run(node, 'start')
  assert.notEqual(daemonPid(node.home, node.target), pid)
  const after = await w.phone(who)
  const [listed] = await after.channel.call('terminal.list', {})
  assert.equal(listed.life, shell.life)
  assert.equal(listed.state, 'running')
})

test('reinstalling with another address, another name or none takes effect and ends no terminal', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const who = await actor()
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [who] }))
  const before = await w.phone(who)
  const shell = await before.channel.call('terminal.create', { kind: 'shell', ...size })
  await before.attach(shell)
  await before.write(shell, 'echo pid=$$\n')
  const [, pid] = await before.sees(/pid=(\d+)/)

  const ticket = await w.net.ticket(who.me.key, 'device')
  const input = { network: w.net.id, owner: w.net.owner.me.key, target: node.target }
  // The first time, a newer program arrives together with the new address.
  ;(globalThis as { NODIA_RUNTIME?: string }).NODIA_RUNTIME = bundle() + '\n// newer'
  const port = await freePort()
  const moved = `http://127.0.0.1:${port}/`
  const answer = (url: string, name: string) =>
    knock(url, who.me, ticket, name).catch(() => undefined)
  const there = {
    listen: { host: '127.0.0.1', port },
    url: 'https://two.example/',
    origins: ['https://app.example/']
  }
  const again = await install(node.guest, {
    ...input,
    direct: { ...there, also: ['https://home.example/'] }
  })
  assert.equal(again.node, node.me.key)
  // Nothing was delivered again. The runtime answers where it was told to, by the names it has now:
  // its own, and a second one that leads to the same port.
  assert.equal(await eventually(() => answer(moved, 'two.example')), 'welcome')
  assert.equal(await answer(moved, 'home.example'), 'welcome')
  assert.equal(await answer(moved, 'elsewhere.example'), 'unauthorized')
  assert.equal(await answer(moved, `127.0.0.1:${port}`), 'welcome')
  assert.equal(await answer(moved, new URL(node.url).host), 'unauthorized')
  assert.equal(await answer(node.url, new URL(node.url).host), undefined)
  const after = new Phone(who)
  t.after(() => after.close())
  await reached(() => after.connect({ url: moved, ticket }, node.me.key, node.target))
  const [listed] = await after.channel.call('terminal.list', {})
  assert.equal(listed.life, shell.life)
  await after.attach(listed)
  await after.write(listed, 'echo again=$$\n')
  assert.equal((await after.sees(/again=(\d+)/))[1], pid)

  // The second name can be taken away again while the first stays.
  await install(node.guest, { ...input, direct: there })
  assert.equal(await eventually(() => answer(moved, 'two.example')), 'welcome')
  assert.equal(await answer(moved, 'home.example'), 'unauthorized')

  await install(node.guest, input)
  await eventually(async () => (await answer(moved, `127.0.0.1:${port}`)) === undefined)
  assert.equal((await status(node.guest, node.target)).running, true)
  process.kill(Number(pid), 0)
})

test('a program at the computer is shown to its last line, however slowly that is read', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const { workspace } = node.target
  const program = join(node.home, '.nodia-runtime', workspace, 'runtime.cjs')
  const script =
    'i=0; while [ $i -lt 9 ]; do i=$((i+1)); printf %100000s | tr " " $i; done; echo END'
  const agent = spawn(process.execPath, [program, 'agent', workspace, '--', 'sh', '-c', script], {
    env: envs.get(node.home),
    stdio: ['pipe', 'pipe', 'ignore']
  })
  t.after(() => agent.kill('SIGKILL'))
  const closed = once(agent, 'close')
  let said = ''
  // Nobody reads for a while, and then a little at a time.
  await new Promise((resolve) => setTimeout(resolve, 600))
  agent.stdout.on('data', (chunk) => {
    said += chunk
    agent.stdout.pause()
    setTimeout(() => agent.stdout.resume(), 5)
  })
  const [code] = await closed
  assert.equal(code, 0)
  assert.equal(said.length, 900_000 + 'END\r\n'.length)
  assert.ok(said.endsWith('9END\r\n'))

  // More than is kept while nobody reads cannot be shown whole, and that is said.
  const flood = spawn(
    process.execPath,
    [program, 'agent', workspace, '--', 'sh', '-c', 'printf %3000000s; echo END'],
    { env: envs.get(node.home), stdio: ['pipe', 'pipe', 'pipe'] }
  )
  t.after(() => flood.kill('SIGKILL'))
  const over = once(flood, 'close')
  let warned = ''
  let shown = ''
  flood.stderr.on('data', (chunk) => (warned += chunk))
  await new Promise((resolve) => setTimeout(resolve, 600))
  flood.stdout.on('data', (chunk) => (shown += chunk))
  await over
  assert.ok(shown.length < 3_000_000 && shown.endsWith('END\r\n'))
  assert.match(warned, /missing here/)
})

test('Claude starts with its settings from a login shell that is not like the others', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const bin = join(node.home, 'bin')
  mkdirSync(bin)
  const put = (name: string, text: string) => {
    writeFileSync(join(bin, name), text, { mode: 0o755 })
    return join(bin, name)
  }
  put(
    'claude',
    `#!${process.execPath}
    const settings = JSON.parse(process.argv[process.argv.indexOf('--settings') + 1])
    console.log('told of', Object.keys(settings.hooks).length > 3 ? 'its turns' : 'nothing')`
  )
  // As fish: it takes a command, and knows neither $0 nor $1 in it.
  const SHELL = put(
    'fish',
    `#!/bin/sh
    [ "$1" = -lc ] || exit 2
    case "$2" in *'$0'*|*'$1'*|*'$@'*) echo 'fish: not supported' >&2; exit 127;; esac
    exec /bin/sh -c "$2"`
  )
  const program = join(node.home, '.nodia-runtime', node.target.workspace, 'runtime.cjs')
  const agent = spawn(process.execPath, [program, 'agent', node.target.workspace, 'claude'], {
    env: { ...envs.get(node.home), SHELL, PATH: `${bin}:${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  t.after(() => agent.kill('SIGKILL'))
  let said = ''
  agent.stdout.on('data', (chunk) => (said += chunk))
  const [code] = await once(agent, 'close')
  assert.deepEqual([code, said.trim()], [0, 'told of its turns'])
})

test('what a program asked a terminal once is not answered again when it is shown again', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const { workspace } = node.target
  const program = join(node.home, '.nodia-runtime', workspace, 'runtime.cjs')
  // This test is the terminal at the computer, and answers as one does.
  const answers: [string, string][] = [
    ['\x1b[6n', '\x1b[7;3R'],
    ['\x1b[c', '\x1b[?62;22c'],
    ['\x1b[5n', '\x1b[0n']
  ]
  const open = () => {
    const desk = spawn(
      'script',
      ['-qec', `${process.execPath} ${program} agent ${workspace} shell`, '/dev/null'],
      { env: envs.get(node.home), stdio: ['pipe', 'pipe', 'ignore'] }
    )
    t.after(() => desk.kill('SIGKILL'))
    let read = 0
    const at = {
      screen: '',
      asked: 0,
      type: (text: string) => void desk.stdin.write(text),
      closed: once(desk, 'close')
    }
    desk.stdout.on('data', (chunk) => {
      at.screen += chunk
      for (;;) {
        const [next] = answers
          .map(([question, answer]) => ({ question, answer, i: at.screen.indexOf(question, read) }))
          .filter(({ i }) => i >= 0)
          .sort((a, b) => a.i - b.i)
        if (!next) return
        read = next.i + next.question.length
        at.asked++
        desk.stdin.write(next.answer)
      }
    })
    return at
  }
  const first = open()
  await eventually(() => first.screen.includes('$ '))
  const ask = `stty raw -echo min 0 time 20; printf '\\033[c\\033[6n'; sleep 0.3; x=$(dd bs=64 count=1 2>/dev/null | tr -d '\\033'); stty sane; echo "live $x"`
  first.type(ask + '\n')
  // The first time it is asked the program gets its answer.
  await eventually(() => first.screen.includes('live [?62;22c[7;3R'))
  // The next one comes when nobody is there. Whoever comes back answers it, once.
  first.type('sleep 1; ' + ask.replace('live', 'missed').replace('time 20', 'time 60') + '\n')
  await new Promise((resolve) => setTimeout(resolve, 100))
  first.type('\x1c')
  await new Promise((resolve) => setTimeout(resolve, 200))
  first.type('\x1c')
  await first.closed
  await new Promise((resolve) => setTimeout(resolve, 1500))

  const again = open()
  await eventually(() => again.screen.includes('live ') && again.asked >= 3)
  await eventually(() => again.screen.includes('missed [?62;22c[7;3R'))
  again.type('echo "clean $((40+2))"\n')
  await eventually(() => again.screen.includes('clean 42'))
  const since = again.screen.slice(again.screen.lastIndexOf('missed '))
  assert.doesNotMatch(since.replace(/^missed .*/, ''), /62;22c|7;3R|0n|not found/)
  // And a new question is answered again.
  again.type(ask.replace('live', 'later') + '\n')
  await eventually(() => again.screen.includes('later [?62;22c[7;3R'))
})

test('only one of many that start at once clears an old lock, and only one gets it', async (t) => {
  const dir = scratch()
  t.after(() => sweep(dir))
  const taken: number[] = []
  for (let round = 0; round < 4; round++) {
    // Left by a process that is gone.
    writeFileSync(join(dir, 'lock'), '999999999 1')
    const at = Date.now() + 700
    const children = Array.from({ length: 8 }, () =>
      fork(process.argv[1], [], {
        env: { ...process.env, NODIA_TEST_LOCK: join(dir, 'lock'), NODIA_TEST_AT: String(at) },
        stdio: ['ignore', 'pipe', 'ignore', 'ipc']
      })
    )
    const said = await Promise.all(
      children.map(async (child) => {
        let text = ''
        child.stdout!.on('data', (chunk) => (text += chunk))
        await once(child, 'close')
        return text.trim()
      })
    )
    assert.equal(said.filter(Boolean).length, 8)
    taken.push(said.filter((word) => word === 'taken').length)
  }
  assert.deepEqual(taken, [1, 1, 1, 1])
})

test('typing at the computer takes a terminal back with its first word, and removing leaves nothing', async (t) => {
  const w = await alone(t)
  const [node] = w.nodes
  const { workspace } = node.target
  const who = await actor()
  await deliver(node.guest, node.target, await w.snapshot(1, { devices: [who] }))
  const desk = spawn(
    process.execPath,
    [join(node.home, '.nodia-runtime', workspace, 'runtime.cjs'), 'agent', workspace, '--', 'cat'],
    { env: envs.get(node.home), stdio: ['pipe', 'pipe', 'ignore'] }
  )
  t.after(() => desk.kill('SIGKILL'))
  let said = ''
  desk.stdout.on('data', (chunk) => (said += chunk))
  const p = await w.phone(who)
  const task = await eventually(async () => (await p.channel.call('terminal.list', {})).at(0))
  await p.attach(task)
  // Somebody takes over on the phone, and then a few lines are pasted at the computer.
  const { terminal, life } = task
  await eventually(async () => {
    desk.stdin.write('ready\n')
    return said.includes('ready')
  })
  assert.equal((await p.channel.call('terminal.claim', { terminal, life })).writer, 'you')
  for (const line of ['first', 'second', 'third']) {
    desk.stdin.write(line + '\n')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await eventually(() => said.includes('third'))
  // Once as it was typed and once from the program, each in its place.
  assert.deepEqual(
    said.match(/first|second|third/g)?.filter((word, i, all) => all.indexOf(word) === i),
    ['first', 'second', 'third']
  )

  // What is no message ends that connection, and not the terminal behind it.
  // Said from inside that directory, because a socket's path has to be short.
  const say = `const body = Buffer.from(process.argv[2])
    const host = require('node:net').connect(process.argv[1])
    host.write(Buffer.concat([Buffer.from([0, 0, 0, body.length, 0]), body]))
    host.on('close', () => process.exit(0))`
  const cwd = join(node.home, '.nodia-runtime', workspace, 't')
  for (const nonsense of ['null', '{', '7'])
    execFileSync(process.execPath, ['-e', say, terminal.slice(3) + '.sock', nonsense], {
      cwd,
      timeout: 5000
    })
  desk.stdin.write('fourth\n')
  await eventually(() => said.includes('fourth'))

  // One program is running, one has ended, and a daemon hangs. None of them outlives the workspace.
  await p.channel.call('terminal.create', { kind: 'shell', ...size }).then(async (shell) => {
    await p.attach(shell)
    await p.write(shell, 'exit\n')
  })
  process.kill(daemonPid(node.home, node.target), 'SIGSTOP')
  await w.run(node, 'remove')
  await eventually(() => {
    const mine = execFileSync('/bin/sh', [
      '-c',
      'ps -eo args | grep -F "$1" || true',
      '-',
      node.home
    ])
    return !/daemon|host/.test(mine.toString().replace(/grep.*/g, ''))
  })
})

test('a phone that leaves or loses its access while a terminal is being opened gets none', async () => {
  const { Session } = await import('../../src/access/runtime/session')
  const [owner, phone] = [await actor(), await actor()]
  const net = await network([])
  const target = targetOf(1)
  const saved = { owner: owner.me.key, network: net.id, target }
  const signedFor = (scopes: ('inventory' | 'attach')[]) =>
    net.snapshot(1, { devices: [{ ...phone, scopes }] })
  const verified = async (scopes: ('inventory' | 'attach')[]) =>
    verifySnapshot(await signedFor(scopes), net.owner.me.key, phone.me.key)
  const replica = {
    saved,
    current: await verified(['inventory', 'attach']),
    clock: { now: () => Date.now() },
    retired: false
  }
  const terminal = { terminal: 'tm-0123456789abcdef', life: 'lf-0123456789abcdef' }
  // The first host takes its time to answer the door.
  const begin = async (meanwhile: (session: InstanceType<typeof Session>) => unknown) => {
    const opening = Promise.withResolvers<unknown>()
    const peer = { closed: 0, asked: [] as string[], close: () => void peer.closed++ }
    const host = {
      ...peer,
      close: () => void peer.closed++,
      ask: async ({ do: what }: { do: string }) => (peer.asked.push(what), { info: {} })
    }
    const session = new Session(
      replica as never,
      { open: () => opening.promise } as never,
      phone.me.key,
      () => {},
      () => {}
    )
    const channel = { open: true, close: () => void (channel.open = false) }
    session.channel = channel as never
    const { handlers } = session.accept({
      protocol: 1,
      surface: 'runtime',
      audience: owner.me.key
    })
    const attached = Promise.resolve(handlers['terminal.attach']!({ ...terminal, stream: 1 }))
    attached.catch(() => {})
    await meanwhile(session)
    opening.resolve(host)
    await assert.rejects(attached)
    assert.deepEqual([peer.closed, peer.asked], [1, []])
  }
  // One that is already open ends with its access, and a phone that stays connected hears of it.
  const events: object[] = []
  const live = new Session(
    replica as never,
    {
      open: async () => ({
        close() {},
        ask: async () => ({ cursor: 0, gap: false, info: {} })
      })
    } as never,
    phone.me.key,
    () => {},
    () => {}
  )
  live.channel = { open: true, emit: (event: object) => void events.push(event) } as never
  const { handlers } = live.accept({ protocol: 1, surface: 'runtime', audience: owner.me.key })
  await handlers['terminal.attach']!({ ...terminal, stream: 1 })
  assert.deepEqual(events, [])
  live.detachAll()
  assert.deepEqual(events, [{ event: 'terminal.detached', ...terminal, reason: 'access' }])

  // Its connection ends.
  await begin((session) => {
    session.channel!.close('closed')
    session.detachAll()
  })
  // It may only see the list from now on, and stays connected.
  await begin(async (session) => {
    replica.current = await verified(['inventory'])
    session.recheck()
    assert.equal(session.channel!.open, true)
  })
})
