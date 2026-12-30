import { concat, hex, random, toBase64, utf8, type Bytes } from '../../../src/access/protocol/bytes'
import type { Channel } from '../../../src/access/protocol/channel'
import { retryDelay } from '../../../src/access/protocol/limits'
import { AccessFault, type Row, type TerminalInfo } from '../../../src/access/protocol/schema'
import { Refused } from './network'

export type Status =
  // `refused` is a hint that this phone may have been removed. Trying goes on, ever more slowly.
  | { kind: 'connecting' | 'live' | 'waiting' | 'refused' }
  | { kind: 'ended'; reason: string; code?: string }
type Listener = {
  // `again` is output that some terminal has drawn before.
  output: (bytes: Bytes, again: boolean) => void
  skipped: () => void
  info: (info: TerminalInfo) => void
  status: (status: Status) => void
  // Input left this phone and nobody confirmed it. It may or may not have run.
  uncertain: () => void
}

const pieceBytes = 32_768

// One connection after another to the same workspace, for a terminal or for a chat. A lost one is
// made again, ever more slowly, until somebody leaves or the workspace itself says no.
export class Line {
  // Set by `begin` once the connection is of use.
  channel?: Channel<'runtime'>
  closed = false
  // The one that `begin` is busy with. It can end or be given up before there is an answer.
  private beginning?: Channel<'runtime'>
  private wakeUp?: () => void
  // Somebody is looking again: the next wait is none.
  private hurry = false
  constructor(
    private open: () => Promise<Channel<'runtime'>>,
    private status: (status: Status) => void
  ) {}
  // `lost` hears of every connection that is over, also of one that never came about.
  async run(begin: (channel: Channel<'runtime'>) => Promise<void>, lost?: () => void) {
    for (let attempt = 0; !this.closed; attempt++) {
      let refused = false
      this.status({ kind: 'connecting' })
      try {
        const channel = (this.beginning = await this.open())
        try {
          await begin(channel)
        } catch (error) {
          // Nobody else knows of this connection, and a relay allows each phone only so many.
          channel.close()
          throw error
        } finally {
          this.beginning = undefined
        }
        attempt = 0
        this.status({ kind: 'live' })
        await channel.closed
      } catch (error) {
        const code = error instanceof AccessFault ? error.code : 'unavailable'
        if (code !== 'unavailable') {
          if (!this.closed) this.status({ kind: 'ended', reason: (error as Error).message, code })
          return
        }
        refused = error instanceof Refused
      }
      this.channel = undefined
      lost?.()
      if (this.closed) return
      this.status({ kind: refused ? 'refused' : 'waiting' })
      if (this.hurry) attempt = 0
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.hurry ? 0 : retryDelay(attempt))
        this.hurry = false
        this.wakeUp = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  }
  reconnect() {
    this.hurry = true
    ;(this.channel ?? this.beginning)?.close()
    this.wakeUp?.()
  }
  close() {
    this.closed = true
    ;(this.channel ?? this.beginning)?.close()
    this.wakeUp?.()
  }
}

// One attachment to one terminal. It survives reconnects by position, and never types anything twice.
export class TerminalSession {
  cursor?: number
  info: TerminalInfo
  private line: Line
  private stream = 0
  private outbox: Bytes[] = []
  private unconfirmed = new Set<string>()
  // Several pieces of one paste can be refused. That is one thing to say.
  private told = false
  private size?: { cols: number; rows: number }
  constructor(
    readonly row: Row,
    info: TerminalInfo,
    open: () => Promise<Channel<'runtime'>>,
    private listener: Listener
  ) {
    this.info = info
    this.line = new Line(open, (status) => listener.status(status))
  }
  private get target() {
    return { terminal: this.info.terminal, life: this.info.life }
  }
  private get channel() {
    return this.line.channel
  }
  private get closed() {
    return this.line.closed
  }
  run() {
    return this.line.run(
      (channel) => this.attach(channel),
      () => {
        if (!this.unconfirmed.size && !this.outbox.length) return
        this.unconfirmed.clear()
        this.outbox = []
        if (!this.closed) this.listener.uncertain()
      }
    )
  }
  private async attach(channel: Channel<'runtime'>) {
    if (this.closed) return channel.close()
    const stream = ++this.stream
    const early: [number, Bytes][] = []
    let ready = false
    let shown = 0
    const receive = (at: number, bytes: Bytes) => {
      if (at !== this.cursor) this.listener.skipped()
      const old = Math.min(bytes.length, Math.max(0, shown - at))
      const draw = (part: Bytes, again: boolean) => {
        if (!part.length) return
        this.cursor = (this.cursor ?? at) + part.length
        this.listener.output(part, again)
      }
      this.cursor = at
      draw(bytes.subarray(0, old), true)
      draw(bytes.subarray(old), false)
    }
    channel.ondata = (id, at, bytes) => {
      if (id !== stream) return
      if (ready) receive(at, bytes)
      else early.push([at, bytes])
    }
    channel.onevent = (event) => {
      if (event.event === 'terminal.info' && event.info.life === this.info.life)
        this.learn(event.info)
      // Its process is gone and the workspace is not. Asking again tells what became of it. One that
      // had finished has nothing more to say, and what it said stays.
      if (
        event.event === 'terminal.detached' &&
        event.life === this.info.life &&
        this.info.state === 'running'
      )
        channel.close()
    }
    const attached = await channel.call('terminal.attach', {
      ...this.target,
      stream,
      cursor: this.cursor
    })
    const { cursor, gap, info } = attached
    shown = attached.shown
    // Left while the answer was on its way. Nobody else knows of this connection.
    if (this.closed) return channel.close()
    if (gap && this.cursor !== undefined) this.listener.skipped()
    this.cursor = cursor
    ready = true
    this.line.channel = channel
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
    this.told = false
    const bytes = utf8(text)
    // What still waits goes out as one piece with what is typed after it.
    const last = this.outbox.at(-1)
    if (last && last.length + bytes.length <= pieceBytes)
      this.outbox[this.outbox.length - 1] = concat(last, bytes)
    else
      for (let i = 0; i < bytes.length; i += pieceBytes)
        this.outbox.push(bytes.slice(i, i + pieceBytes))
    this.flush(this.channel)
    return true
  }
  // A workspace refuses more than 32 requests at once, and a paste can be longer than that. Ordinary
  // typing never waits here: what is still on the phone when a connection is lost is lost with it.
  private flush(channel: Channel<'runtime'>, most = 24) {
    while (this.channel === channel && channel.open && this.unconfirmed.size < most) {
      const next = this.outbox.shift()
      if (!next) return
      const write = hex(random(8))
      this.unconfirmed.add(write)
      channel.call('terminal.write', { ...this.target, write, data: toBase64(next) }).then(
        () => {
          this.unconfirmed.delete(write)
          this.flush(channel)
        },
        (error: unknown) => {
          // Silence is no answer. A refusal is one: it did not run, and what was to follow must not
          // run without it.
          if (!(error instanceof AccessFault) || error.code === 'unavailable')
            return channel.close()
          this.unconfirmed.delete(write)
          if (this.channel !== channel || this.closed) return
          this.outbox = []
          if (!this.told) this.listener.uncertain()
          this.told = true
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
    this.line.reconnect()
  }
  close() {
    // What was typed before leaving still goes out.
    if (this.channel) this.flush(this.channel, 31)
    this.line.close()
  }
}
