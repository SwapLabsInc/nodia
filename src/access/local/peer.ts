import { createConnection, type Socket } from 'node:net'
import { concat, text, utf8, type Bytes } from '../protocol/bytes'

// Frames between processes of one workspace, over a Unix socket in an owner-only directory.
type Message = { [key: string]: unknown }

export class LocalPeer {
  onmessage?: (message: Message) => void
  ondata?: (cursor: number, bytes: Bytes) => void
  onclose?: () => void
  private buffer: Uint8Array = new Uint8Array()
  private calls = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>()
  private next = 1

  constructor(readonly socket: Socket) {
    socket.on('data', (chunk) => this.receive(chunk as Buffer))
    socket.on('error', () => socket.destroy())
    socket.on('close', () => {
      for (const call of this.calls.values()) call.reject(new Error('gone'))
      this.calls.clear()
      this.onclose?.()
    })
  }
  private frame(kind: number, body: Uint8Array) {
    if (this.socket.destroyed || this.socket.writableEnded) return
    const header = Buffer.alloc(5)
    header.writeUInt32BE(body.length)
    header[4] = kind
    this.socket.write(Buffer.concat([header, body]))
  }
  send(message: Message) {
    this.frame(0, utf8(JSON.stringify(message)))
  }
  data(cursor: number, bytes: Uint8Array) {
    const header = new Uint8Array(8)
    new DataView(header.buffer).setFloat64(0, cursor)
    this.frame(1, concat(header, bytes))
  }
  ask<T = Message>(message: Message, timeoutMs = 10_000): Promise<T> {
    const id = this.next++
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id)
        reject(new Error('timeout'))
      }, timeoutMs)
      const settle =
        <V>(done: (value: V) => void) =>
        (value: V) => {
          clearTimeout(timer)
          done(value)
        }
      this.calls.set(id, { resolve: settle(resolve), reject: settle(reject) })
      this.send({ ...message, id })
    }) as Promise<T>
  }
  private receive(chunk: Uint8Array) {
    this.buffer = this.buffer.length ? concat(this.buffer, chunk) : chunk
    while (this.buffer.length >= 5) {
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, 5)
      const length = view.getUint32(0)
      if (length > 8 * 1024 * 1024) return this.socket.destroy()
      if (this.buffer.length < 5 + length) return
      const kind = this.buffer[4]
      const body = this.buffer.subarray(5, 5 + length)
      this.buffer = this.buffer.subarray(5 + length)
      if (kind === 1) {
        this.ondata?.(
          new DataView(body.buffer, body.byteOffset, 8).getFloat64(0),
          body.slice(8) as Bytes
        )
        continue
      }
      let message: Message
      try {
        message = JSON.parse(text(body))
        if (typeof message !== 'object' || message === null) throw new Error('Not a message')
      } catch {
        // Whoever sends that is no peer. It must not take the process with it: that may be a terminal.
        return void this.socket.destroy()
      }
      const call = typeof message.re === 'number' ? this.calls.get(message.re) : undefined
      if (call) {
        this.calls.delete(message.re as number)
        call.resolve(message)
      } else this.onmessage?.(message)
    }
  }
  close() {
    this.socket.end()
    // The other end may be frozen and never hang up. That keeps nobody here from ending.
    this.socket.unref()
  }
}

// Paths are relative to the runtime directory, because a Unix socket path is limited to 107 bytes.
export function dial(path: string): Promise<LocalPeer> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('connect', () => resolve(new LocalPeer(socket)))
    socket.once('error', reject)
  })
}
