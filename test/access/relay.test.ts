import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accept, connect } from '../../src/access/protocol/channel'
import { random, text, toBase64, utf8 } from '../../src/access/protocol/bytes'
import type { Pipe } from '../../src/access/protocol/pipe'
import { connectRelay, type RelayOptions } from '../../src/access/protocol/relay-client'
import { AccessFault } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { actor, network } from './network'

const app = 'https://app.example'
const code = (expected: string) => (error: unknown) =>
  error instanceof AccessFault && error.code === expected
const url = (relay: { port: number }) => `http://127.0.0.1:${relay.port}/`

async function setup(
  t: { after: (f: () => unknown) => void },
  options: { websocket?: boolean; wedgeMs?: number } = {}
) {
  const relay = await startRelay({ origins: [app], ...options })
  t.after(() => relay.close())
  const net = await network([url(relay)])
  const links: { close: () => void }[] = []
  t.after(() => links.forEach((l) => l.close()))
  async function join(
    who: Awaited<ReturnType<typeof actor>>,
    role: 'node' | 'device' | 'owner',
    extra: Partial<RelayOptions> = {}
  ) {
    const link = await connectRelay({
      url: url(relay),
      identity: who.me,
      ticket: await net.ticket(who.me.key, role),
      ...extra
    })
    links.push(link)
    return link
  }
  return { relay, net, join }
}
// Echoes application data through a real encrypted channel.
const echo = (who: Awaited<ReturnType<typeof actor>>) => (pipe: Pipe) =>
  void accept<'runtime'>(pipe, who.me, () => ({
    welcome: { software: 'test' },
    callers: () => ['inventory'],
    handlers: { 'directory.version': () => ({ epoch: 1, revision: 1 }) }
  })).then(
    (channel) => {
      for (let i = 0; i < 40; i++) channel.data(1, i, new Uint8Array(50_000).fill(i))
    },
    () => {}
  )

for (const websocket of [true, false])
  test(`a device finds a live host and exchanges data over ${websocket ? 'WebSocket' : 'HTTP when upgrades are blocked'}`, async (t) => {
    const { relay, join } = await setup(t, { websocket })
    const [phone, host] = await Promise.all([actor(), actor()])
    await join(host, 'node', { incoming: echo(host) })
    const link = await join(phone, 'device')
    assert.equal(link.transport.kind, websocket ? 'websocket' : 'http')
    assert.deepEqual(await link.peers(), [{ peer: host.me.key, role: 'node' }])
    const channel = await connect(await link.open(host.me.key), phone.me, {
      surface: 'runtime',
      audience: host.me.key
    })
    let expected = 0
    const all = Promise.withResolvers<void>()
    channel.ondata = (_stream, cursor, bytes) => {
      assert.equal(cursor, expected)
      assert.ok(bytes.length === 50_000 && bytes.every((b) => b === cursor))
      if (++expected === 40) all.resolve()
    }
    assert.deepEqual(await channel.call('directory.version', {}), { epoch: 1, revision: 1 })
    await all.promise
    assert.equal(relay.core.stats.circuits, 1)
    channel.close()
  })

test('routes come back from host registrations alone after a relay restart', async (t) => {
  const first = await startRelay({ origins: [app] })
  const net = await network([url(first)])
  const [phone, host] = await Promise.all([actor(), actor()])
  const hosting = {
    url: url(first),
    identity: host.me,
    ticket: await net.ticket(host.me.key, 'node'),
    incoming: echo(host)
  }
  const gone = Promise.withResolvers<string>()
  const link = await connectRelay(hosting)
  link.onclose = gone.resolve
  await first.close()
  await gone.promise
  const second = await startRelay({ origins: [app], port: first.port })
  t.after(() => second.close())
  const device = await connectRelay({
    url: url(second),
    identity: phone.me,
    ticket: await net.ticket(phone.me.key, 'device')
  })
  assert.deepEqual(await device.peers(), [])
  const back = await connectRelay(hosting)
  assert.equal((await device.peers()).length, 1)
  back.close()
  device.close()
})

test('the relay refuses forged, expired, borrowed and revoked registrations', async (t) => {
  const { relay, net, join } = await setup(t)
  const [phone, host, thief] = await Promise.all([actor(), actor(), actor()])
  const base = { url: url(relay), transport: 'websocket' as const }
  const mine = await net.ticket(phone.me.key, 'device')
  // Holding a copy of a ticket is not enough.
  await assert.rejects(
    connectRelay({ ...base, identity: thief.me, ticket: mine }),
    code('unauthorized')
  )
  await assert.rejects(
    connectRelay({
      ...base,
      identity: phone.me,
      ticket: await net.ticket(phone.me.key, 'device', Date.now() - 1)
    }),
    code('expired')
  )
  const foreign = await network([])
  const forged = { ...(await foreign.ticket(phone.me.key, 'device')) }
  forged.body = forged.body.replace(foreign.route, net.route)
  await assert.rejects(
    connectRelay({ ...base, identity: phone.me, ticket: forged }),
    code('unauthorized')
  )
  // Another network cannot see or reach these hosts.
  await join(host, 'node')
  const outsider = await connectRelay({
    ...base,
    identity: thief.me,
    ticket: await foreign.ticket(thief.me.key, 'device')
  })
  assert.deepEqual(await outsider.peers(), [])
  await assert.rejects(outsider.open(host.me.key), code('unavailable'))
  outsider.close()
  // A device cannot spread a denial list. A host can, and it ends the live connection too.
  const link = await join(phone, 'device')
  const ended = Promise.withResolvers<string>()
  link.onclose = ended.resolve
  const denials = await net.denials(5, [phone.me.key])
  const spare = await actor()
  ;(await join(spare, 'device', { denials })).close()
  assert.equal((await link.peers()).length, 1)
  await join(await actor(), 'node', { denials })
  assert.equal(await ended.promise, 'revoked')
  await assert.rejects(connectRelay({ ...base, identity: phone.me, ticket: mine }), code('revoked'))
  // An older list cannot restore access.
  await join(await actor(), 'node', { denials: await net.denials(4, []) })
  await assert.rejects(connectRelay({ ...base, identity: phone.me, ticket: mine }), code('revoked'))
})

test('a pairing mailbox admits a candidate to its owner only, and a bounded number of times', async (t) => {
  const { net, join, relay } = await setup(t)
  const candidate = await actor()
  const mailbox = 'mb-' + toBase64(random(16))
  const received: string[] = []
  await join(net.owner, 'owner', {
    mailbox,
    incoming: (pipe, role) =>
      pipe.read(
        (bytes) => received.push(role + ':' + text(bytes)),
        () => {}
      )
  })
  await join(await actor(), 'node')
  const base = { url: url(relay), identity: candidate.me, transport: 'websocket' as const }
  await assert.rejects(
    connectRelay({ ...base, mailbox: 'mb-' + toBase64(random(16)) }),
    code('unavailable')
  )
  const link = await connectRelay({ ...base, mailbox })
  const pipe = await link.open()
  pipe.send(utf8('hi'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(received, ['candidate:hi'])
  await assert.rejects(link.open(net.owner.me.key), code('unavailable'))
  let opened = 1
  while (
    await link.open().then(
      () => true,
      () => false
    )
  )
    opened++
  assert.equal(opened, 12)
  link.close()
})

test('pages act as devices from the trusted origin and nowhere else', async (t) => {
  const { relay, net } = await setup(t)
  const { WebSocket: Socket } = await import('ws')
  const status = (origin?: string) =>
    new Promise<number>((resolve) => {
      const ws = new Socket(url(relay).replace('http', 'ws') + 'v1/connect', 'nodia.relay.1', {
        origin
      })
      ws.on('open', () => (ws.close(), resolve(101)))
      ws.on('unexpected-response', (_q, r) => resolve(r.statusCode ?? 0))
      ws.on('error', () => {})
    })
  assert.equal(await status(app), 101)
  assert.equal(await status('https://evil.example'), 403)
  assert.equal(await status(), 101)
  const cors = await fetch(url(relay) + 'v1/session', {
    method: 'POST',
    body: '{}',
    headers: { origin: 'https://evil.example' }
  })
  assert.equal(cors.status, 403)
  // A page that stole a host ticket still cannot become a host.
  const host = await actor()
  const ticket = await net.ticket(host.me.key, 'node')
  const reply = await new Promise<string>((resolve) => {
    const ws = new Socket(url(relay).replace('http', 'ws') + 'v1/connect', 'nodia.relay.1', {
      origin: app
    })
    ws.on('message', (data) => {
      const message = JSON.parse(String(data))
      if (message.t === 'challenge') ws.send(JSON.stringify({ t: 'hello', ticket }))
      else resolve(message.reason)
    })
  })
  assert.equal(reply, 'unauthorized')
})

test('a peer that stops reading is dropped without stalling another', async (t) => {
  const { relay, net, join } = await setup(t, { wedgeMs: 1000 })
  const [stuck, healthy, phone] = await Promise.all([actor(), actor(), actor()])
  await join(healthy, 'node', {
    incoming: (pipe) =>
      pipe.read(
        (b) => pipe.send(b),
        () => {}
      )
  })
  // A raw socket that registers and then never reads again.
  const { WebSocket: Socket } = await import('ws')
  const { sign } = await import('../../src/access/protocol/signed')
  const raw = new Socket(url(relay).replace('http', 'ws') + 'v1/connect', 'nodia.relay.1')
  t.after(() => raw.terminate())
  await new Promise<void>((resolve) => {
    raw.on('message', async (data, binary) => {
      if (binary) return
      const m = JSON.parse(String(data))
      if (m.t === 'welcome') return resolve()
      if (m.t !== 'challenge') return
      const proof = await sign(
        'relay-proof',
        { nonce: m.nonce, relay: `127.0.0.1:${relay.port}`, binding: net.route },
        stuck.me
      )
      raw.send(
        JSON.stringify({ t: 'hello', ticket: await net.ticket(stuck.me.key, 'node'), proof })
      )
    })
  })
  raw.pause()
  const flood = await join(await actor(), 'device')
  const pipe = await flood.open(stuck.me.key)
  const closed = new Promise<string>((resolve) => pipe.read(() => {}, resolve))
  for (let i = 0; i < 400; i++) pipe.send(new Uint8Array(60_000))
  const link = await join(phone, 'device')
  const good = await link.open(healthy.me.key)
  const started = Date.now()
  const echoed = new Promise<string>((resolve) =>
    good.read(
      (b) => resolve(text(b)),
      () => {}
    )
  )
  good.send(utf8('alive'))
  assert.equal(await echoed, 'alive')
  assert.ok(Date.now() - started < 1000)
  assert.equal(await closed, 'peer')
  assert.ok(relay.core.stats.closed.slow === 1)
})

test('a connection outlives its connecting deadline, and a silent one does not hang', async (t) => {
  const { relay, net } = await setup(t, { websocket: false })
  const phone = await actor()
  const deadline = new AbortController()
  const link = await connectRelay({
    url: url(relay),
    identity: phone.me,
    ticket: await net.ticket(phone.me.key, 'device'),
    transport: 'http',
    signal: deadline.signal
  })
  t.after(() => link.close())
  deadline.abort()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(await link.peers(), [])

  // Accepts the socket and then says nothing, like a network that has just gone.
  const { WebSocketServer } = await import('ws')
  const silent = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise((resolve) => silent.once('listening', resolve))
  t.after(() => {
    for (const c of silent.clients) c.terminate()
    silent.close()
  })
  const { port } = silent.address() as { port: number }
  await assert.rejects(
    connectRelay({
      url: `http://127.0.0.1:${port}/`,
      identity: phone.me,
      ticket: await net.ticket(phone.me.key, 'device'),
      transport: 'websocket',
      signal: AbortSignal.timeout(300)
    }),
    code('unavailable')
  )
})

test('one phone cannot crowd out a workspace, and a proof counts for one relay only', async (t) => {
  const { net, join, relay } = await setup(t)
  const [host, phone] = await Promise.all([actor(), actor()])
  const pipes: Pipe[] = []
  await join(host, 'node', { incoming: (pipe) => pipes.push(pipe) })
  const links = await Promise.all([1, 2, 3, 4].map(() => join(phone, 'device')))
  // A fifth connection of the same phone takes the place of its first.
  const [oldest] = links
  const gone = new Promise<string>((resolve) => (oldest.onclose = resolve))
  links.push(await join(phone, 'device'))
  assert.equal(await gone, 'replaced')
  links.shift()
  for (const link of links) for (let i = 0; i < 16; i++) await link.open(host.me.key)
  await assert.rejects(links[0].open(host.me.key), code('unavailable'))
  const others = await Promise.all([actor(), actor(), actor()])
  for (const who of others) {
    const link = await join(who, 'device')
    for (let i = 0; i < 16; i++) await link.open(host.me.key)
    links.push(link)
  }
  // Hanging up on all of them at once is not the host's fault.
  assert.equal(pipes.length, 112)
  for (const pipe of pipes) pipe.close('silent')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal((await links[0].peers()).length, 1)
  assert.equal(relay.core.stats.circuits, 0)

  const elsewhere = await startRelay({ origins: [app], names: ['relay.example'] })
  t.after(() => elsewhere.close())
  const ticket = await net.ticket(phone.me.key, 'device')
  await assert.rejects(
    connectRelay({ url: url(elsewhere), identity: phone.me, ticket }),
    code('unauthorized')
  )
})

test('a host that reconnects does not make the relay forget who was revoked', async (t) => {
  const { net, join } = await setup(t)
  const [host, phone] = await Promise.all([actor(), actor()])
  const denials = await net.denials(3, [phone.me.key])
  await join(host, 'node', { denials })
  await join(host, 'node', { denials: await net.denials(2, []) })
  await assert.rejects(join(phone, 'device'), code('revoked'))
})
