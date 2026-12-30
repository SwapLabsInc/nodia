import { publicKeyFromRaw } from '@libp2p/crypto/keys'
import { noise } from '@libp2p/noise'
import { peerIdFromPublicKey } from '@libp2p/peer-id'
import { AbstractMessageStream } from '@libp2p/utils'
import { concat, fromBase64, text, toBase64, utf8, type Bytes } from './bytes'
import type { Identity } from './keys'
import { limits } from './limits'
import type { Pipe } from './pipe'
import {
  AccessFault,
  events,
  faults,
  hello as helloSchema,
  methods,
  welcome as welcomeSchema,
  type Caller,
  type Event,
  type Hello,
  type Method,
  type Params,
  type Reply,
  type Surface,
  type Welcome
} from './schema'

// Noise XX with libp2p's identity binding: an Ed25519 key signs the Noise static key, so a
// browser can take part with a WebCrypto key that it is unable to export.
type Quiet = {
  (): void
  error: () => void
  trace: () => void
  enabled: false
  newScope: () => Quiet
}
const quiet: Quiet = Object.assign(() => {}, {
  error: () => {},
  trace: () => {},
  enabled: false as const,
  newScope: () => quiet
})
type StreamInit = ConstructorParameters<typeof AbstractMessageStream>[0]
type SendData = Parameters<AbstractMessageStream['sendData']>[0]
type Encrypted = {
  send: (bytes: Uint8Array) => boolean
  abort: (error: Error) => void
  addEventListener: (
    type: string,
    listener: (event: { data: { subarray: () => Uint8Array } }) => void
  ) => void
}

class PipeStream extends AbstractMessageStream {
  constructor(
    private pipe: Pipe,
    direction: 'inbound' | 'outbound'
  ) {
    super({
      log: quiet as unknown as StreamInit['log'],
      direction,
      maxReadBufferLength: limits.messageBytes
    })
    pipe.read(
      (bytes) => this.onData(bytes),
      () => this.onTransportClosed()
    )
  }
  sendData(data: SendData) {
    const bytes = data.subarray()
    for (let i = 0; i < bytes.length; i += limits.frameBytes)
      this.pipe.send(bytes.subarray(i, i + limits.frameBytes))
    return { sentBytes: bytes.length, canSendMore: true }
  }
  sendReset() {
    this.pipe.close('reset')
  }
  async close() {
    this.pipe.close()
  }
  async sendCloseWrite() {}
  async sendCloseRead() {}
  sendPause() {}
  sendResume() {}
}

async function secure(pipe: Pipe, me: Identity, outbound: boolean, expected?: string) {
  const unused = new Error('Private key is not exportable')
  const privateKey = {
    type: 'Ed25519',
    publicKey: publicKeyFromRaw(me.raw),
    get raw(): never {
      throw unused
    },
    equals: () => false,
    sign: (message: SendData | Uint8Array) => me.sign(message.subarray())
  }
  const encrypter = noise({ prologueBytes: utf8('nodia/channel/1') })({
    privateKey,
    logger: { forComponent: () => quiet },
    upgrader: { getStreamMuxers: () => new Map() }
  } as unknown as Parameters<ReturnType<typeof noise>>[0])
  const stream = new PipeStream(pipe, outbound ? 'outbound' : 'inbound')
  const options = {
    signal: AbortSignal.timeout(limits.handshakeMs),
    skipStreamMuxerNegotiation: true,
    remotePeer:
      expected === undefined
        ? undefined
        : peerIdFromPublicKey(publicKeyFromRaw(fromBase64(expected)))
  }
  try {
    const { connection, remotePeer } = outbound
      ? await encrypter.secureOutbound(stream, options)
      : await encrypter.secureInbound(stream, options)
    const remote = remotePeer.publicKey
    if (remote?.type !== 'Ed25519') throw new AccessFault('unauthorized', 'Unsupported peer key')
    return { stream: connection as unknown as Encrypted, remote: toBase64(remote.raw) }
  } catch (error) {
    pipe.close('handshake')
    throw error instanceof AccessFault
      ? error
      : new AccessFault('unauthorized', 'Could not verify the other side of this connection')
  }
}

type Json = { [key: string]: unknown }
// Valid JSON is not enough. `null` from a peer must end its channel, not this process.
function object(body: Uint8Array): Json {
  const value: unknown = JSON.parse(text(body))
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new AccessFault('invalid')
  return value as Json
}
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }
export type Handlers<S extends Surface> = {
  [M in Method<S>]?: (params: Params<S, M>) => Reply<S, M> | Promise<Reply<S, M>>
}
export type Accepted<S extends Surface = Surface> = {
  welcome: Omit<Welcome, 'protocol'>
  // Read again for every request, so a revocation applies to a channel that is already open.
  callers: () => readonly Caller[]
  handlers: Handlers<S>
}

export class Channel<S extends Surface = Surface> {
  welcome?: Welcome
  hello?: Hello
  onevent?: (event: Event) => void
  ondata?: (stream: number, cursor: number, bytes: Bytes) => void
  private accepted?: Accepted<S>
  private chunks: Uint8Array[] = []
  private size = 0
  private limit = 4096
  private next = 1
  private calls = new Map<number, Pending>()
  private serving = 0
  private greeting = Promise.withResolvers<unknown>()
  private greeted = false
  private ending = Promise.withResolvers<string>()
  readonly closed = this.ending.promise

  constructor(
    private pipe: Pipe,
    private stream: Encrypted,
    readonly remote: string,
    private surface?: S
  ) {
    this.greeting.promise.catch(() => {})
    stream.addEventListener('message', (event) => this.receive(event.data.subarray()))
    stream.addEventListener('close', () => this.finish(pipe.closed ?? 'closed'))
  }

  get open() {
    return this.pipe.closed === undefined
  }
  buffered() {
    return this.pipe.buffered()
  }
  close(reason = 'closed') {
    this.pipe.close(reason)
    this.finish(reason)
  }

  async call<M extends Method<S>>(
    method: M,
    params: Params<S, M>,
    options: { timeoutMs?: number } = {}
  ): Promise<Reply<S, M>> {
    if (!this.open) throw new AccessFault('unavailable', 'Disconnected')
    const id = this.next++
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    this.calls.set(id, { resolve, reject, method })
    // A caller that gives up has not cancelled anything. The effect may still happen.
    const timer = setTimeout(
      () => reject(new AccessFault('unavailable', 'No reply to ' + method)),
      options.timeoutMs ?? limits.callMs
    )
    try {
      this.write({ i: id, m: method, p: params })
      return (await promise) as Reply<S, M>
    } finally {
      clearTimeout(timer)
      this.calls.delete(id)
    }
  }
  emit(event: Event) {
    if (this.open) this.write(event)
  }
  data(stream: number, cursor: number, bytes: Uint8Array) {
    if (!this.open) return
    const header = new DataView(new ArrayBuffer(12))
    header.setUint32(0, stream)
    header.setFloat64(4, cursor)
    this.frame(1, concat(new Uint8Array(header.buffer), bytes))
  }

  private write(value: Json) {
    this.frame(0, utf8(JSON.stringify(value)))
  }
  private frame(kind: number, body: Uint8Array) {
    if (body.length > limits.messageBytes) throw new AccessFault('limit', 'Message too large')
    const header = new Uint8Array(5)
    new DataView(header.buffer).setUint32(0, body.length)
    header[4] = kind
    try {
      this.stream.send(concat(header, body))
    } catch {
      this.close('send')
    }
  }
  private finish(reason: string) {
    this.ending.resolve(reason)
    const gone = new AccessFault('unavailable', 'Disconnected')
    this.greeting.reject(gone)
    for (const call of this.calls.values()) call.reject(gone)
    this.calls.clear()
  }
  private receive(chunk: Uint8Array) {
    this.chunks.push(chunk)
    this.size += chunk.length
    this.parse()
  }
  private parse() {
    try {
      // A host may send right after its welcome. Wait until this side has finished greeting too.
      while (this.size >= 5 && !(this.greeted && !this.welcome)) {
        if (this.chunks[0].length < 5) this.chunks = [concat(...this.chunks)]
        const head = this.chunks[0]
        const length = new DataView(head.buffer, head.byteOffset, 5).getUint32(0)
        if (length > this.limit) throw new AccessFault('limit')
        if (this.size < 5 + length) return
        const all = this.chunks.length === 1 ? head : concat(...this.chunks)
        const rest = all.subarray(5 + length)
        this.chunks = rest.length ? [rest] : []
        this.size = rest.length
        this.message(all[4], all.subarray(5, 5 + length))
      }
      if (this.size > limits.messageBytes + 5) throw new AccessFault('limit')
    } catch {
      this.close('protocol')
    }
  }
  private message(kind: number, body: Uint8Array) {
    if (!this.welcome) {
      if (kind !== 0) throw new AccessFault('invalid')
      this.greeted = true
      return this.greeting.resolve(object(body))
    }
    if (kind === 1) {
      if (this.accepted || body.length < 12) throw new AccessFault('invalid')
      const view = new DataView(body.buffer, body.byteOffset, 12)
      return this.ondata?.(view.getUint32(0), view.getFloat64(4), body.slice(12) as Bytes)
    }
    if (kind !== 0) throw new AccessFault('invalid')
    const value = object(body)
    // Requests travel one way only. The side that opened the channel never serves any.
    if (this.accepted)
      return void this.serve(this.accepted, value).catch(() => this.close('protocol'))
    if ('event' in value) {
      const event = events.safeParse(value)
      return event.success ? this.onevent?.(event.data) : undefined
    }
    const call = this.calls.get(Number(value.i))
    if (!call) return
    if (value.e) {
      const { code, message } = value.e as Json
      const known = faults.safeParse(code)
      return call.reject(
        new AccessFault(known.success ? known.data : 'unavailable', String(message).slice(0, 200))
      )
    }
    const result = this.spec(call.method)?.result.safeParse(value.r)
    if (result?.success) call.resolve(result.data)
    else call.reject(new AccessFault('invalid', 'Unsupported reply to ' + call.method))
  }
  private spec(method: unknown) {
    const surface = this.surface && methods[this.surface]
    if (!surface || typeof method !== 'string' || !Object.hasOwn(surface, method)) return
    return surface[method as keyof typeof surface] as (typeof methods)['authority']['wake']
  }
  private async serve(accepted: Accepted<S>, { i, m, p }: Json) {
    if (!Number.isSafeInteger(i)) return this.close('protocol')
    try {
      const spec = this.spec(m)
      const handler = accepted.handlers[m as Method<S>] as
        | ((params: unknown) => unknown)
        | undefined
      if (!spec || !handler) throw new AccessFault('invalid', 'Unsupported method')
      const callers = accepted.callers()
      if (!(spec.caller as readonly Caller[]).some((c) => callers.includes(c)))
        throw new AccessFault('unauthorized')
      const params = spec.params.safeParse(p)
      if (!params.success) throw new AccessFault('invalid')
      if (this.serving >= 32) throw new AccessFault('limit')
      // Only what takes time counts. A burst of output is confirmed by as many small requests, and
      // the key that is to stop it comes right behind them.
      let result = handler(params.data)
      if (result instanceof Promise) {
        this.serving++
        result = await result.finally(() => this.serving--)
      }
      if (this.open) this.write({ i, r: spec.result.parse(result) })
    } catch (error) {
      // Only deliberate faults explain themselves. Anything else could quote local paths or keys.
      const fault = error instanceof AccessFault ? error : new AccessFault('unavailable')
      if (this.open) this.write({ i, e: { code: fault.code, message: fault.message } })
    }
  }

  async greet(value: Hello) {
    this.hello = value
    this.write(value)
    const reply = (await withTimeout(this.greeting.promise)) as Json
    if ('e' in reply) {
      this.close('refused')
      const { code, message } = reply.e as Json
      const known = faults.safeParse(code)
      throw new AccessFault(
        known.success ? known.data : 'unavailable',
        String(message).slice(0, 200)
      )
    }
    const parsed = welcomeSchema.safeParse(reply)
    if (!parsed.success) throw new AccessFault('invalid', 'Unsupported peer version')
    this.limit = limits.messageBytes
    this.welcome = parsed.data
    // Data that arrived early is delivered once the caller has had a chance to listen for it.
    setTimeout(() => this.parse())
    return parsed.data
  }
  async admit(authorize: (remote: string, hello: Hello) => Accepted<S> | Promise<Accepted<S>>) {
    const parsed = helloSchema.safeParse(await withTimeout(this.greeting.promise))
    if (!parsed.success) throw new AccessFault('invalid', 'Unsupported protocol version')
    const accepted = await authorize(this.remote, parsed.data)
    this.hello = parsed.data
    this.surface = parsed.data.surface as S
    this.accepted = accepted
    this.limit = limits.messageBytes
    this.welcome = { protocol: 1, ...accepted.welcome }
    this.write(this.welcome)
    this.parse()
  }
  refuse(error: unknown) {
    const fault = error instanceof AccessFault ? error : new AccessFault('unavailable')
    if (this.open) this.write({ e: { code: fault.code, message: fault.message } })
    // Let the reason leave before the socket goes.
    setTimeout(() => this.close('refused'), 250)
  }
}

async function withTimeout<T>(promise: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new AccessFault('unavailable', 'Handshake timed out')),
          limits.handshakeMs
        )
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function connect<S extends Surface>(
  pipe: Pipe,
  me: Identity,
  hello: Omit<Hello, 'protocol' | 'surface'> & { surface: S }
): Promise<Channel<S>> {
  const { stream, remote } = await secure(pipe, me, true, hello.audience)
  const channel = new Channel<S>(pipe, stream, remote, hello.surface)
  try {
    await channel.greet({ protocol: 1, ...hello })
    return channel
  } catch (error) {
    channel.close('refused')
    throw error
  }
}

// Only for a typed pairing code, which cannot carry the owner's key. `channel.remote` is whoever
// answered. It must not be trusted or stored until a person has compared the digits on both screens.
export async function connectUnverified(pipe: Pipe, me: Identity): Promise<Channel<'pairing'>> {
  const { stream, remote } = await secure(pipe, me, true)
  const channel = new Channel<'pairing'>(pipe, stream, remote, 'pairing')
  try {
    await channel.greet({ protocol: 1, surface: 'pairing', audience: remote })
    return channel
  } catch (error) {
    channel.close('refused')
    throw error
  }
}

// `authorize` receives a key the peer has proven it holds. It throws an AccessFault to refuse.
export async function accept<S extends Surface>(
  pipe: Pipe,
  me: Identity,
  authorize: (remote: string, hello: Hello) => Accepted<S> | Promise<Accepted<S>>
): Promise<Channel<S>> {
  const { stream, remote } = await secure(pipe, me, false)
  const channel = new Channel<S>(pipe, stream, remote)
  try {
    await channel.admit((key, hello) => {
      if (hello.audience !== me.key) throw new AccessFault('unauthorized', 'Another audience')
      return authorize(key, hello)
    })
    return channel
  } catch (error) {
    channel.refuse(error)
    throw error
  }
}
