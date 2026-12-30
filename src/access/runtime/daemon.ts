import { chmodSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { accept } from '../protocol/channel'
import { limits } from '../protocol/limits'
import type { Pipe } from '../protocol/pipe'
import { AccessFault, relayed, snapshot } from '../protocol/schema'
import { startRelay, type Relay } from '../relay/server'
import { ActivityReporter, activityIntervals } from './activity'
import { Links, ticketOf } from '../local/links'
import { LocalPeer } from '../local/peer'
import { Replica } from './replica'
import { attachUntil, Session } from './session'
import { compareWithSiblings } from './siblings'
import { directory, fingerprint, load, software, takeLock } from './store'
import { Terminals } from './terminals'

export const exits = { done: 0, retired: 78, busy: 79 }
const pulseMs = 2000
const suspendedMs = 20_000
const sweepMs = 30_000
const repairMs = 15 * 60_000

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
  const ending = Promise.withResolvers<number>()
  let direct: Relay | undefined

  const links = new Links(replica.me, serve, () => void reconcile())
  const activity = new ActivityReporter(
    dir,
    replica,
    terminals,
    () => links.live(),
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
    links.reconnect('suspended')
    for (const session of [...sessions]) session.channel?.close('suspended')
    // What was published during the pause is asked for now, not at the next repair.
    void reconcile()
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

  // A message that waits in a terminal for its agent is withdrawn when whoever sent it may no longer
  // attach, connected or not. So every host is told until when each key may.
  async function tellHosts() {
    const keys = [saved.owner, ...(replica.current?.manifest.devices ?? []).map((d) => d.key)]
    const may = Object.fromEntries(keys.map((key) => [key, attachUntil(replica, key)]))
    const hosts = readdirSync('t').filter((name) => name.endsWith('.sock'))
    await Promise.all(
      hosts.map(async (name) => {
        const peer = await terminals.open('tm-' + name.slice(0, 16)).catch(() => undefined)
        peer?.send({ do: 'chat.access', may })
        peer?.close()
      })
    )
  }

  function changed() {
    void tellHosts().catch(() => {})
    if (replica.retired) {
      for (const session of [...sessions]) session.recheck()
      // Whoever brought this news still has to hear that it was stored.
      setTimeout(() => replica.retired && ending.resolve(exits.retired), 1000)
      return
    }
    for (const session of [...sessions]) {
      session.recheck()
      session.channel?.emit({ event: 'directory.version', version: replica.version })
    }
    dial()
    void reconcile(true)
  }

  function dial() {
    const given = replica.mine?.routes ?? []
    // On every route, so that its own server knows each one's denials and a phone that still holds
    // a ticket for an older one finds this runtime there.
    const own = direct
      ? given.map((r) => ({ ...r, relay: `http://127.0.0.1:${direct!.port}/` }))
      : []
    links.set([...relayed(given), ...own])
  }

  // One round at a time. A newer revision does not wait behind a sibling that is not answering: it
  // ends the round in progress and starts the next.
  let round: AbortController | undefined
  let again = false
  let stopping = false
  async function reconcile(urgent = false) {
    if (stopping) return
    if (round) {
      again = true
      if (urgent) round.abort()
      return
    }
    try {
      do {
        again = false
        round = new AbortController()
        await compareWithSiblings(replica, links.live(), round.signal, changed).catch(() => {})
      } while (again && !stopping)
    } finally {
      round = undefined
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
            connected: links.live().length,
            routes: links.total,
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
    const { listen, origins, url, also = [] } = saved.direct
    direct = await startRelay({
      ...listen,
      origins: origins.map((o) => new URL(o).origin),
      // Its public addresses, and the loopback one that this runtime itself uses.
      names: [...[url, ...also].map((u) => new URL(u).host), `127.0.0.1:${listen.port}`],
      only: {
        host: replica.me.key,
        owner: saved.owner,
        routes: () =>
          (replica.mine?.routes ?? [])
            .map(ticketOf)
            .filter((ticket) => ticket.expiresAt > Date.now())
            .map((ticket) => ticket.route)
      }
    })
  }
  // It may have been started to be given a directory that includes it again.
  if (replica.retired && replica.current)
    setTimeout(() => replica.retired && ending.resolve(exits.retired), 30_000)
  else {
    dial()
    // What was decided while this process was away holds for the messages that waited meanwhile.
    void tellHosts().catch(() => {})
    // Siblings may be reachable at addresses of their own before, or without, any relay.
    void reconcile()
  }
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
        void tellHosts().catch(() => {})
      },
      Math.min(sweepMs, limits.attachLeaseMs)
    ),
    setInterval(() => void reconcile(), repairMs * (0.75 + Math.random() / 2))
  ]
  process.once('SIGTERM', () => ending.resolve(exits.done))
  process.once('SIGINT', () => ending.resolve(exits.done))
  const code = await ending.promise
  for (const timer of timers) clearInterval(timer)
  stopping = true
  round?.abort()
  activity.close()
  for (const session of [...sessions]) session.channel?.close('stopping')
  links.close()
  control.close()
  // Whatever a visitor still holds open must not keep this process, and its lock, from going.
  await Promise.race([direct?.close(), new Promise((resolve) => setTimeout(resolve, 2000))])
  rmSync('control.sock', { force: true })
  rmSync(join(dir, 'daemon.pid'), { force: true })
  return code
}
