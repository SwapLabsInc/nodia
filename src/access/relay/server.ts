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
}
type Encoded = { t: string } | { b: string }
type Session = {
  connection: Connection
  heard: number
  applied: number
  sent: { cursor: number; frame: Encoded; bytes: number }[]
  cursor: number
  queued: number
  wake?: () => void
  resume?: () => void
  paused: boolean
}

const batchBytes = 512 * 1024
const pollMs = 20_000

export async function startRelay(options: ServerOptions) {
  const core = new RelayCore(options)
  const sessions = new Map<string, Session>()
  const starts = new Map<string, { tokens: number; at: number }>()

  function address(request: IncomingMessage) {
    const forwarded = options.trustProxy && request.headers['x-forwarded-for']
    return (
      (typeof forwarded === 'string' && forwarded.split(',').at(-1)?.trim()) ||
      request.socket.remoteAddress ||
      'unknown'
    )
  }
  // One bucket per address for new connections, before any signature is checked.
  function admitted(from: string) {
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
  async function body(request: IncomingMessage) {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 2 * batchBytes) throw new Error('Too large')
      chunks.push(chunk)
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
      paused: false
    }
    const live = session as Session
    const connection = core.accept({
      send: (frame: Frame) => {
        const bytes = frame.length
        live.sent.push({
          cursor: ++live.cursor,
          frame: typeof frame === 'string' ? { t: frame } : { b: toBase64(frame) },
          bytes
        })
        live.queued += bytes
        live.wake?.()
      },
      close: () => {
        live.resume?.()
        live.wake?.()
        // Leave the last frames readable for one more poll.
        setTimeout(() => sessions.delete(id), 5000).unref()
      },
      buffered: () => live.queued,
      pause: (paused) => {
        live.paused = paused
        if (!paused) live.resume?.()
      },
      address: address(request),
      browser: request.headers.origin !== undefined,
      relayHost: request.headers.host ?? ''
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
    const frames: Encoded[] = []
    let size = 0
    let last = cursor
    for (const item of session.sent) {
      if (frames.length && size + item.bytes > batchBytes) break
      frames.push(item.frame)
      size += item.bytes
      last = item.cursor
    }
    reply(response, 200, { cursor: last, frames })
  }

  async function post(path: string, request: IncomingMessage, response: ServerResponse) {
    const data = await body(request)
    if (path === 'session') {
      if (!admitted(address(request))) return reply(response, 429)
      const session = begin(request)
      return session ? reply(response, 200, { session }) : reply(response, 503)
    }
    const session = sessions.get(request.headers.authorization?.replace(/^Bearer /, '') ?? '')
    if (!session) return reply(response, 401)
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
    post(path, request, response).catch(() => reply(response, 400))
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
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\n\r\n`)
    if (options.websocket === false) return refuse('426 Upgrade Required')
    if (request.url !== '/v1/connect') return refuse('404 Not Found')
    if (!allowed(request.headers.origin)) return refuse('403 Forbidden')
    if (!admitted(address(request))) return refuse('429 Too Many Requests')
    sockets.handleUpgrade(request, socket, head, (ws) => serve(ws, request))
  })
  function serve(ws: WebSocket, request: IncomingMessage) {
    const connection = core.accept({
      send: (frame) => ws.send(frame),
      close: (reason) => {
        ws.close(4000, reason)
        // A peer that ignores the close handshake does not keep its socket.
        setTimeout(() => ws.terminate(), 2000).unref()
      },
      buffered: () => ws.bufferedAmount,
      pause: (paused) => (paused ? ws.pause() : ws.resume()),
      address: address(request),
      browser: request.headers.origin !== undefined,
      relayHost: request.headers.host ?? ''
    })
    if (!connection) return
    ws.on('message', (data, binary) =>
      connection.receive(binary ? new Uint8Array(data as Buffer) : data.toString())
    )
    ws.on('close', () => connection.end('disconnected'))
    ws.on('error', () => connection.end('disconnected'))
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
  return {
    core,
    port: (server.address() as AddressInfo).port,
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
