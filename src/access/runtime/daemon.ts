import { chmodSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { accept, connect, type Channel } from '../protocol/channel'
import { limits, retryDelay } from '../protocol/limits'
import type { Pipe } from '../protocol/pipe'
import { connectRelay, type RelayLink } from '../protocol/relay-client'
import { AccessFault, snapshot, type Route } from '../protocol/schema'
import { startRelay, type Relay } from '../relay/server'
import { ActivityReporter, activityIntervals } from './activity'
import { LocalPeer } from '../local/peer'
import { Replica } from './replica'
import { Session } from './session'
import { directory, fingerprint, load, software, takeLock } from './store'
import { Terminals } from './terminals'

export const exits = { done: 0, retired: 78, busy: 79 }
const pulseMs = 2000
const suspendedMs = 20_000
const sweepMs = 30_000
const repairMs = 15 * 60_000

type Dialled = { route: Route; link?: RelayLink; attempt: number; stopped: boolean }

export async function runDaemon(workspace: string, program: string) {
  const dir = directory(workspace)
  process.chdir(dir)
  if (!takeLock('daemon.pid')) return exits.busy
  const saved = load(workspace)
  if (saved.fingerprint !== fingerprint()) {
    // A copy of this machine must not speak for the original.
    console.error('This is not the workspace that was enrolled. Run nodia access enroll.')
    return exits.retired
  }
  const replica = await Replica.open(dir, saved)
  const terminals = new Terminals(dir, saved.cwd, program)
  const sessions = new Set<Session>()
  const routes = new Map<string, Dialled>()
  const ending = Promise.withResolvers<number>()
  let direct: Relay | undefined

  const live = () => [...routes.values()].find((d) => d.link)?.link
  const activity = new ActivityReporter(
    dir,
    replica,
    terminals,
    live,
    process.env.NODIA_TEST_INTERVAL_MS
      ? {
          input: Number(process.env.NODIA_TEST_INTERVAL_MS),
          working: Number(process.env.NODIA_TEST_INTERVAL_MS)
        }
      : activityIntervals
  )

  // Notices a pause of the whole machine, whichever clock kept running during it.
  let wall = Date.now()
  let steady = performance.now()
  function pulse() {
    const elapsed = Math.max(Date.now() - wall, performance.now() - steady)
    wall = Date.now()
    steady = performance.now()
    if (elapsed < suspendedMs) return false
    // Sockets, grants and queued input from before the pause are not to be trusted now.
    for (const dialled of routes.values()) dialled.link?.close('suspended')
    for (const session of [...sessions]) session.channel?.close('suspended')
    return true
  }
  function fresh() {
    if (pulse()) throw new AccessFault('unavailable', 'This workspace just woke up')
  }

  function serve(pipe: Pipe) {
    let session: Session | undefined
    void accept<'runtime'>(pipe, replica.me, (key, hello) => {
      session = new Session(replica, terminals, key, fresh, changed)
      return session.accept(hello)
    }).then(
      (channel) => {
        session!.channel = channel
        sessions.add(session!)
        void channel.closed.then(() => {
          sessions.delete(session!)
          session!.detachAll()
        })
        // The directory may have changed while this peer was connecting.
        session!.recheck()
      },
      () => {}
    )
  }

  function changed() {
    if (replica.retired) return ending.resolve(exits.retired)
    for (const session of [...sessions]) {
      session.recheck()
      session.channel?.emit({ event: 'directory.version', version: replica.version })
    }
    dial()
    void reconcile()
  }

  function dial() {
    const wanted = new Map((replica.mine?.routes ?? []).map((r) => [r.relay + routeOf(r), r]))
    if (direct && replica.mine?.routes[0]) {
      const { ticket, denials } = replica.mine.routes[0]
      const relay = `http://127.0.0.1:${direct.port}/`
      wanted.set('direct', { relay, ticket, denials })
    }
    for (const [id, dialled] of routes)
      if (!wanted.has(id)) {
        dialled.stopped = true
        dialled.link?.close()
        routes.delete(id)
      }
    for (const [id, route] of wanted) {
      const existing = routes.get(id)
      if (!existing) {
        const dialled: Dialled = { route, attempt: 0, stopped: false }
        routes.set(id, dialled)
        void keep(dialled)
      } else if (
        existing.route.ticket.body !== route.ticket.body ||
        existing.route.denials?.body !== route.denials?.body
      ) {
        existing.route = route
        existing.link?.renew(route.ticket, route.denials)
      }
    }
  }
  async function keep(dialled: Dialled) {
    while (!dialled.stopped) {
      try {
        const { relay, ticket, denials } = dialled.route
        const link = await connectRelay({
          url: relay,
          identity: replica.me,
          ticket,
          denials,
          incoming: serve
        })
        const closed = Promise.withResolvers<void>()
        link.onclose = () => closed.resolve()
        if (dialled.stopped || link.reason !== undefined) link.close()
        else {
          dialled.link = link
          dialled.attempt = 0
          void reconcile()
          await closed.promise
        }
        dialled.link = undefined
      } catch {
        dialled.attempt++
      }
      if (!dialled.stopped) await pause(retryDelay(dialled.attempt))
    }
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  // Compares revisions with a few siblings and lets go again. Nobody stays connected for this.
  let reconciling = false
  let again = false
  async function reconcile() {
    if (reconciling) return void (again = true)
    reconciling = true
    try {
      do {
        again = false
        for (const { link } of routes.values()) {
          if (!link || !replica.current) continue
          const nodes = (await link.peers().catch(() => [])).filter((p) => p.role === 'node')
          const chosen = nodes
            .map((p) => ({ p, order: Math.random() }))
            .sort((a, b) => a.order - b.order)
            .slice(0, 3)
          for (const { p } of chosen)
            if (await compare(link, p.peer).catch(() => false)) again = true
        }
      } while (again)
    } finally {
      reconciling = false
    }
  }
  async function compare(link: RelayLink, peer: string) {
    const channel: Channel<'runtime'> = await connect(await link.open(peer), replica.me, {
      surface: 'runtime',
      audience: peer,
      network: saved.network
    })
    try {
      const theirs = await channel.call('directory.version', {})
      const ours = replica.version
      if (theirs.epoch !== ours.epoch) return false
      if (theirs.revision > ours.revision) {
        const { snapshot: found } = await channel.call('directory.fetch', { have: ours })
        if (found && (await replica.store(found))) {
          changed()
          return true
        }
      } else if (theirs.revision < ours.revision)
        await channel.call('directory.publish', { snapshot: replica.share()! })
      return false
    } finally {
      channel.close()
    }
  }

  // The installer and the local commands talk to the running process here.
  const control = createServer((socket) => {
    const peer = new LocalPeer(socket)
    peer.onmessage = async (message) => {
      const reply = (body: object) => peer.send({ ...body, re: message.id })
      try {
        if (message.do === 'apply') {
          if (await replica.store(snapshot.parse(message.snapshot))) changed()
          reply({ version: replica.version })
        } else if (message.do === 'status') {
          reply({
            node: replica.me.key,
            target: saved.target,
            software,
            version: replica.current && replica.version,
            connected: [...routes.values()].filter((d) => d.link).length,
            routes: routes.size,
            sessions: sessions.size
          })
        } else if (message.do === 'stop') {
          reply({})
          ending.resolve(exits.done)
        }
      } catch (error) {
        reply({
          error: error instanceof AccessFault ? error.code : 'invalid',
          reason: error instanceof AccessFault ? error.message : 'Unsupported request'
        })
      }
    }
  })
  rmSync('control.sock', { force: true })
  await new Promise<void>((resolve, reject) => {
    control.once('error', reject)
    control.listen('control.sock', resolve)
  })
  chmodSync('control.sock', 0o600)

  if (saved.direct) {
    const { listen, origins } = saved.direct
    direct = await startRelay({
      ...listen,
      origins: origins.map((o) => new URL(o).origin),
      only: {
        host: replica.me.key,
        route: () => replica.mine?.routes[0] && routeOf(replica.mine.routes[0])
      }
    })
  }
  if (replica.retired && replica.current) ending.resolve(exits.retired)
  else dial()
  const timers = [
    setInterval(
      () => {
        pulse()
        void activity.tick()
      },
      Math.min(pulseMs, Number(process.env.NODIA_TEST_INTERVAL_MS ?? pulseMs))
    ),
    setInterval(
      () => {
        for (const session of [...sessions]) session.recheck()
      },
      Math.min(sweepMs, limits.attachLeaseMs)
    ),
    setInterval(() => void reconcile(), repairMs * (0.75 + Math.random() / 2))
  ]
  process.once('SIGTERM', () => ending.resolve(exits.done))
  process.once('SIGINT', () => ending.resolve(exits.done))
  const code = await ending.promise
  for (const timer of timers) clearInterval(timer)
  activity.close()
  for (const session of [...sessions]) session.channel?.close('stopping')
  for (const dialled of routes.values()) {
    dialled.stopped = true
    dialled.link?.close()
  }
  control.close()
  await direct?.close()
  rmSync('control.sock', { force: true })
  rmSync(join(dir, 'daemon.pid'), { force: true })
  return code
}
const routeOf = (route: Route) => (JSON.parse(route.ticket.body) as { route: string }).route
