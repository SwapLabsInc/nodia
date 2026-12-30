import { fromBase64 } from '../protocol/bytes'
import type { Accepted, Channel, Handlers } from '../protocol/channel'
import { chatLimits, type ChatPage } from '../protocol/chat'
import { limits } from '../protocol/limits'
import {
  AccessFault,
  faults,
  type Caller,
  type Hello,
  type Params,
  type Reply,
  type Version
} from '../protocol/schema'
import { memberOf } from '../protocol/snapshot'
import type { HostInfo } from './host'
import type { LocalPeer } from '../local/peer'
import type { Replica } from './replica'
import { software } from './store'
import { askHost, viewed, type Terminals } from './terminals'

type Attachment = { peer: LocalPeer; stream: number; life: string }
type Target = { terminal: string; life: string }
// A terminal whose chat this phone follows. Its host says when there is something to read.
type Following = { peer: LocalPeer; life: string; hinted: number; timer?: NodeJS.Timeout }
type Chat = Extract<keyof Handlers<'runtime'>, `chat.${string}`>
// A host may wait for its agent before it answers.
const hostMs = chatLimits.confirmMs + 5_000
const newer = (a: Version, b: Version) =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.revision > b.revision)

// Everything one connected peer may do. Permission is worked out again for every request.
export class Session {
  channel?: Channel<'runtime'>
  private attachments = new Map<string, Attachment>()
  private chats = new Map<string, Following>()
  constructor(
    private replica: Replica,
    private terminals: Terminals,
    readonly key: string,
    private fresh: () => void,
    private stored: () => void
  ) {}

  // Throws when this key has no access any more.
  callers(): Caller[] {
    this.fresh()
    const { current, clock, retired } = this.replica
    if (this.key === this.replica.saved.owner) return ['owner']
    if (!current || retired) throw new AccessFault('unavailable', 'This workspace is not enrolled')
    const member = memberOf(current.manifest, this.key, clock.now())
    if (member.role === 'device') return member.scopes.filter((s) => s !== 'wake')
    return [member.role]
  }
  leaseUntil() {
    const { current, clock } = this.replica
    const device = current?.manifest.devices.find((d) => d.key === this.key)
    const now = clock.now()
    return Math.min(
      now + limits.attachLeaseMs,
      device?.until ?? Infinity,
      current?.manifest.expiresAt ?? Infinity
    )
  }
  // Closes the channel, or only its terminals, as soon as a new revision or the clock takes access away.
  // Says whether its terminals are still open to it.
  recheck() {
    try {
      if (this.mayAttach()) return true
      this.detachAll()
    } catch (error) {
      this.detachAll()
      this.channel?.close(error instanceof AccessFault ? error.code : 'closed')
    }
    return false
  }
  private mayAttach() {
    const callers = this.callers()
    return callers.includes('attach') || callers.includes('owner')
  }
  detachAll() {
    const ended = [...this.attachments]
    this.attachments.clear()
    for (const [terminal, { peer, life }] of ended) {
      peer.close()
      // A phone that stays connected must not go on showing it as live.
      this.channel?.emit({ event: 'terminal.detached', terminal, life, reason: 'access' })
    }
    for (const terminal of [...this.chats.keys()]) this.unfollow(terminal)
  }
  private unfollow(terminal: string) {
    const open = this.chats.get(terminal)
    this.chats.delete(terminal)
    clearTimeout(open?.timer)
    open?.peer.close()
  }

  accept(hello: Hello): Accepted<'runtime'> {
    const { saved, current } = this.replica
    if (hello.surface !== 'runtime') throw new AccessFault('invalid', 'Unsupported surface')
    if (hello.network !== undefined && hello.network !== saved.network)
      throw new AccessFault('unauthorized', 'Another network')
    if (hello.target && JSON.stringify(hello.target) !== JSON.stringify(saved.target))
      throw new AccessFault('stale_target', 'This workspace was replaced')
    this.callers()
    return {
      welcome: {
        target: saved.target,
        version: current && this.replica.version,
        software
      },
      callers: () => this.callers(),
      handlers: this.handlers()
    }
  }

  // Reaching a terminal takes a moment, in which this phone can have gone or lost its access. What
  // ends its attachments then found none here.
  private async reach({ terminal, life }: { terminal: string; life: string }) {
    const peer = await this.terminals.open(terminal, life)
    try {
      this.still()
      return peer
    } catch (error) {
      peer.close()
      throw error
    }
  }
  private still() {
    if (!this.channel?.open) throw new AccessFault('unavailable')
    if (!this.mayAttach()) throw new AccessFault('unauthorized')
  }
  private async withHost<T>(
    target: { terminal: string; life: string },
    task: (peer: LocalPeer) => Promise<T>
  ) {
    const open = this.attachments.get(target.terminal)
    if (open) return task(open.peer)
    const peer = await this.reach(target)
    try {
      return await task(peer)
    } finally {
      peer.close()
    }
  }
  // What a host says about its chat leaves only while this phone may still have it.
  private async ask<T>(peer: LocalPeer, what: Chat, p: Target): Promise<T> {
    const reply = await peer.ask<Record<string, unknown>>({ do: what, p }, hostMs).catch(() => {
      throw new AccessFault('not_found', 'This terminal is no longer running')
    })
    this.still()
    if (reply.error === undefined) return reply as T
    const code = faults.safeParse(reply.error)
    throw new AccessFault(
      code.success ? code.data : 'unavailable',
      String(reply.reason ?? 'refused')
    )
  }
  private async chat<M extends Chat>(what: M, p: Target): Promise<Reply<'runtime', M>> {
    const open = this.chats.get(p.terminal)
    if (open?.life === p.life) return this.ask(open.peer, what, p)
    const peer = await this.reach(p)
    try {
      return await this.ask(peer, what, p)
    } finally {
      peer.close()
    }
  }
  // Reads over one connection that stays, on which the host says when to read again.
  private async follow(p: Params<'runtime', 'chat.read'>) {
    const { terminal, life } = p
    let open = this.chats.get(terminal)
    if (open?.life !== life) {
      const peer = await this.reach(p)
      // It may have asked for the same one again meanwhile.
      this.unfollow(terminal)
      const mine: Following = (open = { peer, life, hinted: 0 })
      this.chats.set(terminal, mine)
      const live = () => this.chats.get(terminal) === mine
      const hint = () => {
        mine.timer = undefined
        mine.hinted = Date.now()
        // Its access may have run out since it began to follow.
        if (this.recheck()) this.channel?.emit({ event: 'chat.changed', terminal, life })
      }
      peer.onmessage = (message) => {
        // A hint that would come too soon waits, and stands for all that follow it.
        if (message.chat !== 'changed' || !live() || mine.timer) return
        const early = mine.hinted + chatLimits.changedMs - Date.now()
        if (early > 0) mine.timer = setTimeout(hint, early)
        else hint()
      }
      peer.onclose = () => {
        if (!live()) return
        this.unfollow(terminal)
        // Reading once more says what became of the terminal.
        hint()
      }
    }
    try {
      return await this.ask<Omit<ChatPage, 'leaseUntil'>>(open.peer, 'chat.read', p)
    } catch (error) {
      if (this.chats.get(terminal) === open) this.unfollow(terminal)
      throw error
    }
  }
  // Whether a terminal that no host answers for has ended or was cut off.
  private async over({ terminal, life }: Target) {
    const all = await this.terminals.list()
    this.still()
    return all.some((t) => t.terminal === terminal && t.life === life && t.state !== 'running')
  }
  private handlers(): Handlers<'runtime'> {
    const { replica, terminals, key } = this
    return {
      'directory.version': () => replica.version,
      // Counts as work, by being a promise: its reply can be a hundred thousand times its question.
      'directory.fetch': async ({ have }) => {
        if (have && !newer(replica.version, have)) return {}
        // Devices only ever receive their own envelope.
        const isDevice = this.callers().includes('inventory')
        return { snapshot: replica.share(isDevice ? key : undefined) }
      },
      'directory.publish': async ({ snapshot }) => {
        if (await replica.store(snapshot)) this.stored()
        return replica.version
      },
      'terminal.list': async () => (await terminals.list()).map((info) => viewed(info, key)),
      'terminal.create': async (input) =>
        viewed(await terminals.create(input, () => this.still()), key),
      'terminal.attach': async ({ terminal, life, stream, cursor }) => {
        this.attachments.get(terminal)?.peer.close()
        const peer = await this.reach({ terminal, life })
        // It may have asked for the same one again meanwhile.
        this.attachments.get(terminal)?.peer.close()
        const attachment = { peer, stream, life }
        this.attachments.set(terminal, attachment)
        const live = () => this.attachments.get(terminal) === attachment
        peer.ondata = (at, bytes) => {
          if (live()) this.channel?.data(stream, at, bytes)
        }
        peer.onmessage = (message) => {
          if (message.info && live())
            this.channel?.emit({
              event: 'terminal.info',
              info: viewed(message.info as HostInfo, key)
            })
        }
        peer.onclose = () => {
          if (!live()) return
          this.attachments.delete(terminal)
          this.channel?.emit({ event: 'terminal.detached', terminal, life, reason: 'ended' })
        }
        const { info: before } = await askHost<{ info: HostInfo }>(peer, { do: 'info' })
        const reply = await askHost<{ cursor: number; gap: boolean; info: HostInfo }>(peer, {
          do: 'attach',
          name: key,
          cursor,
          cols: before.cols,
          rows: before.rows
        })
        return {
          cursor: reply.cursor,
          gap: reply.gap,
          info: viewed(reply.info, key),
          leaseUntil: this.leaseUntil()
        }
      },
      'terminal.ack': ({ terminal, cursor }) => {
        this.attachments.get(terminal)?.peer.send({ do: 'ack', cursor })
        return {}
      },
      'terminal.claim': (target) =>
        this.withHost(target, async (peer) =>
          viewed((await askHost<{ info: HostInfo }>(peer, { do: 'claim', name: key })).info, key)
        ),
      'terminal.write': ({ write, data, ...target }) => {
        fromBase64(data)
        return this.withHost(target, async (peer) => {
          const { duplicate } = await askHost<{ duplicate: boolean }>(peer, {
            do: 'write',
            name: key,
            write,
            data
          })
          return { duplicate }
        })
      },
      'terminal.resize': ({ cols, rows, ...target }) =>
        this.withHost(target, async (peer) => {
          await askHost(peer, { do: 'resize', name: key, cols, rows })
          return {}
        }),
      'terminal.detach': ({ terminal }) => {
        const open = this.attachments.get(terminal)
        this.attachments.delete(terminal)
        open?.peer.close()
        return {}
      },
      'chat.read': async (p) => {
        const leaseUntil = this.leaseUntil()
        const without = (status: 'none' | 'ended', why?: 'before_update') => ({
          v: 1 as const,
          revision: 0,
          status,
          why,
          entries: [],
          earlier: false,
          lost: false,
          leaseUntil
        })
        try {
          return { ...(await this.follow(p)), leaseUntil }
        } catch (error) {
          if (!(error instanceof AccessFault)) throw error
          // A host from before the chat does not know the question.
          if (error.code === 'invalid') return without('none', 'before_update')
          if (error.code === 'not_found' && (await this.over(p))) return without('ended')
          throw error
        }
      },
      'chat.detail': (p) => this.chat('chat.detail', p),
      'chat.send': (p) => this.chat('chat.send', p),
      'chat.unsend': (p) => this.chat('chat.unsend', p),
      'chat.answer': (p) => this.chat('chat.answer', p),
      'chat.stop': (p) => this.chat('chat.stop', p),
      'chat.leave': ({ terminal }) => {
        this.unfollow(terminal)
        return {}
      }
    }
  }
}
