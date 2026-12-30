import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { fromBase64, random, toBase64 } from '../protocol/bytes'
import { limits } from '../protocol/limits'
import type { Frame } from '../protocol/relay-wire'
import { RelayCore, type Connection, type CoreOptions } from './core'

export type ServerOptions = CoreOptions & {
  host?: string
  port?: number
  // Exact origins of the trusted app. Programs that send no Origin header are not pages.
  origins: string[]
  // Only behind a proxy that overwrites X-Forwarded-For.
  trustProxy?: boolean
  // Simulates a network that blocks upgrades.
  websocket?: boolean
  // How long one request may take to send its body.
  bodyMs?: number
}
type Encoded = { t: string } | { b: string }
type Session = {
  connection: Connection
  heard: number
  applied: number
  // Each frame as a reply will carry it, with the size of that. `bytes` is what the frame itself
  // holds, which is what the core's limits for a peer that reads slowly are counted in.
  sent: { cursor: number; json: string; size: number; bytes: number }[]
  cursor: number
  queued: number
  wake?: () => void
  resume?: () => void
  paused: boolean
  // Requests that have not been answered yet, and those of them whose body is still arriving.
  open: number
  reading: Set<IncomingMessage>
}

// The most that the frames of one reply take up as they are sent, encoding and all. A client reads
// no reply of more than twice this, and one frame is a small part of it.
const batchBytes = 512 * 1024
const pollMs = 20_000
// Before a connection has a role it has one hello to send, which with a full list of denials is
// less than half of this. A poll or an ending says next to nothing.
const helloBytes = 64 * 1024
const wordBytes = 1024
// A poll, a batch on its way, an ending, and one of them tried again.
const openPerSession = 4
// A sender gives up on its own request after this long.
const bodyMs = 15_000

export async function startRelay(options: ServerOptions) {
  const core = new RelayCore(options)
  const sessions = new Map<string, Session>()
  const starts = new Map<string, { tokens: number; at: number }>()
  // Sessions that have ended, oldest first.
  const ended: string[] = []

  // An embedded server has somebody's proxy in front of it. What that says about a visitor is only
  // ever used to share the room for strangers fairly, never to refuse anyone.
  function address(request: IncomingMessage) {
    const forwarded = (options.trustProxy || options.only) && request.headers['x-forwarded-for']
    return (
      (typeof forwarded === 'string' && forwarded.split(',').at(-1)?.trim().slice(0, 64)) ||
      request.socket.remoteAddress ||
      'unknown'
    )
  }
  // One bucket per address for new connections, before any signature is checked. Where every
  // visitor may share one address that would lock the owner out, so the core's own pool decides.
  function admitted(from: string) {
    if (options.only) return true
    const now = core.now()
    const bucket = starts.get(from) ?? { tokens: 60, at: now }
    bucket.tokens = Math.min(60, bucket.tokens + (now - bucket.at) / 1000)
    bucket.at = now
    if (starts.size > 10_000) starts.clear()
    starts.set(from, bucket)
    return --bucket.tokens >= 0
  }
  const allowed = (origin: string | undefined) =>
    origin === undefined || options.origins.includes(origin)

  function reply(response: ServerResponse, status: number, body: object = {}) {
    if (response.destroyed || response.writableEnded) return
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  }
  // An answer that also lets go of the connection, and with it of a body that was not read to its
  // end. Node would otherwise keep the socket and wait for the rest.
  function refuse(response: ServerResponse, status: number) {
    const { socket } = response
    if (response.destroyed || response.writableEnded || response.headersSent)
      return void socket?.destroy()
    response.setHeader('connection', 'close')
    response.once('finish', () => socket?.destroy())
    reply(response, status)
  }
  async function body(request: IncomingMessage, most: number) {
    const chunks: Buffer[] = []
    let size = 0
    // What trickles in is not waited for, however little memory it holds by itself.
    const late = setTimeout(() => request.destroy(), options.bodyMs ?? bodyMs)
    try {
      for await (const chunk of request) {
        size += chunk.length
        if (size > most) throw new Error('Too large')
        chunks.push(chunk)
      }
    } finally {
      clearTimeout(late)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
  }

  function begin(request: IncomingMessage) {
    const id = toBase64(random(32))
    const session: Partial<Session> = {
      heard: core.now(),
      applied: 0,
      sent: [],
      cursor: 0,
      queued: 0,
      paused: false,
      open: 0,
      reading: new Set()
    }
    const live = session as Session
    const connection = core.accept({
      send: (frame: Frame) => {
        const bytes = frame.length
        const encoded: Encoded = typeof frame === 'string' ? { t: frame } : { b: toBase64(frame) }
        const json = JSON.stringify(encoded)
        // With the comma that follows it. A tiny frame is mostly encoding.
        live.sent.push({ cursor: ++live.cursor, json, size: Buffer.byteLength(json) + 1, bytes })
        live.queued += bytes
        live.wake?.()
      },
      close: () => {
        live.resume?.()
        live.wake?.()
        // Nothing that was still being sent to this session is of any use now.
        for (const request of live.reading) request.destroy()
        // Leave the last frames readable for one more poll. Where nothing limits how fast strangers
        // come and go, only the latest of them get that.
        setTimeout(() => sessions.delete(id), 5000).unref()
        if (options.only && ended.push(id) > 256) sessions.delete(ended.shift()!)
      },
      buffered: () => live.queued,
      pause: (paused) => {
        live.paused = paused
        if (!paused) live.resume?.()
      },
      address: address(request),
      browser: request.headers.origin !== undefined
    })
    if (!connection) return
    live.connection = connection
    sessions.set(id, live)
    return id
  }

  async function poll(session: Session, cursor: number, response: ServerResponse) {
    // The cursor confirms what arrived. Anything after it is sent again.
    while (session.sent.length && session.sent[0].cursor <= cursor)
      session.queued -= session.sent.shift()!.bytes
    if (!session.sent.length && !session.connection.gone) {
      session.wake?.()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs)
        session.wake = () => {
          clearTimeout(timer)
          session.wake = undefined
          resolve()
        }
        response.once('close', () => session.wake?.())
      })
    }
    if (!session.sent.length && session.connection.gone) return reply(response, 410)
    const frames: string[] = []
    let size = 0
    let last = cursor
    for (const item of session.sent) {
      if (frames.length && size + item.size > batchBytes) break
      frames.push(item.json)
      size += item.size
      last = item.cursor
    }
    if (response.destroyed || response.writableEnded) return
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(`{"cursor":${last},"frames":[${frames.join(',')}]}`)
  }

  async function post(path: string, request: IncomingMessage, response: ServerResponse) {
    if (path === 'session') {
      await body(request, wordBytes)
      if (!admitted(address(request))) return reply(response, 429)
      const session = begin(request)
      return session ? reply(response, 200, { session }) : reply(response, 503)
    }
    // All of this before anything is read. Memory is held only for a session that is alive, for a
    // few requests at a time, and for no more than its connection has earned.
    const session = sessions.get(request.headers.authorization?.replace(/^Bearer /, '') ?? '')
    if (!session) return refuse(response, 401)
    if (session.connection.gone && path !== 'poll') return refuse(response, 410)
    if (session.open >= openPerSession) return refuse(response, 429)
    session.open++
    response.once('close', () => session.open--)
    const most = path !== 'send' ? wordBytes : session.connection.role ? 2 * batchBytes : helloBytes
    session.reading.add(request)
    const data = await body(request, most).finally(() => session.reading.delete(request))
    session.heard = core.now()
    if (path === 'poll') {
      const { cursor } = data
      if (!Number.isSafeInteger(cursor) || (cursor as number) > session.cursor)
        return reply(response, 400)
      return poll(session, cursor as number, response)
    }
    if (session.connection.gone) return reply(response, 410)
    if (path === 'end') {
      session.connection.end('closed')
      return reply(response, 200)
    }
    if (path !== 'send') return reply(response, 404)
    const { seq, frames } = data
    if (seq === session.applied) return reply(response, 200)
    if (seq !== session.applied + 1 || !Array.isArray(frames) || frames.length > 64)
      return reply(response, 409)
    session.applied = seq
    for (const frame of frames as Encoded[])
      session.connection.receive('t' in frame ? String(frame.t) : fromBase64(String(frame.b)))
    // Holding this reply is how a congested receiver slows an HTTP sender down.
    if (session.paused && !session.connection.gone)
      await new Promise<void>((resolve) => {
        session.resume = () => {
          session.resume = undefined
          resolve()
        }
      })
    reply(response, 200)
  }

  const server = createServer((request, response) => {
    const origin = request.headers.origin
    response.setHeader('cache-control', 'no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('vary', 'origin')
    if (!allowed(origin)) return reply(response, 403)
    if (origin) {
      response.setHeader('access-control-allow-origin', origin)
      response.setHeader('access-control-allow-headers', 'authorization, content-type')
      response.setHeader('access-control-max-age', '600')
    }
    if (request.method === 'OPTIONS') return void response.writeHead(204).end()
    if (request.method === 'GET' && request.url === '/healthz') {
      const { connections, circuits } = core.stats
      return reply(response, 200, { ok: true, connections, circuits })
    }
    const path = /^\/v1\/([a-z]{3,8})$/.exec(request.url ?? '')?.[1]
    if (request.method !== 'POST' || !path) return reply(response, 404)
    post(path, request, response).catch(() => refuse(response, 400))
  })
  server.headersTimeout = 10_000
  server.requestTimeout = 30_000

  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: limits.frameBytes + 64,
    perMessageDeflate: false,
    handleProtocols: (offered) => (offered.has('nodia.relay.1') ? 'nodia.relay.1' : false)
  })
  server.on('upgrade', (request, socket, head) => {
    // Node has let go of this socket by now. Without these two, a visitor who is turned away could
    // end the process by hanging up, or keep it from stopping by never closing its own side.
    socket.on('error', () => socket.destroy())
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`, () => socket.destroy())
    if (options.websocket === false) return refuse('426 Upgrade Required')
    if (request.url !== '/v1/connect') return refuse('404 Not Found')
    if (!allowed(request.headers.origin)) return refuse('403 Forbidden')
    if (!admitted(address(request))) return refuse('429 Too Many Requests')
    sockets.handleUpgrade(request, socket, head, (ws) => serve(ws, request))
  })
  function serve(ws: WebSocket, request: IncomingMessage) {
    // First, because a socket that was turned away can still fail.
    ws.on('error', () => connection?.end('disconnected'))
    const connection: Connection | undefined = core.accept({
      send: (frame) => ws.send(frame),
      close: (reason) => {
        ws.close(4000, reason)
        // A peer that ignores the close handshake does not keep its socket. At an embedded server,
        // where nothing limits how fast strangers arrive, one that proved nothing hardly at all.
        const stranger = options.only && !connection?.role
        setTimeout(() => ws.terminate(), stranger ? 250 : 2000).unref()
      },
      buffered: () => ws.bufferedAmount,
      pause: (paused) => (paused ? ws.pause() : ws.resume()),
      address: address(request),
      browser: request.headers.origin !== undefined
    })
    if (!connection) return
    ws.on('message', (data, binary) =>
      connection.receive(binary ? new Uint8Array(data as Buffer) : data.toString())
    )
    ws.on('close', () => connection.end('disconnected'))
  }

  const sweep = setInterval(() => {
    for (const session of sessions.values())
      if (core.now() - session.heard > 45_000) session.connection.end('silent')
  }, 5000)
  sweep.unref()

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  if (!options.names) core.names = [`127.0.0.1:${port}`, `localhost:${port}`]
  return {
    core,
    port,
    async close() {
      clearInterval(sweep)
      core.close()
      for (const ws of sockets.clients) ws.terminate()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
export type Relay = Awaited<ReturnType<typeof startRelay>>
