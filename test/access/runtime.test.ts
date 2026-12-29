import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { utf8 } from '../../src/access/protocol/bytes'
import { deliver, install, remove, status, type Guest } from '../../src/access/enroll'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { AccessFault, type Snapshot, type Target } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { bundle, daemonPid, eventually, localGuest, Phone, reached, scratch, sweep } from './guest'
import { actor, network, targetOf, type Actor } from './network'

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
    await back.write(listed, 'echo home=$$; exit 3\n')
    assert.equal((await back.sees(/home=(\d+)/))[1], pid)
    assert.equal((await eventually(() => back.infos.find((i) => i.state === 'exited'))).exitCode, 3)
    await assert.rejects(back.write(listed, 'x'), code('stale_target'))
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
  await assert.rejects(
    connectRelay({ url, identity: sibling.me, ticket: await net.ticket(sibling.me.key, 'node') }),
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
