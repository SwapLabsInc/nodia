import { concat, fromBase64, text, toBase64, type Bytes } from './bytes'
import type { Identity } from './keys'
import { limits } from './limits'
import { Pipe } from './pipe'
import {
  fromRelay,
  pack,
  unpack,
  type Frame,
  type FromRelay,
  type PeerInfo,
  type ToRelay
} from './relay-wire'
import { AccessFault, relayUrl, type Bodies, type Signed } from './schema'
import { sign } from './signed'

type Transport = {
  kind: 'websocket' | 'http'
  send: (frame: Frame) => void
  close: () => void
  buffered: () => number
}
type Sink = { frame: (frame: Frame) => void; end: (reason: string) => void }

export type RelayOptions = {
  url: string
  identity: Identity
  ticket?: Signed
  denials?: Signed
  mailbox?: string
  // Only at a workspace's own address: lets the owner's computer hold a pairing mailbox there.
  pass?: Signed
  transport?: 'auto' | 'websocket' | 'http'
  signal?: AbortSignal
  // Hosts only. The relay's claim about a role is a hint. The channel proves who is calling.
  incoming?: (pipe: Pipe, role: string) => void
}

// The most a relay puts in one reply: a batch of frames of half this size, a third larger on the way.
const replyBytes = 1024 * 1024

// Reads a reply, and gives up on one that is larger than any relay sends before it can fill this
// device's memory. Whoever answers at an address is not always a relay that means well.
async function limited(response: Response): Promise<unknown> {
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > replyBytes) {
      void reader.cancel().catch(() => {})
      throw new AccessFault('invalid', 'Unsupported relay')
    }
    chunks.push(value)
  }
  return JSON.parse(text(concat(...chunks)))
}

async function websocket(url: string, sink: Sink, signal: AbortSignal): Promise<Transport> {
  const socket = new WebSocket(url.replace(/^http/, 'ws') + 'v1/connect', 'nodia.relay.1')
  socket.binaryType = 'arraybuffer'
  await new Promise<void>((resolve, reject) => {
    let stopped = false
    const stop = () => {
      // Closing one that is not open yet is a failure too, and older Node.js says so at once: from
      // in here, and again for that, until its stack is full.
      if (stopped) return
      stopped = true
      reject(new AccessFault('unavailable', 'Relay unreachable over WebSocket'))
      socket.close()
    }
    signal.addEventListener('abort', stop, { once: true })
    socket.onopen = () => {
      signal.removeEventListener('abort', stop)
      resolve()
    }
    socket.onerror = socket.onclose = stop
    socket.onmessage = ({ data }) =>
      sink.frame(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer))
  })
  socket.onerror = null
  socket.onclose = ({ reason }) => sink.end(reason || 'disconnected')
  return {
    kind: 'websocket',
    send: (frame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame as string | Bytes)
    },
    close: () => socket.close(),
    buffered: () => socket.bufferedAmount
  }
}

// Used where a network refuses upgrades: ordered POSTs up, a cursor-based long poll down.
async function longPoll(url: string, sink: Sink, signal: AbortSignal): Promise<Transport> {
  const ended = new AbortController()
  async function post(path: string, body: object, session?: string, timeoutMs = 15_000) {
    const response = await fetch(url + 'v1/' + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(session ? { authorization: 'Bearer ' + session } : {})
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([ended.signal, AbortSignal.timeout(timeoutMs)])
    })
    // A refusal is not read at all, and not left open either.
    if (!response.ok) void response.body?.cancel().catch(() => {})
    if (response.status === 410 || response.status === 401) throw new AccessFault('expired')
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return (await limited(response)) as { session?: string; cursor?: number; frames?: Encoded[] }
  }
  type Encoded = { t: string } | { b: string }
  async function repeat<T>(task: () => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await task()
      } catch (error) {
        if (ended.signal.aborted || error instanceof AccessFault || attempt === 4) throw error
        await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt))
      }
    }
  }
  function stop(reason: string) {
    if (ended.signal.aborted) return
    ended.abort()
    sink.end(reason)
  }
  const opening = post('session', {})
  const giveUp = () => ended.abort()
  signal.addEventListener('abort', giveUp, { once: true })
  const { session } = await opening.catch(() => {
    throw new AccessFault('unavailable', 'Relay unreachable over HTTPS')
  })
  // That deadline was for connecting. The session itself may last.
  signal.removeEventListener('abort', giveUp)
  if (!session) throw new AccessFault('invalid', 'Unsupported relay')

  let queue: { frame: Encoded; bytes: number }[] = []
  let queued = 0
  let closing = false
  let sequence = 0
  let sending: Promise<void> | undefined
  const flush = (): Promise<void> =>
    (sending ??= drain().then(() => {
      sending = undefined
      // Queued after the last look and before this.
      if (queue.length && !ended.signal.aborted) return flush()
    }))
  async function drain() {
    try {
      while (queue.length && !ended.signal.aborted) {
        const batch: Encoded[] = []
        let size = 0
        while (queue.length && size < 256 * 1024 && batch.length < 64) {
          const item = queue.shift()!
          batch.push(item.frame)
          size += item.bytes
        }
        const seq = ++sequence
        // The relay ignores a sequence it has already applied, so a lost reply is safe to retry.
        await repeat(() => post('send', { seq, frames: batch }, session))
        queued -= size
      }
    } catch {
      stop('disconnected')
    }
  }
  async function poll() {
    let cursor = 0
    try {
      while (!ended.signal.aborted) {
        const reply = await repeat(() => post('poll', { cursor }, session, 40_000))
        cursor = reply.cursor ?? cursor
        for (const frame of reply.frames ?? [])
          sink.frame('t' in frame ? frame.t : fromBase64(frame.b))
      }
    } catch (error) {
      stop(error instanceof AccessFault ? error.code : 'disconnected')
    }
  }
  // Let the caller install itself before the first frame arrives.
  setTimeout(() => void poll())
  return {
    kind: 'http',
    send: (frame) => {
      if (closing) return
      const bytes = frame.length
      queue.push({
        frame: typeof frame === 'string' ? { t: frame } : { b: toBase64(frame) },
        bytes
      })
      queued += bytes
      void flush()
    },
    close: () => {
      if (ended.signal.aborted || closing) return
      closing = true
      // What was sent before this still goes out, as it does from a socket. Not for ever.
      const enough = setTimeout(() => ended.abort(), 2000)
      void flush()
        .then(() => post('end', {}, session))
        .catch(() => {})
        .finally(() => {
          clearTimeout(enough)
          ended.abort()
        })
    },
    buffered: () => queued
  }
}

export class RelayLink {
  onclose?: (reason: string) => void
  reason?: string
  expiresAt = 0
  transport!: Transport
  private pipes = new Map<number, Pipe>()
  private waiting = new Map<
    number,
    { resolve: (m: FromRelay) => void; reject: (e: Error) => void }
  >()
  private next = 1
  private lastHeard = Date.now()
  private watchdog?: ReturnType<typeof setInterval>
  private greeting = Promise.withResolvers<FromRelay>()
  constructor(private options: RelayOptions) {
    this.greeting.promise.catch(() => {})
  }

  private send(message: ToRelay) {
    this.transport.send(JSON.stringify(message))
  }
  readonly sink: Sink = {
    frame: (frame) => {
      this.lastHeard = Date.now()
      // Larger than anything a relay says or forwards, over either transport.
      if (frame.length > limits.frameBytes + 64) return this.close('protocol')
      try {
        if (typeof frame === 'string') this.control(fromRelay.parse(JSON.parse(frame)))
        else {
          const { circuit, bytes } = unpack(frame)
          this.pipes.get(circuit)?.receive(bytes.slice() as Bytes)
        }
      } catch {
        this.close('protocol')
      }
    },
    end: (reason) => this.ended(reason)
  }
  private pipe(circuit: number) {
    const pipe = new Pipe({
      send: (bytes) => this.transport.send(pack(circuit, bytes)),
      close: (reason) => {
        if (this.pipes.delete(circuit))
          this.send({ t: 'close', circuit, reason: reason.slice(0, 40) })
      },
      buffered: () => this.transport.buffered()
    })
    this.pipes.set(circuit, pipe)
    return pipe
  }
  private control(message: FromRelay) {
    switch (message.t) {
      case 'challenge':
      case 'welcome':
        this.greeting.resolve(message)
        return
      case 'ping':
        return this.send({ t: 'pong' })
      case 'incoming':
        if (!this.options.incoming)
          return this.send({ t: 'close', circuit: message.circuit, reason: 'unsupported' })
        return this.options.incoming(this.pipe(message.circuit), message.role)
      case 'closed': {
        const pipe = this.pipes.get(message.circuit)
        this.pipes.delete(message.circuit)
        return pipe?.ended(message.reason)
      }
      default: {
        if (message.ref === undefined) return this.greeting.reject(refusal(message))
        // The pipe must exist before the first frame that follows this message.
        if (message.t === 'opened') this.pipe(message.circuit)
        const waiter = this.waiting.get(message.ref)
        this.waiting.delete(message.ref)
        if (message.t === 'refused') waiter?.reject(refusal(message))
        else waiter?.resolve(message)
      }
    }
  }
  private ended(reason: string) {
    if (this.reason !== undefined) return
    this.reason = reason
    clearInterval(this.watchdog)
    const gone = new AccessFault('unavailable', 'Relay disconnected: ' + reason)
    this.greeting.reject(gone)
    for (const waiter of this.waiting.values()) waiter.reject(gone)
    for (const pipe of this.pipes.values()) pipe.ended('relay')
    this.waiting.clear()
    this.pipes.clear()
    this.onclose?.(reason)
  }
  close(reason = 'closed') {
    this.transport?.close()
    this.ended(reason)
  }
  private async step() {
    const message = await this.greeting.promise
    this.greeting = Promise.withResolvers()
    this.greeting.promise.catch(() => {})
    return message
  }
  async start() {
    const { url, identity, ticket, denials, mailbox, pass } = this.options
    const challenge = await this.step()
    if (challenge.t !== 'challenge') throw new AccessFault('invalid', 'Unsupported relay')
    const route = ticket && (JSON.parse(ticket.body) as Bodies['route-ticket']).route
    const proof = route
      ? await sign(
          'relay-proof',
          // Naming the relay stops one operator from replaying this proof to another.
          { nonce: challenge.nonce, relay: new URL(url).host, binding: route },
          identity
        )
      : undefined
    this.send({ t: 'hello', ticket, denials, mailbox, pass, proof })
    const welcome = await this.step()
    if (welcome.t !== 'welcome') throw new AccessFault('invalid', 'Unsupported relay')
    this.expiresAt = welcome.expiresAt
    this.lastHeard = Date.now()
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastHeard > 60_000) this.close('silent')
    }, 10_000)
    ;(this.watchdog as { unref?: () => void }).unref?.()
  }
  private ask<T extends FromRelay['t']>(message: {
    t: 'list' | 'open'
    peer?: string
    after?: string
  }) {
    if (this.reason !== undefined)
      return Promise.reject(new AccessFault('unavailable', 'Relay disconnected'))
    const ref = this.next++
    const reply = Promise.withResolvers<FromRelay>()
    this.waiting.set(ref, reply)
    const timer = setTimeout(() => {
      this.waiting.delete(ref)
      reply.reject(new AccessFault('unavailable', 'No reply from the relay'))
    }, limits.handshakeMs)
    this.send({ ...message, ref })
    return reply.promise.finally(() => clearTimeout(timer)) as Promise<Extract<FromRelay, { t: T }>>
  }
  async peers(): Promise<PeerInfo[]> {
    const all: PeerInfo[] = []
    for (;;) {
      const { peers } = await this.ask<'peers'>({ t: 'list', after: all.at(-1)?.peer })
      all.push(...peers)
      if (peers.length < limits.peersPerReply || all.length >= limits.nodes) return all
    }
  }
  async open(peer?: string): Promise<Pipe> {
    const { circuit } = await this.ask<'opened'>({ t: 'open', peer })
    const pipe = this.pipes.get(circuit)
    if (!pipe) throw new AccessFault('unavailable', 'Peer disconnected')
    return pipe
  }
  renew(ticket: Signed, denials?: Signed) {
    this.options = { ...this.options, ticket, denials }
    this.send({ t: 'renew', ticket, denials })
  }
}

function refusal({ reason }: { reason?: string } & object) {
  const denied = ['unauthorized', 'revoked', 'expired'] as const
  const code = denied.find((c) => c === reason) ?? 'unavailable'
  return new AccessFault(code, 'Relay refused: ' + (reason ?? 'unknown'))
}

// A connection can open and then say nothing. That counts as not connecting.
async function withDeadline<T>(task: Promise<T>, signal: AbortSignal) {
  const late = Promise.withResolvers<never>()
  const stop = () => late.reject(new AccessFault('unavailable', 'The relay did not answer'))
  if (signal.aborted) stop()
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([task, late.promise])
  } finally {
    signal.removeEventListener('abort', stop)
    task.catch(() => {})
  }
}

export async function connectRelay(options: RelayOptions): Promise<RelayLink> {
  const url = new URL(relayUrl.parse(options.url)).href
  const kinds =
    options.transport === 'websocket' || options.transport === 'http'
      ? [options.transport]
      : (['websocket', 'http'] as const)
  let failure: unknown
  for (const kind of kinds) {
    const link = new RelayLink(options)
    const timeout = AbortSignal.timeout(
      kind === 'websocket' && kinds.length > 1 ? 5000 : limits.handshakeMs
    )
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    try {
      link.transport = await (kind === 'websocket' ? websocket : longPoll)(url, link.sink, signal)
      await withDeadline(link.start(), signal)
      return link
    } catch (error) {
      link.close('failed')
      failure = error
      // A relay that answered and refused will refuse on the other transport too.
      if (options.signal?.aborted || (error instanceof AccessFault && error.code !== 'unavailable'))
        throw error
    }
  }
  throw failure
}
