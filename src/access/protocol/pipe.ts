import type { Bytes } from './bytes'

type Wire = {
  send: (bytes: Uint8Array) => void
  close: (reason: string) => void
  buffered?: () => number
}

// One ordered byte-frame path between two peers. It carries ciphertext and knows nothing else.
export class Pipe {
  closed?: string
  private waiting: Bytes[] = []
  private reader?: { message: (bytes: Bytes) => void; end: (reason: string) => void }
  constructor(private wire: Wire) {}

  send(bytes: Uint8Array) {
    if (this.closed === undefined) this.wire.send(bytes)
  }
  buffered() {
    return this.wire.buffered?.() ?? 0
  }
  read(message: (bytes: Bytes) => void, end: (reason: string) => void) {
    this.reader = { message, end }
    for (const bytes of this.waiting.splice(0)) message(bytes)
    if (this.closed !== undefined) end(this.closed)
  }
  // Transports call these two. Frames that arrive before a reader are kept, up to a small bound.
  receive(bytes: Bytes) {
    if (this.closed !== undefined) return
    if (this.reader) this.reader.message(bytes)
    else if (this.waiting.length < 64) this.waiting.push(bytes)
    else this.close('overflow')
  }
  ended(reason: string) {
    if (this.closed !== undefined) return
    this.closed = reason
    this.reader?.end(reason)
  }
  close(reason = 'closed') {
    if (this.closed !== undefined) return
    this.wire.close(reason)
    this.ended(reason)
  }
}

export function pipePair(): [Pipe, Pipe] {
  const make = (other: () => Pipe) =>
    new Pipe({
      send: (bytes) => queueMicrotask(() => other().receive(bytes.slice() as Bytes)),
      close: (reason) => queueMicrotask(() => other().ended(reason))
    })
  const a: Pipe = make(() => b)
  const b: Pipe = make(() => a)
  return [a, b]
}
