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
  // Who is connecting, as far as that can be known. Behind a proxy it is only a hint.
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
  // An embedded server sits behind somebody's proxy, where every visitor may share one address. There
  // the connections that have proven nothing wait in a small pool of their own, and not for long.
  unproven: 64,
  proveMs: 3000,
  circuits: 128,
  // One phone cannot use up what a workspace can carry.
  deviceCircuits: 16,
  devicePerKey: 4,
  mailboxes: 256,
  // Held at an embedded server for the owner's computer while it pairs a phone.
  lodged: 2,
  mailboxCircuits: 12,
  mailboxCandidates: 8,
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
  // An embedded relay serves one host, so it can never proxy for a sibling, on the routes that host
  // is on now. After a revocation those are several: phones that were away still hold a ticket for
  // an older one. `owner` is the network's owner key, whose pass lets a pairing mailbox in on a
  // route of its own.
  only?: { routes: () => string[]; host: string; owner: string }
}

export class Connection {
  role?: Role
  key?: string
  // Unset for a candidate and for a mailbox that came with a pass. Neither is on a route here.
  route?: string
  mailbox?: string
  // Registered among the hosts of its route, where others can find it and open a circuit to it.
  hosting = false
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
  // Oldest first. Only an embedded relay keeps these apart.
  private unproven = new Set<Connection>()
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
    const embedded = this.options.only !== undefined
    // Strangers who all look like one address must not use up what admitted peers need, so an
    // embedded relay counts its admitted peers alone and limits nobody by address.
    const full = embedded
      ? this.connections.size - this.unproven.size >= budget.connections
      : this.connections.size >= budget.connections || used >= budget.perAddress
    if (full) {
      this.count('busy')
      link.close('busy')
      return
    }
    if (this.unproven.size >= budget.unproven) this.crowding().end('busy')
    this.addresses.set(link.address, used + 1)
    const connection = new Connection(this, link)
    this.connections.add(connection)
    if (embedded) this.unproven.add(connection)
    this.stats.connections = this.connections.size
    const timer = setTimeout(
      () => {
        if (!connection.role) connection.end('silent')
      },
      embedded ? budget.proveMs : budget.helloMs
    )
    timer.unref?.()
    return connection
  }
  // Who makes room in a full pool. An address that holds more than half of it gives up its oldest
  // connection. Otherwise the oldest of all goes, as it does when nothing tells visitors apart: a
  // smaller share must single nobody out, or a stranger could aim it at the address of a phone.
  private crowding(): Connection {
    const held = new Map<string, number>()
    for (const { link } of this.unproven) held.set(link.address, (held.get(link.address) ?? 0) + 1)
    for (const waiting of this.unproven)
      if (held.get(waiting.link.address)! > this.unproven.size / 2) return waiting
    return this.unproven.values().next().value!
  }

  // `lodging` is a ticket that came with the owner's pass. Only that may name a foreign route.
  private async ticket(connection: Connection, value: Signed, lodging = false) {
    const ticket = await open('route-ticket', value)
    if ((await routeId(ticket.signer)) !== ticket.route) throw new AccessFault('unauthorized')
    if (ticket.expiresAt <= this.now()) throw new AccessFault('expired')
    if (connection.link.browser && ticket.role !== 'device') throw new AccessFault('unauthorized')
    const only = this.options.only
    if (
      only &&
      !lodging &&
      (!only.routes().includes(ticket.route) ||
        (ticket.role === 'authority' && ticket.peer !== only.host))
    )
      throw new AccessFault('unauthorized')
    return ticket
  }
  // The owner's computer holds a pairing mailbox here, on a route that no member of the network can
  // list. It is on no route of this relay, so it can be reached through its mailbox and nothing else.
  private lodge(
    connection: Connection,
    ticket: Bodies['route-ticket'],
    pass: Bodies['mailbox-pass'],
    mailbox?: string
  ) {
    if (
      ticket.role !== 'owner' ||
      pass.route !== ticket.route ||
      pass.peer !== ticket.peer ||
      pass.mailbox !== mailbox
    )
      throw new AccessFault('unauthorized')
    if (pass.expiresAt <= this.now()) throw new AccessFault('expired')
    const before = this.mailboxes.get(pass.mailbox)
    if (before && (before.host.route !== undefined || before.host.key !== ticket.peer))
      throw new AccessFault('limit')
    // The same computer coming back replaces the socket it left behind. What candidates have used
    // up of that mailbox stays used up.
    before?.host.end('replaced')
    const lodged = [...this.mailboxes.values()].filter((m) => m.host.route === undefined)
    if (lodged.length >= budget.lodged) throw new AccessFault('limit')
    connection.role = 'owner'
    connection.key = ticket.peer
    connection.mailbox = pass.mailbox
    connection.expiresAt = Math.min(ticket.expiresAt, pass.expiresAt)
    this.mailboxes.set(pass.mailbox, { host: connection, opened: before?.opened ?? 0 })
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
    hello: { ticket?: Signed; denials?: Signed; mailbox?: string; pass?: Signed; proof?: Signed }
  ) {
    const only = this.options.only
    if (!hello.ticket) {
      const mailbox = hello.mailbox && this.mailboxes.get(hello.mailbox)
      // The same answer for an unknown, used up and expired mailbox gives a guesser nothing.
      if (!mailbox || hello.proof || hello.denials) throw new AccessFault('unavailable')
      // Nothing else limits how many may wait at an embedded relay. Whoever is already waiting
      // stays: the phone that is being approved must not lose its place to a later arrival.
      const waiting = (c: Connection) => c.role === 'candidate' && c.mailbox === hello.mailbox
      if (only && [...this.connections].filter(waiting).length >= budget.mailboxCandidates)
        throw new AccessFault('unavailable')
      connection.role = 'candidate'
      connection.mailbox = hello.mailbox
      // A candidate has nobody to talk to once its host's time is up.
      connection.expiresAt = Math.min(this.now() + limits.invitationMs, mailbox.host.expiresAt)
    } else {
      // A standalone relay serves any route, so a pass means nothing to it.
      const pass =
        only && hello.pass ? await open('mailbox-pass', hello.pass, only.owner) : undefined
      const ticket = await this.ticket(connection, hello.ticket, pass !== undefined)
      const proof = await open('relay-proof', hello.proof, ticket.peer)
      if (
        proof.nonce !== connection.nonce ||
        proof.binding !== ticket.route ||
        !this.names.includes(proof.relay)
      )
        throw new AccessFault('unauthorized')
      if (pass) {
        if (connection.gone) return
        this.lodge(connection, ticket, pass, hello.mailbox)
        this.unproven.delete(connection)
        return connection.tell({ t: 'welcome', expiresAt: connection.expiresAt })
      }
      await this.deny(ticket.route, ticket.role === 'device' ? undefined : hello.denials)
      if (this.denials.get(ticket.route)?.peers.has(ticket.peer)) throw new AccessFault('revoked')
      if (connection.gone) return
      connection.role = ticket.role
      connection.key = ticket.peer
      connection.route = ticket.route
      connection.expiresAt = ticket.expiresAt
      // A sibling may call the one runtime that an embedded relay serves. It is never a host there.
      connection.hosting =
        ticket.role !== 'device' && !(only && ticket.role === 'node' && ticket.peer !== only.host)
      if (!connection.hosting) {
        const same = [...this.connections].filter(
          (c) => !c.hosting && c.role === ticket.role && c.key === ticket.peer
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
        // An embedded relay holds a mailbox on the owner's pass, and in no other way.
        if (
          only ||
          ticket.role !== 'owner' ||
          this.mailboxes.size >= budget.mailboxes ||
          this.mailboxes.has(hello.mailbox)
        )
          throw new AccessFault('limit')
        connection.mailbox = hello.mailbox
        this.mailboxes.set(hello.mailbox, { host: connection, opened: 0 })
      }
    }
    this.unproven.delete(connection)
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
    } else if (peer !== undefined && from.route !== undefined) {
      to = this.routes.get(from.route)?.get(peer)
    }
    if (!to || to.gone || to === from) return refuse('offline')
    const own = from.hosting ? budget.circuits : budget.deviceCircuits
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
    this.unproven.delete(connection)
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
    const served = this.options.only?.routes()
    for (const connection of [...this.connections]) {
      if (now >= connection.expiresAt) connection.end('expired')
      // Nobody is left to reach on a route that the host is no longer on.
      else if (served && connection.route && !served.includes(connection.route))
        connection.end('expired')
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
