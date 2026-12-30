import { connect } from '../protocol/channel'
import type { Pipe } from '../protocol/pipe'
import { connectRelay, type RelayLink } from '../protocol/relay-client'
import { AccessFault } from '../protocol/schema'
import type { Replica } from './replica'

// One round may take this long however many siblings are paused, one sibling this long of it, and
// reaching a sibling's address this long of that.
const roundMs = 15_000
const attemptMs = 5000
const dialMs = 2500
const together = 3

type Opened = { pipe: Pipe; close: () => void }
type Way = { peer: string; open: (signal: AbortSignal) => Promise<Opened> }

const shuffled = <T>(items: T[]) =>
  items
    .map((item) => ({ item, order: Math.random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ item }) => item)

// Fires after `ms`, or as soon as `parent` does. It keeps a timer of its own, because a timeout
// combined through `AbortSignal.any` has been seen never to fire (nodejs/node#57736).
function limit(ms: number, parent: AbortSignal) {
  const control = new AbortController()
  const stop = () => control.abort()
  const timer = setTimeout(stop, ms)
  if (parent.aborted) stop()
  else parent.addEventListener('abort', stop, { once: true })
  return {
    signal: control.signal,
    // Lets go of the timer, and ends whatever was still under way inside.
    end() {
      clearTimeout(timer)
      parent.removeEventListener('abort', stop)
      stop()
    }
  }
}

// Stops waiting when `signal` fires. What arrives after that is handed to `discard`.
async function within<T>(signal: AbortSignal, task: Promise<T>, discard?: (late: T) => void) {
  const gone = Promise.withResolvers<never>()
  const stop = () => gone.reject(new AccessFault('unavailable'))
  if (signal.aborted) stop()
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([task, gone.promise])
  } finally {
    signal.removeEventListener('abort', stop)
    if (signal.aborted) task.then(discard, () => {})
  }
}

// Dials one address of a sibling with this runtime's own tickets, and asks for the sibling there.
// A sibling that has not heard of the newest route yet still takes a ticket for an older one.
async function dial(replica: Replica, url: string, peer: string, signal: AbortSignal) {
  // A sibling that is there answers quickly. One that is paused must not use up the whole attempt.
  const reaching = limit(dialMs, signal)
  let link: RelayLink | undefined
  let refusal: unknown = new AccessFault('unavailable')
  try {
    for (const { ticket, denials } of replica.mine?.routes ?? []) {
      try {
        link = await connectRelay({
          url,
          identity: replica.me,
          ticket,
          denials,
          // Whoever answers there is a sibling, and that may be one that was broken into. Over
          // HTTP a reply is read no further than a relay would send. The platform's WebSocket
          // takes a single message of over a hundred megabytes before it gives up.
          transport: 'http',
          signal: reaching.signal
        })
        break
      } catch (error) {
        refusal = error
        const code = error instanceof AccessFault ? error.code : undefined
        if (code !== 'unauthorized' && code !== 'expired') throw error
      }
    }
  } finally {
    reaching.end()
  }
  if (!link) throw refusal
  const dialled = link
  const close = () => dialled.close()
  // Closing the link is what ends a wait for the circuit.
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    return { pipe: await dialled.open(peer), close }
  } catch (error) {
    close()
    throw error
  } finally {
    signal.removeEventListener('abort', close)
  }
}

// Siblings that a relay says are there come first. The rest are tried at their own addresses.
async function ways(replica: Replica, links: RelayLink[], signal: AbortSignal): Promise<Way[]> {
  const listed = new Map<string, Way>()
  await Promise.all(
    links.map(async (link) => {
      const peers = await within(signal, link.peers()).catch(() => [])
      for (const { peer, role } of peers)
        if (role === 'node' && !listed.has(peer))
          listed.set(peer, {
            peer,
            open: async (signal) => {
              const pipe = await within(signal, link.open(peer), (late) => late.close())
              return { pipe, close: () => pipe.close() }
            }
          })
    })
  )
  const direct = (replica.mine?.siblings ?? [])
    .filter((s) => s.key !== replica.me.key && !listed.has(s.key))
    .map(
      (s): Way => ({
        peer: s.key,
        open: async (signal) => {
          const tries = s.direct.map((url) => dial(replica, url, s.key, signal))
          const first = await Promise.any(tries)
          for (const other of tries)
            other.then(
              (opened) => opened !== first && opened.close(),
              () => {}
            )
          return first
        }
      })
    )
  return [...shuffled([...listed.values()]), ...shuffled(direct)]
}

async function compare(replica: Replica, way: Way, signal: AbortSignal, stored: () => void) {
  const { pipe, close } = await way.open(signal)
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    const channel = await within(
      signal,
      connect(pipe, replica.me, {
        surface: 'runtime',
        audience: way.peer,
        network: replica.saved.network
      })
    )
    const theirs = await channel.call('directory.version', {})
    const ours = replica.version
    if (theirs.epoch !== ours.epoch) return
    if (theirs.revision > ours.revision) {
      const { snapshot } = await channel.call('directory.fetch', { have: ours })
      if (snapshot && (await replica.store(snapshot))) stored()
    } else if (theirs.revision < ours.revision)
      await channel.call('directory.publish', { snapshot: replica.share()! })
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}

// Compares revisions with at most three siblings that answer, side by side, and lets go of each one.
// Nobody stays connected for this. A sibling that is paused costs one of the three a few seconds.
export async function compareWithSiblings(
  replica: Replica,
  links: RelayLink[],
  cancel: AbortSignal,
  stored: () => void
) {
  if (!replica.current || replica.retired) return
  const round = limit(roundMs, cancel)
  try {
    const listing = limit(attemptMs, round.signal)
    const queue = await ways(replica, links, listing.signal).finally(() => listing.end())
    await Promise.all(
      Array.from({ length: together }, async () => {
        while (queue.length && !round.signal.aborted) {
          const way = queue.shift()!
          const attempt = limit(attemptMs, round.signal)
          try {
            await compare(replica, way, attempt.signal, stored)
            return
          } catch {
            /* The next one may answer. */
          } finally {
            // Also ends whatever was still dialling another address of the same sibling.
            attempt.end()
          }
        }
      })
    )
  } finally {
    round.end()
  }
}
