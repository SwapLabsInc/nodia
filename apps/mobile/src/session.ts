import { hex, random, toBase64, utf8, type Bytes } from '../../../src/access/protocol/bytes'
import type { Channel } from '../../../src/access/protocol/channel'
import { retryDelay } from '../../../src/access/protocol/limits'
import { AccessFault, type Row, type TerminalInfo } from '../../../src/access/protocol/schema'
import { Refused } from './network'

export type Status =
  // `refused` is a hint that this phone may have been removed. Trying goes on, ever more slowly.
  | { kind: 'connecting' | 'live' | 'waiting' | 'refused' }
  | { kind: 'ended'; reason: string; code?: string }
type Listener = {
  output: (bytes: Bytes) => void
  skipped: () => void
  info: (info: TerminalInfo) => void
  status: (status: Status) => void
  // Input left this phone and nobody confirmed it. It may or may not have run.
  uncertain: () => void
}

// One attachment to one terminal. It survives reconnects by position, and never types anything twice.
export class TerminalSession {
  cursor?: number
  info: TerminalInfo
  private channel?: Channel<'runtime'>
  private stream = 0
  private outbox: { write: string; data: string }[] = []
  private unconfirmed = new Set<string>()
  private closed = false
  private wakeUp?: () => void
  private size?: { cols: number; rows: number }
  constructor(
    readonly row: Row,
    info: TerminalInfo,
    private open: () => Promise<Channel<'runtime'>>,
    private listener: Listener
  ) {
    this.info = info
  }
  private get target() {
    return { terminal: this.info.terminal, life: this.info.life }
  }
  async run() {
    for (let attempt = 0; !this.closed; attempt++) {
      let refused = false
      this.listener.status({ kind: 'connecting' })
      try {
        const channel = await this.open()
        await this.attach(channel)
        attempt = 0
        this.listener.status({ kind: 'live' })
        await channel.closed
      } catch (error) {
        const code = error instanceof AccessFault ? error.code : 'unavailable'
        if (code !== 'unavailable') {
          if (!this.closed)
            this.listener.status({ kind: 'ended', reason: (error as Error).message, code })
          return
        }
        refused = error instanceof Refused
      }
      this.channel = undefined
      if (this.unconfirmed.size || this.outbox.length) {
        this.unconfirmed.clear()
        this.outbox = []
        if (!this.closed) this.listener.uncertain()
      }
      if (this.closed) return
      this.listener.status({ kind: refused ? 'refused' : 'waiting' })
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryDelay(attempt))
        this.wakeUp = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }
  private async attach(channel: Channel<'runtime'>) {
    if (this.closed) return channel.close()
    const stream = ++this.stream
    const early: [number, Bytes][] = []
    let ready = false
    const receive = (at: number, bytes: Bytes) => {
      if (at !== this.cursor) this.listener.skipped()
      this.cursor = at + bytes.length
      this.listener.output(bytes)
    }
    channel.ondata = (id, at, bytes) => {
      if (id !== stream) return
      if (ready) receive(at, bytes)
      else early.push([at, bytes])
    }
    channel.onevent = (event) => {
      if (event.event === 'terminal.info' && event.info.life === this.info.life)
        this.learn(event.info)
    }
    const { cursor, gap, info } = await channel.call('terminal.attach', {
      ...this.target,
      stream,
      cursor: this.cursor
    })
    // Left while the answer was on its way. Nobody else knows of this connection.
    if (this.closed) return channel.close()
    if (gap && this.cursor !== undefined) this.listener.skipped()
    this.cursor = cursor
    ready = true
    this.channel = channel
    for (const [at, bytes] of early) receive(at, bytes)
    const { size } = this
    const wasMine = this.info.writer === 'you'
    this.learn(info)
    // The screen may have been turned, or its keyboard opened, while nobody was connected.
    if (size && wasMine && (size.cols !== info.cols || size.rows !== info.rows)) this.resize(size)
  }
  private learn(info: TerminalInfo) {
    const mine = this.info.writer !== 'you' && info.writer === 'you'
    this.info = info
    if (mine && this.size) this.resize(this.size)
    this.listener.info(info)
  }
  // Called when the screen has really drawn it, which is what lets the runtime send more.
  drawn(cursor = this.cursor) {
    if (cursor !== undefined)
      this.channel?.call('terminal.ack', { ...this.target, cursor }).catch(() => {})
  }
  type(text: string) {
    if (!this.channel?.open) return false
    const bytes = utf8(text)
    for (let i = 0; i < bytes.length; i += 32_768)
      this.outbox.push({ write: hex(random(8)), data: toBase64(bytes.subarray(i, i + 32_768)) })
    this.flush(this.channel)
    return true
  }
  // A few at a time: a workspace refuses more than 32 requests at once, and a paste can be longer.
  private flush(channel: Channel<'runtime'>) {
    while (this.channel === channel && channel.open && this.unconfirmed.size < 8) {
      const next = this.outbox.shift()
      if (!next) return
      this.unconfirmed.add(next.write)
      channel.call('terminal.write', { ...this.target, ...next }).then(
        () => {
          this.unconfirmed.delete(next.write)
          this.flush(channel)
        },
        (error: unknown) => {
          // Silence is no answer. A refusal is one: it did not run, and what was to follow must not
          // run without it.
          if (!(error instanceof AccessFault) || error.code === 'unavailable')
            return channel.close()
          this.unconfirmed.delete(next.write)
          if (this.channel !== channel) return
          this.outbox = []
          this.listener.uncertain()
        }
      )
    }
  }
  resize(size: { cols: number; rows: number }) {
    this.size = size
    if (this.info.writer === 'you' && this.info.state === 'running')
      this.channel?.call('terminal.resize', { ...this.target, ...size }).catch(() => {})
  }
  async claim() {
    const info = await this.channel?.call('terminal.claim', this.target)
    if (info) this.learn(info)
  }
  reconnect() {
    this.channel?.close()
    this.wakeUp?.()
  }
  close() {
    this.closed = true
    this.channel?.close()
    this.wakeUp?.()
  }
}
