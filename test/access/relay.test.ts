import assert from 'node:assert/strict'
import { createServer as createHttp } from 'node:http'
import { connect as dial, createServer as createTcp, type AddressInfo, type Socket } from 'node:net'
import { test } from 'node:test'
import { accept, connect } from '../../src/access/protocol/channel'
import { random, text, toBase64, utf8 } from '../../src/access/protocol/bytes'
import { routeId } from '../../src/access/protocol/keys'
import type { Pipe } from '../../src/access/protocol/pipe'
import { connectRelay, type RelayOptions } from '../../src/access/protocol/relay-client'
import { AccessFault } from '../../src/access/protocol/schema'
import { sign } from '../../src/access/protocol/signed'
import { startRelay } from '../../src/access/relay/server'
import { eventually, socketTo } from './guest'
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

test('a connection that fails while it is being made fails once, however this Node.js reports it', async (t) => {
  // Some versions report the closing of a connection that is not open yet from inside `close`.
  const { WebSocket: real } = globalThis
  t.after(() => void (globalThis.WebSocket = real))
  let closed = 0
  class Reporting {
    onerror?: () => void
    onclose?: () => void
    constructor() {
      setTimeout(() => this.onerror?.(), 5)
    }
    close() {
      closed++
      this.onerror?.()
      this.onclose?.()
    }
  }
  globalThis.WebSocket = Reporting as never
  const phone = await actor()
  await assert.rejects(
    connectRelay({ url: 'http://127.0.0.1:9/', identity: phone.me, transport: 'websocket' }),
    code('unavailable')
  )
  assert.equal(closed, 1)
})

for (const websocket of [true, false])
  test(`a key gets past a burst of output, and what was typed before leaving arrives, over ${websocket ? 'WebSocket' : 'HTTP'}`, async (t) => {
    const { join } = await setup(t, { websocket })
    const [phone, host] = await Promise.all([actor(), actor()])
    const typed: string[] = []
    await join(host, 'node', {
      incoming: (pipe: Pipe) =>
        void accept<'runtime'>(pipe, host.me, () => ({
          welcome: { software: 'test' },
          callers: () => ['attach'],
          handlers: {
            'terminal.ack': () => ({}),
            'terminal.write': async ({ data }) => {
              typed.push(data)
              await new Promise((resolve) => setTimeout(resolve, 20))
              return { duplicate: false }
            }
          }
        })).catch(() => {})
    })
    const link = await join(phone, 'device')
    const channel = await connect(await link.open(host.me.key), phone.me, {
      surface: 'runtime',
      audience: host.me.key
    })
    const terminal = { terminal: 'tm-0123456789abcdef', life: 'lf-0123456789abcdef' }
    const type = (data: string) =>
      channel.call('terminal.write', { ...terminal, write: '0123456789abcdef', data })
    // Every piece of output that was drawn is confirmed. The key that is to stop it comes last.
    const drawn = Array.from({ length: 200 }, (_, cursor) =>
      channel.call('terminal.ack', { ...terminal, cursor })
    )
    await Promise.all([...drawn, type('Aw')])
    // What does take time stays bounded.
    const many = await Promise.allSettled(Array.from({ length: 60 }, () => type('eA')))
    assert.ok(
      many.some((r) => r.status === 'rejected') && many.some((r) => r.status === 'fulfilled')
    )

    typed.length = 0
    const last = ['YQ', 'Yg', 'Yw', 'ZA', 'DQ']
    for (const key of last) type(key).catch(() => {})
    channel.close()
    link.close()
    await eventually(() => typed.length === last.length)
    assert.deepEqual(typed, last)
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
  // Over a WebSocket and nothing else. A connection that a busy machine made start again over
  // HTTP would never hear why the relay let it go.
  const socket = { transport: 'websocket' as const }
  await join(host, 'node', { ...socket, incoming: (pipe) => pipes.push(pipe) })
  const links = await Promise.all([1, 2, 3, 4].map(() => join(phone, 'device', socket)))
  // A fifth connection of the same phone takes the place of its first, whichever of the four that
  // set out together the relay saw first.
  links.push(await join(phone, 'device', socket))
  const oldest = await eventually(() => links.find((link) => link.reason !== undefined))
  assert.equal(oldest.reason, 'replaced')
  links.splice(links.indexOf(oldest), 1)
  // Side by side. One after the other these are over a hundred round trips, and on a machine that
  // is busy enough they add up to more than a test may take, though none of them is late.
  const sixteen = (link: (typeof links)[number]) =>
    Promise.all(Array.from({ length: 16 }, () => link.open(host.me.key)))
  await Promise.all(links.map(sixteen))
  await assert.rejects(links[0].open(host.me.key), code('unavailable'))
  const others = await Promise.all([actor(), actor(), actor()])
  await Promise.all(
    others.map(async (who) => {
      const link = await join(who, 'device', socket)
      await sixteen(link)
      links.push(link)
    })
  )
  // Hanging up on all of them at once is not the host's fault.
  await eventually(() => pipes.length === 112)
  for (const pipe of pipes) pipe.close('silent')
  await eventually(() => relay.core.stats.circuits === 0)
  assert.equal((await links[0].peers()).length, 1)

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

// The relay inside one workspace: one route, one host, and the owner whose passes it takes.
async function embedded(t: { after: (f: () => unknown) => void }, bodyMs?: number) {
  const net = await network([])
  const host = await actor()
  let ahead = 0
  const relay = await startRelay({
    origins: [app],
    bodyMs,
    now: () => Date.now() + ahead,
    only: { host: host.me.key, owner: net.owner.me.key, routes: () => [net.route] }
  })
  t.after(() => relay.close())
  return { net, host, relay, later: (ms: number) => void (ahead += ms) }
}

test("a workspace's own relay holds two pairing mailboxes on the owner's word, and only while it lasts", async (t) => {
  const { net, relay, later } = await embedded(t)
  const links: { close: () => void }[] = []
  t.after(() => links.forEach((l) => l.close()))
  const join = async (options: RelayOptions) => {
    const link = await connectRelay(options)
    links.push(link)
    return link
  }
  // Whoever pairs brings a key and a route of its own making, and a pass from `by`.
  async function lodging(lifeMs = 600_000, by = net.owner) {
    const [who, signer] = await Promise.all([actor(), actor()])
    const mailbox = 'mb-' + toBase64(random(16))
    const issued = {
      route: await routeId(signer.me.key),
      peer: who.me.key,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 600_000
    }
    return {
      url: url(relay),
      identity: who.me,
      mailbox,
      ticket: await sign('route-ticket', { ...issued, role: 'owner' }, signer.me),
      pass: await sign(
        'mailbox-pass',
        { ...issued, mailbox, expiresAt: Date.now() + lifeMs },
        by.me
      )
    }
  }
  const closing = (link: { onclose?: (reason: string) => void }) =>
    new Promise<string>((resolve) => (link.onclose = resolve))
  const short = await lodging(30_000)
  const brief = closing(await join(short))
  const steady = await lodging()
  const first = await join(steady)
  await assert.rejects(connectRelay(await lodging()), code('unavailable'))
  // Not even the owner's own ticket gets a mailbox in without a pass.
  const own = { url: url(relay), identity: net.owner.me }
  const ticket = await net.ticket(net.owner.me.key, 'owner')
  await join({ ...own, ticket })
  await assert.rejects(
    connectRelay({ ...own, ticket, mailbox: 'mb-' + toBase64(random(16)) }),
    code('unavailable')
  )

  const candidate = await actor()
  const waiting = { url: url(relay), identity: candidate.me, mailbox: steady.mailbox }
  const phone = await join(waiting)
  for (let i = 0; i < 5; i++) await phone.open()
  // The same computer coming back takes the place of the socket it left behind, and what the
  // candidate has used up of that mailbox stays used up.
  const left = closing(first)
  await join(steady)
  assert.equal(await left, 'replaced')
  await assert.rejects(connectRelay(await lodging()), code('unavailable'))
  let opened = 5
  while (
    await phone.open().then(
      () => true,
      () => false
    )
  )
    opened++
  assert.equal(opened, 12)
  // Only so many may wait at one mailbox, over either transport, and none of them loses its place
  // to one that comes later.
  for (let i = 0; i < 7; i++) await join({ ...waiting, transport: i % 2 ? 'http' : 'websocket' })
  await assert.rejects(connectRelay(waiting), code('unavailable'))
  await assert.rejects(phone.open(candidate.me.key), code('unavailable'))

  // A mailbox goes when its pass ends, although the ticket would have lasted. Whoever waited there
  // goes with it, and there is room for another.
  const waited = closing(await join({ ...waiting, mailbox: short.mailbox }))
  later(31_000)
  assert.equal(await brief, 'expired')
  assert.equal(await waited, 'expired')
  await assert.rejects(connectRelay({ ...waiting, mailbox: short.mailbox }), code('unavailable'))
  await join(await lodging())

  // A relay that serves any route has no use for a pass and does not read it.
  const anywhere = await startRelay({ origins: [app] })
  t.after(() => anywhere.close())
  const stranger = await actor()
  for (let i = 0; i < 3; i++)
    await join({ ...(await lodging(600_000, stranger)), url: url(anywhere) })
})

test("a crowd at a workspace's own relay makes room among itself, and singles nobody else out", async (t) => {
  const sockets: ReturnType<typeof socketTo>[] = []
  t.after(() => sockets.forEach((ws) => ws.terminate()))
  type Relay = Awaited<ReturnType<typeof embedded>>['relay']
  // Resolves once the relay has taken the connection in, so that arrivals keep their order.
  const visit = (relay: Relay, from?: string) =>
    new Promise<ReturnType<typeof socketTo>>((resolve) => {
      const ws = socketTo(url(relay), from ? { 'x-forwarded-for': from } : {})
      sockets.push(ws)
      ws.on('error', () => {})
      ws.on('message', () => resolve(ws))
    })
  // Those that had to make room are the ones that had waited longest, and nobody else has gone.
  const oldestLeft = (relay: Relay, list: ReturnType<typeof socketTo>[]) =>
    eventually(() => {
      const gone = relay.core.stats.closed.busy ?? 0
      const open = list.map((ws) => ws.readyState === ws.OPEN)
      return gone > 0 && open.join() === list.map((_, i) => i >= gone).join()
    })

  // With room to spare, a visitor that proves nothing is still not kept for long.
  const { relay: quiet } = await embedded(t)
  const arrived = Date.now()
  const patient = await visit(quiet)
  const letGo = new Promise<{ reason: string; after: number }>((resolve) =>
    patient.on('close', (_code, reason) =>
      resolve({ reason: String(reason), after: Date.now() - arrived })
    )
  )

  // Told nothing about its visitors, the relay lets the one that has waited longest go.
  const { relay: bare } = await embedded(t)
  const unknown: ReturnType<typeof socketTo>[] = []
  for (let i = 0; i < 80; i++) unknown.push(await visit(bare))
  await oldestLeft(bare, unknown)

  // What a proxy says about them keeps the one who came first, and alone, in front of a crowd.
  const { relay } = await embedded(t)
  const lone = await visit(relay, '203.0.113.7')
  const crowd: ReturnType<typeof socketTo>[] = []
  for (let i = 0; i < 80; i++) crowd.push(await visit(relay, '198.51.100.9'))
  await oldestLeft(relay, crowd)
  assert.equal(lone.readyState, lone.OPEN)

  // Two visitors behind one address are no crowd. Nobody can aim that at the newer of them.
  const { relay: mixed } = await embedded(t)
  const all: ReturnType<typeof socketTo>[] = []
  const from = (i: number) => (i === 70 || i === 71 ? '192.0.2.1' : `198.51.100.${i}`)
  for (let i = 0; i < 82; i++) all.push(await visit(mixed, from(i)))
  await oldestLeft(mixed, all)

  const outcome = await Promise.race([
    letGo,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4500))
  ])
  assert.equal(outcome?.reason, 'silent')
  assert.ok(outcome!.after >= 2500, `let go after ${outcome!.after} ms`)
})

test('a visitor that is turned away costs the relay nothing, whatever it does next', async (t) => {
  let ahead = 0
  const relay = await startRelay({ origins: [app], now: () => Date.now() + ahead })
  let closed = false
  t.after(() => closed || relay.close())
  const knock = (allowHalfOpen: boolean) =>
    new Promise<ReturnType<typeof dial>>((resolve) => {
      const socket = dial({ port: relay.port, host: '127.0.0.1', allowHalfOpen }, () =>
        socket.write(
          'GET /nowhere HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
          () => resolve(socket)
        )
      )
      socket.on('error', () => {})
    })
  // One hangs up without reading the answer. Another reads it and never closes its own side.
  for (let i = 0; i < 20; i++) (await knock(false)).resetAndDestroy()
  const idle = await knock(true)
  t.after(() => idle.destroy())
  await new Promise((resolve) => idle.resume().once('end', resolve))
  // A third is one too many from its address, and answers that with nonsense.
  const many: ReturnType<typeof socketTo>[] = []
  t.after(() => many.forEach((ws) => ws.terminate()))
  const arrive = () =>
    new Promise<string>((resolve) => {
      const ws = socketTo(url(relay))
      many.push(ws)
      ws.on('error', () => {})
      ws.on('close', (_code, reason) => resolve(String(reason)))
      ws.on('open', () => {
        const raw = (ws as unknown as { _socket: { write: (bytes: Buffer) => void } })._socket
        if (many.length > 64) raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff]))
        else resolve('open')
      })
    })
  for (let i = 0; i < 64; i++) {
    // Arriving this fast is itself limited, so time passes for the relay.
    if (i === 50) ahead += 30_000
    assert.equal(await arrive(), 'open')
  }
  assert.equal(await arrive(), 'busy')
  assert.equal((await fetch(url(relay) + 'healthz')).status, 200)
  // Nothing they left behind keeps the relay from stopping.
  const stopped = await Promise.race([
    relay.close().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000))
  ])
  closed = true
  assert.equal(stopped, true)
})

test('a server that answers without end is given up on before it fills memory', async (t) => {
  const who = await actor()
  const net = await network([])
  // Refuses the upgrade like a network that blocks it, then never finishes one of its replies.
  async function endless(path: string) {
    let sent = 0
    const chunk = Buffer.alloc(256 * 1024, 0x20)
    const server = createHttp((request, response) => {
      request.resume()
      response.writeHead(200, { 'content-type': 'application/json' })
      if (request.url !== path) return void response.end('{"session":"s"}')
      response.on('error', () => {})
      // Enough to tell a reader that stops from one that does not, and no danger to this machine.
      const more = () => {
        while (sent < 64 * 1024 * 1024 && !response.destroyed && response.write(chunk))
          sent += chunk.length
        sent += chunk.length
      }
      response.on('drain', more)
      more()
    })
    server.on('upgrade', (_request, socket) => {
      socket.on('error', () => {})
      socket.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n', () =>
        socket.destroy()
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, sent: () => sent }
  }
  for (const path of ['/v1/session', '/v1/poll']) {
    const server = await endless(path)
    const started = Date.now()
    await assert.rejects(
      connectRelay({
        url: server.url,
        identity: who.me,
        ticket: await net.ticket(who.me.key, 'device')
      }),
      code('unavailable')
    )
    assert.ok(Date.now() - started < 3000, `${path} took ${Date.now() - started} ms`)
    assert.ok(server.sent() < 8 * 1024 * 1024, `${path} sent ${server.sent()} bytes`)
  }
})

test('a stranger with a session can pile nothing up behind it, and an admitted peer sends as before', async (t) => {
  const { net, host, relay } = await embedded(t)
  const sockets: ReturnType<typeof dial>[] = []
  t.after(() => sockets.forEach((socket) => socket.destroy()))
  // One POST written by hand, so that its body can be left unfinished.
  function post(
    at: { port: number },
    path: string,
    { session, declared, body }: { session?: string; declared?: number; body: string }
  ) {
    const socket = dial(at.port, '127.0.0.1')
    sockets.push(socket)
    socket.on('error', () => {})
    let answer = ''
    const closed = new Promise<'closed'>((resolve) => socket.on('close', () => resolve('closed')))
    const status = new Promise<number>((resolve) =>
      socket.on('data', (data) => {
        answer += data
        const found = /^HTTP\/1\.1 (\d+)/.exec(answer)
        if (found) resolve(Number(found[1]))
      })
    )
    socket.write(
      `POST /v1/${path} HTTP/1.1\r\nhost: x\r\ncontent-length: ${declared ?? body.length}\r\n` +
        (session ? `authorization: Bearer ${session}\r\n` : '') +
        `\r\n${body}`
    )
    return { status, closed }
  }
  const soon = <T>(outcome: Promise<T>) =>
    Promise.race([
      outcome,
      new Promise<'nothing'>((resolve) => setTimeout(() => resolve('nothing'), 2000))
    ])
  const begin = async (at: { port: number }) => {
    const opened = await fetch(url(at) + 'v1/session', { method: 'POST', body: '{}' })
    return ((await opened.json()) as { session: string }).session
  }
  const stalled = (at: { port: number }, session: string) =>
    post(at, 'send', { session, declared: 1000, body: ' '.repeat(10) })

  // Asking for a session takes a few bytes. More than that gets none.
  const before = relay.core.stats.connections
  const wordy = post(relay, 'session', { body: JSON.stringify({ pad: 'x'.repeat(4000) }) })
  assert.notEqual(await soon(Promise.race([wordy.status, wordy.closed])), 200)
  assert.equal(relay.core.stats.connections, before)
  // Without a session nothing is read at all: the answer comes while the body is still owed.
  const nobody = post(relay, 'send', { declared: 900_000, body: '' })
  assert.equal(await soon(nobody.status), 401)

  // With one, and nothing proven, there is room for a hello and no more.
  const session = await begin(relay)
  const large = post(relay, 'send', { session, declared: 200_000, body: ' '.repeat(100_000) })
  assert.equal(await soon(large.closed), 'closed')
  // Only a few requests may be open at once, however little each one holds.
  const held = [1, 2, 3, 4].map(() => stalled(relay, session))
  assert.equal(await soon(post(relay, 'send', { session, body: '{}' }).status), 429)
  assert.deepEqual(
    sockets.slice(-5, -1).map((socket) => socket.destroyed),
    [false, false, false, false]
  )
  // They go when the session does. One makes way first, for the request that ends it.
  sockets.at(-2)!.destroy()
  await eventually(async () => (await post(relay, 'end', { session, body: '{}' }).status) === 200)
  for (const request of held) assert.equal(await soon(request.closed), 'closed')

  // And a body that trickles in is not waited for.
  const { relay: brisk } = await embedded(t, 300)
  const slow = stalled(brisk, await begin(brisk))
  assert.equal(await soon(slow.closed), 'closed')

  // A peer that has proven who it is sends its batches whole, as it always could.
  let received = 0
  const serving = await connectRelay({
    url: url(relay),
    identity: host.me,
    ticket: await net.ticket(host.me.key, 'node'),
    incoming: (pipe) =>
      pipe.read(
        (bytes) => void (received += bytes.length),
        () => {}
      )
  })
  t.after(() => serving.close())
  const phone = await actor()
  const link = await connectRelay({
    url: url(relay),
    identity: phone.me,
    ticket: await net.ticket(phone.me.key, 'device'),
    transport: 'http'
  })
  t.after(() => link.close())
  const pipe = await link.open(host.me.key)
  for (let i = 0; i < 10; i++) pipe.send(new Uint8Array(60_000))
  await eventually(() => received === 600_000)
})

test('a peer that sends tiny frames makes no reply larger than a phone over HTTP reads', async (t) => {
  const { relay, join } = await setup(t)
  // The network between the phone and the relay. For a while it carries nothing the phone sends,
  // so that what the host sends meanwhile is waiting when the phone asks again.
  let held: (() => void)[] | undefined
  const sockets = new Set<Socket>()
  const between = createTcp((near) => {
    const far = dial(relay.port, '127.0.0.1')
    near.on('data', (data) => (held ? held.push(() => far.write(data)) : far.write(data)))
    far.on('data', (data) => near.write(data))
    for (const [one, other] of [
      [near, far],
      [far, near]
    ]) {
      sockets.add(one)
      one.on('error', () => {})
      one.on('close', () => other.destroy())
    }
  })
  await new Promise<void>((resolve) => between.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    between.close()
  })
  const through = `127.0.0.1:${(between.address() as AddressInfo).port}`
  relay.core.names.push(through)

  const [host, phone] = await Promise.all([actor(), actor()])
  const pipes: Pipe[] = []
  await join(host, 'node', { incoming: (pipe) => pipes.push(pipe) })
  const link = await join(phone, 'device', { url: `http://${through}/`, transport: 'http' })
  const pipe = await link.open(host.me.key)
  // A byte each: as a reply carries them, these take over three times the room they hold.
  const count = 100_000
  let received = 0
  const outcome = Promise.withResolvers<string>()
  pipe.read(
    (bytes) => void ((received += bytes.length) === count && outcome.resolve('all arrived')),
    () => {}
  )
  link.onclose = (reason) => outcome.resolve('link closed: ' + reason)
  const late = setTimeout(() => outcome.resolve(`${received} arrived in time`), 30_000)
  t.after(() => clearTimeout(late))
  await eventually(() => pipes.length === 1)
  held = []
  for (let i = 0; i < count; i++) pipes[0].send(new Uint8Array(1))
  await eventually(() => relay.core.stats.forwardedBytes === count)
  const waiting = held
  held = undefined
  for (const send of waiting) send()
  assert.equal(await outcome.promise, 'all arrived')
})
