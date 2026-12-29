import { random, toBase64 } from '../protocol/bytes'
import { routeId } from '../protocol/keys'
import { limits } from '../protocol/limits'
import {
  pack,
  toRelay,
  unpack,
  type Frame,
  type FromRelay,
  type PeerInfo
} from '../protocol/relay-wire'
import { AccessFault, type Bodies, type Signed } from '../protocol/schema'
import { open } from '../protocol/signed'

export type Link = {
  send: (frame: Frame) => void
  close: (reason: string) => void
  buffered: () => number
  // Stops or restarts reading from this peer.
  pause: (paused: boolean) => void
  address: string
  // A page sent this connection. Pages may only ever act as devices.
  browser: boolean
}
type Role = Bodies['route-ticket']['role'] | 'candidate'
type Circuit = { peer: Connection; circuit: number }
type Mailbox = { host: Connection; opened: number }

const budget = {
  connections: 4096,
  perAddress: 64,
  circuits: 128,
  // One phone cannot use up what a workspace can carry.
  deviceCircuits: 16,
  devicePerKey: 4,
  mailboxes: 256,
  mailboxCircuits: 12,
  high: 1024 * 1024,
  low: 256 * 1024,
  // Closing here protects every other peer on this process from one that stopped reading.
  hard: 16 * 1024 * 1024,
  wedgeMs: 10_000,
  helloMs: 5000,
  pingMs: 20_000,
  silentMs: 60_000,
  controlPerSecond: 40
}

export type RelayStats = {
  connections: number
  circuits: number
  forwardedBytes: number
  // Counts by reason code. No keys, addresses, routes or payloads.
  closed: Record<string, number>
}
export type CoreOptions = {
  // The names clients know this relay by, such as `relay.example.com`. A proof made for any other name
  // is refused, so another relay cannot pass one on.
  names?: string[]
  now?: () => number
  // How long a congested peer may go without reading before it is dropped.
  wedgeMs?: number
  // An embedded relay serves one route and one host, so it can never proxy for a sibling.
  only?: { route: () => string | undefined; host: string }
}

export class Connection {
  role?: Role
  key?: string
  route?: string
  mailbox?: string
  circuits = new Map<number, Circuit>()
  expiresAt = Infinity
  heard: number
  gone = false
  readonly nonce = toBase64(random(32))
  private next = 1
  private tokens = budget.controlPerSecond
  private refilled: number
  private work = Promise.resolve()

  constructor(
    private relay: RelayCore,
    readonly link: Link
  ) {
    this.heard = this.refilled = relay.now()
    this.tell({ t: 'challenge', nonce: this.nonce })
  }
  tell(message: FromRelay) {
    this.link.send(JSON.stringify(message))
  }
  receive(frame: Frame) {
    if (this.gone) return
    this.heard = this.relay.now()
    if (typeof frame !== 'string') {
      try {
        const { circuit, bytes } = unpack(frame)
        this.relay.forward(this, circuit, bytes)
      } catch {
        this.end('protocol')
      }
      return
    }
    this.tokens = Math.min(
      budget.controlPerSecond * 2,
      this.tokens + ((this.heard - this.refilled) / 1000) * budget.controlPerSecond
    )
    this.refilled = this.heard
    if (frame.length > 64 * 1024) return this.end('rate')
    // Hanging up what somebody else opened is not this peer's doing, so it costs nothing.
    const hangUp = /^\{"t":"close","circuit":(\d{1,10}),/.exec(frame)
    const free = hangUp !== null && this.circuits.has(Number(hangUp[1]))
    if (!free && --this.tokens < 0) return this.end('rate')
    // Signature checks are asynchronous, so control messages are applied in arrival order.
    this.work = this.work
      .then(() => this.control(frame))
      .catch((error) => {
        const code = error instanceof AccessFault ? error.code : 'protocol'
        this.tell({ t: 'refused', reason: code })
        this.end(code)
      })
  }
  private async control(frame: string) {
    if (this.gone) return
    const message = toRelay.parse(JSON.parse(frame))
    if (message.t === 'hello') {
      if (this.role) throw new Error('Repeated hello')
      return this.relay.admit(this, message)
    }
    if (!this.role) throw new AccessFault('unauthorized')
    switch (message.t) {
      case 'renew':
        return this.relay.renew(this, message.ticket, message.denials)
      case 'list':
        return this.tell({
          t: 'peers',
          ref: message.ref,
          peers: this.relay.list(this, message.after)
        })
      case 'open':
        return this.relay.connect(this, message.ref, message.peer)
      case 'close':
        return this.relay.hangUp(this, message.circuit, message.reason)
    }
  }
  attach(peer: Connection) {
    const id = this.next++
    this.circuits.set(id, { peer, circuit: 0 })
    return id
  }
  end(reason: string) {
    this.relay.drop(this, reason)
  }
}

export class RelayCore {
  readonly now: () => number
  readonly stats: RelayStats = { connections: 0, circuits: 0, forwardedBytes: 0, closed: {} }
  private connections = new Set<Connection>()
  private addresses = new Map<string, number>()
  private routes = new Map<string, Map<string, Connection>>()
  private denials = new Map<string, { revision: number; peers: Set<string> }>()
  private mailboxes = new Map<string, Mailbox>()
  private congested = new Map<Connection, { since: number; sources: Set<Connection> }>()
  private timer: ReturnType<typeof setInterval>
  private drain?: ReturnType<typeof setInterval>
  names: string[]
  constructor(private options: CoreOptions = {}) {
    this.names = options.names ?? []
    this.now = options.now ?? Date.now
    this.timer = setInterval(() => this.sweep(), 1000)
    this.timer.unref?.()
  }

  accept(link: Link): Connection | undefined {
    const used = this.addresses.get(link.address) ?? 0
    if (this.connections.size >= budget.connections || used >= budget.perAddress) {
      this.count('busy')
      link.close('busy')
      return
    }
    this.addresses.set(link.address, used + 1)
    const connection = new Connection(this, link)
    this.connections.add(connection)
    this.stats.connections = this.connections.size
    const timer = setTimeout(() => {
      if (!connection.role) connection.end('silent')
    }, budget.helloMs)
    timer.unref?.()
    return connection
  }

  private async ticket(connection: Connection, value: Signed) {
    const ticket = await open('route-ticket', value)
    if ((await routeId(ticket.signer)) !== ticket.route) throw new AccessFault('unauthorized')
    if (ticket.expiresAt <= this.now()) throw new AccessFault('expired')
    if (connection.link.browser && ticket.role !== 'device') throw new AccessFault('unauthorized')
    const only = this.options.only
    if (
      only &&
      (ticket.route !== only.route() ||
        (ticket.role !== 'device' && ticket.role !== 'owner' && ticket.peer !== only.host))
    )
      throw new AccessFault('unauthorized')
    return ticket
  }
  private async deny(route: string, value: Signed | undefined) {
    if (value) {
      const update = await open('route-denials', value)
      if (update.route !== route || (await routeId(update.signer)) !== route)
        throw new AccessFault('unauthorized')
      const current = this.denials.get(route)
      if (!current || update.revision > current.revision) {
        this.denials.set(route, { revision: update.revision, peers: new Set(update.peers) })
        for (const other of [...this.connections])
          if (other.route === route && other.key && update.peers.includes(other.key))
            other.end('revoked')
      }
    }
  }
  async admit(
    connection: Connection,
    hello: { ticket?: Signed; denials?: Signed; mailbox?: string; proof?: Signed }
  ) {
    if (!hello.ticket) {
      const mailbox = hello.mailbox && this.mailboxes.get(hello.mailbox)
      // The same answer for an unknown, used up and expired mailbox gives a guesser nothing.
      if (!mailbox || hello.proof || hello.denials) throw new AccessFault('unavailable')
      connection.role = 'candidate'
      connection.mailbox = hello.mailbox
      connection.expiresAt = this.now() + limits.invitationMs
    } else {
      const ticket = await this.ticket(connection, hello.ticket)
      const proof = await open('relay-proof', hello.proof, ticket.peer)
      if (
        proof.nonce !== connection.nonce ||
        proof.binding !== ticket.route ||
        !this.names.includes(proof.relay)
      )
        throw new AccessFault('unauthorized')
      await this.deny(ticket.route, ticket.role === 'device' ? undefined : hello.denials)
      if (this.denials.get(ticket.route)?.peers.has(ticket.peer)) throw new AccessFault('revoked')
      if (connection.gone) return
      connection.role = ticket.role
      connection.key = ticket.peer
      connection.route = ticket.route
      connection.expiresAt = ticket.expiresAt
      if (ticket.role === 'device') {
        const same = [...this.connections].filter(
          (c) => c.role === 'device' && c.key === ticket.peer
        )
        // A phone that lost its signal leaves dead sockets behind. The newest ones are the real ones.
        if (same.length > budget.devicePerKey) same[0].end('replaced')
      } else {
        let members = this.routes.get(ticket.route)
        if (!members) this.routes.set(ticket.route, (members = new Map()))
        if (members.size >= limits.nodes + 2 && !members.has(ticket.peer))
          throw new AccessFault('limit')
        // A process that came back replaces the half-open socket it left behind. In this order, so
        // that the route and its denials are never without a host in between.
        const before = members.get(ticket.peer)
        members.set(ticket.peer, connection)
        before?.end('replaced')
      }
      if (hello.mailbox) {
        if (
          ticket.role !== 'owner' ||
          this.mailboxes.size >= budget.mailboxes ||
          this.mailboxes.has(hello.mailbox)
        )
          throw new AccessFault('limit')
        connection.mailbox = hello.mailbox
        this.mailboxes.set(hello.mailbox, { host: connection, opened: 0 })
      }
    }
    connection.tell({ t: 'welcome', expiresAt: connection.expiresAt })
  }
  async renew(connection: Connection, value: Signed, denials?: Signed) {
    const ticket = await this.ticket(connection, value)
    if (
      ticket.peer !== connection.key ||
      ticket.role !== connection.role ||
      ticket.route !== connection.route
    )
      throw new AccessFault('unauthorized')
    if (ticket.role !== 'device') await this.deny(ticket.route, denials)
    connection.expiresAt = ticket.expiresAt
  }
  list(connection: Connection, after?: string): PeerInfo[] {
    if (connection.role === 'candidate' || !connection.route) throw new AccessFault('unauthorized')
    return [...(this.routes.get(connection.route)?.values() ?? [])]
      .filter((c) => c !== connection && !c.gone && (after === undefined || c.key! > after))
      .sort((a, b) => (a.key! < b.key! ? -1 : 1))
      .slice(0, limits.peersPerReply)
      .map((c) => ({ peer: c.key!, role: c.role as PeerInfo['role'] }))
  }
  connect(from: Connection, ref: number, peer?: string) {
    const refuse = (reason: string) => from.tell({ t: 'refused', ref, reason })
    let to: Connection | undefined
    if (from.role === 'candidate') {
      const mailbox = this.mailboxes.get(from.mailbox!)
      if (peer !== undefined || !mailbox) return refuse('unavailable')
      if (++mailbox.opened > budget.mailboxCircuits) return refuse('limit')
      to = mailbox.host
    } else {
      to = peer === undefined ? undefined : this.routes.get(from.route!)?.get(peer)
    }
    if (!to || to.gone || to === from) return refuse('offline')
    const own = from.role === 'device' ? budget.deviceCircuits : budget.circuits
    if (from.circuits.size >= own || to.circuits.size >= budget.circuits) return refuse('limit')
    const near = from.attach(to)
    const far = to.attach(from)
    from.circuits.get(near)!.circuit = far
    to.circuits.get(far)!.circuit = near
    this.stats.circuits++
    to.tell({ t: 'incoming', circuit: far, role: from.role! })
    from.tell({ t: 'opened', ref, circuit: near })
  }
  forward(from: Connection, id: number, bytes: Uint8Array) {
    const circuit = from.circuits.get(id)
    // A frame can cross a close on the wire. It has nowhere to go.
    if (!circuit) return
    const { peer } = circuit
    peer.link.send(pack(circuit.circuit, bytes))
    this.stats.forwardedBytes += bytes.length
    const waiting = peer.link.buffered()
    if (waiting > budget.hard) return peer.end('slow')
    if (waiting > budget.high) {
      let entry = this.congested.get(peer)
      if (!entry) this.congested.set(peer, (entry = { since: this.now(), sources: new Set() }))
      entry.sources.add(from)
      from.link.pause(true)
      this.drain ??= setInterval(() => this.relieve(), 25)
    }
  }
  private relieve() {
    for (const [peer, entry] of this.congested) {
      const stuck = this.now() - entry.since > (this.options.wedgeMs ?? budget.wedgeMs)
      if (!peer.gone && !stuck && peer.link.buffered() > budget.low) continue
      this.congested.delete(peer)
      for (const source of entry.sources)
        if (![...this.congested.values()].some((e) => e.sources.has(source)))
          source.link.pause(false)
      if (stuck && !peer.gone && peer.link.buffered() > budget.low) peer.end('slow')
    }
    if (this.congested.size) return
    clearInterval(this.drain)
    this.drain = undefined
  }
  hangUp(from: Connection, id: number, reason: string) {
    const circuit = from.circuits.get(id)
    if (!circuit) return
    from.circuits.delete(id)
    circuit.peer.circuits.delete(circuit.circuit)
    circuit.peer.tell({ t: 'closed', circuit: circuit.circuit, reason })
    this.stats.circuits--
  }
  drop(connection: Connection, reason: string) {
    if (connection.gone) return
    connection.gone = true
    this.count(reason)
    this.connections.delete(connection)
    this.stats.connections = this.connections.size
    const { address } = connection.link
    const used = (this.addresses.get(address) ?? 1) - 1
    if (used) this.addresses.set(address, used)
    else this.addresses.delete(address)
    if (connection.route && connection.key) {
      const members = this.routes.get(connection.route)
      if (members?.get(connection.key) === connection) members.delete(connection.key)
      if (members?.size === 0) {
        this.routes.delete(connection.route)
        this.denials.delete(connection.route)
      }
    }
    if (connection.mailbox && this.mailboxes.get(connection.mailbox)?.host === connection)
      this.mailboxes.delete(connection.mailbox)
    for (const id of [...connection.circuits.keys()]) this.hangUp(connection, id, 'peer')
    connection.link.close(reason)
  }
  private count(reason: string) {
    this.stats.closed[reason] = (this.stats.closed[reason] ?? 0) + 1
  }
  private sweep() {
    const now = this.now()
    for (const connection of [...this.connections]) {
      if (now >= connection.expiresAt) connection.end('expired')
      else if (now - connection.heard > budget.silentMs) connection.end('silent')
      else if (now - connection.heard > budget.pingMs) connection.tell({ t: 'ping' })
    }
  }
  close() {
    clearInterval(this.timer)
    clearInterval(this.drain)
    for (const connection of [...this.connections]) connection.end('shutdown')
  }
}
