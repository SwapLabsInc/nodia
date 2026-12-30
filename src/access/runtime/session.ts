import { fromBase64 } from '../protocol/bytes'
import type { Accepted, Channel, Handlers } from '../protocol/channel'
import { limits } from '../protocol/limits'
import { AccessFault, type Caller, type Hello, type Version } from '../protocol/schema'
import { memberOf } from '../protocol/snapshot'
import type { HostInfo } from './host'
import type { LocalPeer } from '../local/peer'
import type { Replica } from './replica'
import { software } from './store'
import { askHost, viewed, type Terminals } from './terminals'

type Attachment = { peer: LocalPeer; stream: number; life: string }
const newer = (a: Version, b: Version) =>
  a.epoch > b.epoch || (a.epoch === b.epoch && a.revision > b.revision)

// Everything one connected peer may do. Permission is worked out again for every request.
export class Session {
  channel?: Channel<'runtime'>
  private attachments = new Map<string, Attachment>()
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
  recheck() {
    try {
      if (!this.mayAttach()) this.detachAll()
    } catch (error) {
      this.detachAll()
      this.channel?.close(error instanceof AccessFault ? error.code : 'closed')
    }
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
        const reply = await askHost<{
          cursor: number
          gap: boolean
          shown: number
          info: HostInfo
        }>(peer, {
          do: 'attach',
          name: key,
          cursor,
          cols: before.cols,
          rows: before.rows
        })
        return {
          cursor: reply.cursor,
          gap: reply.gap,
          shown: reply.shown,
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
      }
    }
  }
}
