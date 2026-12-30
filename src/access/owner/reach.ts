import { randomInt } from 'node:crypto'
import { Fault } from '../../errors'
import {
  luxorAddress,
  moveHome,
  serveHere,
  serveThere,
  tailscaleHere,
  tailscaleThere,
  type Publisher,
  type Tailscale
} from '../address'
import type { Guest } from '../enroll'
import { random } from '../protocol/bytes'
import { limits } from '../protocol/limits'
import { AccessFault } from '../protocol/schema'
import { machine, targetFor, type Candidate, type Found } from './inventory'
import {
  change,
  included,
  pairingsOf,
  phoneAccess,
  read,
  type Address,
  type Exposure,
  type Served,
  type State
} from './state'

// Every workspace is asked side by side. One pass may take this long, whatever any of them does:
// a little more than the provider allows itself for a single address.
const roundMs = 100_000
const portMs = 8000
// At most this many at once, where nothing else orders them.
const together = 6

const letters = 'abcdefghijklmnopqrstuvwxyz0123456789'
const newSlug = () => Array.from(random(26), (byte) => letters[byte % letters.length]).join('')
const same = (a: Exposure, b: Exposure) => JSON.stringify(a) === JSON.stringify(b)

// Why a workspace has no address, when that is a fact and not a failure. Its words go to a person.
export class Missing extends Error {}
const noPort = 'Create it again to open it from your phone.'
const failed = 'Could not give this workspace an address. Run nodia access sync to try again.'
const slow = 'Its address did not appear in time. Run nodia access sync to try again.'
const unasked =
  'Could not ask this workspace for its address. Check that it can be reached, then run nodia access sync.'
type Where = 'machine' | 'here'
const waiting: Record<Exclude<Tailscale['state'], 'ready'>, Record<Where, string>> = {
  missing: {
    machine: 'Its machine has no Tailscale yet. Run nodia pair for the steps to install it.',
    here: 'This computer has no Tailscale, which is how a phone reaches a container here. Install it and sign in, then run nodia access sync.'
  },
  stopped: {
    machine: 'Tailscale on its machine is not running. Start it there, then run nodia access sync.',
    here: 'Tailscale on this computer is not running. Start it, then run nodia access sync.'
  },
  login: {
    machine: 'Tailscale on its machine is not signed in. Run nodia pair for the steps to sign in.',
    here: 'Tailscale on this computer is not signed in. Sign in, then run nodia access sync.'
  },
  consent: {
    machine:
      'Your Tailscale network has not allowed HTTPS addresses yet. Run nodia pair for the steps to allow it.',
    here: 'Your Tailscale network has not allowed HTTPS addresses yet. Allow them in its admin console, then run nodia access sync.'
  }
}
export const notReady = (tailscale: Tailscale, where: Where) =>
  tailscale.state === 'ready' ? undefined : waiting[tailscale.state][where]

function publisher(made: Exposure, beside?: () => Guest): Publisher {
  switch (made.kind) {
    case 'luxor':
      return luxorAddress(made)
    case 'machine':
      // The workspace may be gone by the time its address is taken away. Its machine is not.
      return serveThere(beside?.() ?? machine(made.host), made.port)
    case 'here':
      return serveHere(made.port)
  }
}

// What a runtime is to serve: the address a person set by hand, or else the one made for it.
export function serving(state: State, workspace: string): Served | undefined {
  const origins = state.app ? [state.app] : []
  const manual = state.direct[workspace]
  if (manual) return { ...manual, origins }
  const own = state.addresses?.[workspace]
  if (!own?.url) return
  const { made, listen, url } = own
  const home = homeOf(state)
  const shared = home && made.kind === 'luxor' && state.home?.instance === made.instance
  // A phone that comes in through the shared address proves itself to that name.
  return { listen, url, origins, ...(shared ? { also: [home] } : {}) }
}
// The shared address, while it is known to lead somewhere.
export const homeOf = (state: State) => (state.home?.tried ? undefined : state.home?.url)

// Whether a workspace keeps an address of its own. A relay reaches every workspace by itself, so
// with one configured only what exists already stays, and the workspace a phone is paired through.
function keeps(state: State, workspace: string, existing: boolean) {
  if (!included(state, workspace) || state.direct[workspace]) return false
  if (pairingsOf(state).some((p) => p.workspace === workspace)) return true
  return phoneAccess(state) === 'on' && (existing || !state.relay)
}

function leave(state: State, made: Exposure) {
  const list = (state.leaving ?? []).filter((other) => !same(other, made))
  state.leaving = [...list, made].slice(-limits.rows)
}
// An invitation is over. A server that existed for it alone leaves with it.
export function endPairing(state: State, invitation: string) {
  const over = state.pairings?.find((p) => p.invitation === invitation)
  if (over?.here) leave(state, { kind: 'here', port: over.here })
  state.pairings = state.pairings?.filter((p) => p !== over)
  if (!state.pairings?.length) delete state.pairings
}
// Moves what is no longer wanted to the list of addresses to take away. Only a record changes here.
function retire(state: State, found: Found) {
  const candidates = new Map(found.candidates.map((c) => [c.workspace, c]))
  for (const [workspace, address] of Object.entries(state.addresses ?? {})) {
    const candidate = candidates.get(workspace)
    // A listing that failed says nothing about the machines it would have named.
    const unseen = !candidate && found.partial && address.made.kind === 'luxor'
    const current =
      unseen || (candidate && targetFor(state, candidate).incarnation === address.incarnation)
    if (current && keeps(state, workspace, true)) continue
    leave(state, address.made)
    delete state.addresses![workspace]
  }
  const { home } = state
  const used = Object.values(state.addresses ?? {}).some((a) => a.made.kind === 'luxor')
  if (home && (phoneAccess(state) === 'off' || !used)) {
    forsake(state, home)
    delete state.home
  }
}
// Wherever a move left the shared address: with the machine it was on, or with the one it was
// going to. Taking an address away asks for no port, so any number will do where none is known.
function forsake(state: State, home: NonNullable<State['home']>) {
  for (const instance of new Set([home.instance, home.tried]))
    if (instance) leave(state, { kind: 'luxor', instance, slug: home.slug, port: home.port ?? 1 })
}

// Somebody else may be using the workspace for a moment. That is no answer about its port.
async function patiently<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task()
    } catch (error) {
      if (!(error instanceof Fault && error.code === 'busy') || attempt === 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200))
    }
  }
}
async function reserved(port: (limit?: number) => Promise<number | undefined>) {
  let found: number | undefined
  try {
    found = await patiently(() => port(portMs))
  } catch (error) {
    // Docker lost what it published, and says what brings it back. Anything else is a machine
    // that could not be asked, which says nothing about an address that was there.
    if (error instanceof Error && /nodia resume/.test(error.message))
      throw new Missing(error.message.slice(0, 200))
    throw new AccessFault('unavailable', unasked)
  }
  if (found === undefined) throw new Missing(noPort)
  return found
}
// A port that nothing listens on, picked by the machine itself.
async function freePort(guest: Guest) {
  const script = `node -e 'const s=require("node:net").createServer().listen(0,"127.0.0.1",()=>{console.log("nodia-port "+s.address().port);s.close()})'`
  const line = (await guest.run(script, undefined, 15_000)).trim().split('\n').at(-1) ?? ''
  const port = Number(/^nodia-port (\d{1,5})$/.exec(line)?.[1])
  if (!(port > 0 && port < 65536)) throw new AccessFault('unavailable', failed)
  return port
}

type Plan = { made: Exposure; listen: Address['listen']; beside?: () => Guest }
// Decides what would serve this workspace, without making anything yet. Asking to serve where
// HTTPS is not allowed yet does nothing but say where to allow it, which is what a person who is
// `asked` to do so needs to know. Nobody else is to wait for that.
async function plan(candidate: Candidate, before?: Address, asked = false): Promise<Plan> {
  const { place } = candidate
  switch (place.kind) {
    case 'luxor': {
      const kept =
        before?.made.kind === 'luxor' && before.made.instance === place.instance
          ? before.made
          : undefined
      const made = kept ?? {
        kind: 'luxor' as const,
        instance: place.instance,
        slug: newSlug(),
        port: 20000 + randomInt(10000)
      }
      return { made, listen: { host: '0.0.0.0', port: made.port } }
    }
    case 'machine': {
      // One after the other: two questions about one workspace at once, and one is told to wait.
      let listen: Address['listen']
      if (place.port) listen = { host: '0.0.0.0', port: await reserved(place.port) }
      else {
        const kept =
          before?.made.kind === 'machine' && before.made.host === place.host
            ? before.made.port
            : undefined
        listen = { host: '127.0.0.1', port: kept ?? (await freePort(candidate.guest())) }
      }
      const beside = () => place.beside()
      const tailscale = await patiently(() => tailscaleThere(beside()))
      const absent = notReady(tailscale, 'machine')
      if (absent && !(asked && tailscale.state === 'consent')) throw new Missing(absent)
      return { made: { kind: 'machine', host: place.host, port: listen.port }, listen, beside }
    }
    case 'here': {
      const port = await reserved(place.port)
      const absent = notReady(await tailscaleHere(), 'here')
      if (absent) throw new Missing(absent)
      return { made: { kind: 'here', port }, listen: { host: '0.0.0.0', port } }
    }
  }
}

// Makes the address of one workspace, or finds the one it has. What it needs to be taken away again
// is on disk before anything is asked for. Throws whatever stopped it, and makes nothing where an
// address stopped being wanted meanwhile.
// `asked` is a person going through the steps before a phone is paired: the address is made
// whatever is wanted right now, and the next pass takes it away again if nobody was paired.
export async function expose(candidate: Candidate, asked = false): Promise<string | undefined> {
  const { workspace } = candidate
  const before = read().addresses?.[workspace]
  const { made, listen, beside } = await plan(candidate, before, asked)
  const recorded = await change((s) => {
    if (!asked && !keeps(s, workspace, s.addresses?.[workspace] !== undefined)) return false
    const old = s.addresses?.[workspace]
    if (old && !same(old.made, made)) leave(s, old.made)
    s.addresses = {
      ...s.addresses,
      [workspace]: {
        made,
        incarnation: targetFor(s, candidate).incarnation,
        listen,
        url: old && same(old.made, made) ? old.url : undefined,
        since: old?.since ?? Date.now()
      }
    }
    // The same address was to be taken away a moment ago. Now it is wanted again.
    s.leaving = s.leaving?.filter((other) => !same(other, made))
    return true
  })
  if (!recorded) return
  const { url } = await publisher(made, beside).ensure()
  await change((s) => {
    const kept = s.addresses?.[workspace]
    if (!kept || !same(kept.made, made)) return
    kept.url = url
    delete s.failures[workspace]
  })
  return url
}

const words = (error: unknown) =>
  (error instanceof AccessFault || error instanceof Missing ? error.message : failed).slice(0, 200)
// The same, for a pass over all of them: what went wrong is written down in words, the workspace
// stays as it is, and the next pass tries again.
async function attempt(candidate: Candidate) {
  const { workspace } = candidate
  try {
    await expose(candidate)
  } catch (error) {
    // No answer in time says nothing about an address that was there. A plain no does.
    const gone =
      error instanceof Missing || (error instanceof AccessFault && error.code === 'conflict')
    await change((s) => {
      s.failures[workspace] = words(error)
      if (gone) delete s.addresses?.[workspace]?.url
    })
  }
}

// Runs every lane at once and the tasks of one lane in order, a few lanes at a time.
export async function lanes(work: Map<string, (() => Promise<unknown>)[]>) {
  const queue = [...work.values()]
  await Promise.all(
    Array.from({ length: Math.min(together, queue.length) }, async () => {
      for (let lane; (lane = queue.shift()); ) for (const task of lane) await task()
    })
  )
}
const lane = (made: { kind: string; host?: string }, workspace: string) =>
  // Tailscale on one machine is asked one thing at a time.
  made.kind === 'machine' ? 'machine ' + made.host : made.kind === 'here' ? 'here' : workspace
// Waits for the work, but not longer than this. What is late goes on by itself.
export async function within(ms: number, work: Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), ms)))
  try {
    return await Promise.race([work.catch(() => undefined), late])
  } finally {
    clearTimeout(timer)
  }
}

// Points the shared address at the newest workspace that runs. Asked once for each machine it could
// move to, whatever comes of it, and never again for the machine it is on. The workspace a first
// phone is being paired through has it from the start: its runtime would start again for it a
// moment after the phone came in otherwise.
async function rehome(found: Found) {
  const state = read()
  if (phoneAccess(state) === 'off') return
  // By when it was created, and where no record says so, by when it first had an address.
  const running = new Map(
    found.candidates.flatMap((c) => (c.running ? [[c.workspace, c.createdAt] as const] : []))
  )
  const [newest] = Object.entries(state.addresses ?? {})
    .flatMap(([workspace, a]) =>
      a.made.kind === 'luxor' && a.url && running.has(workspace)
        ? [{ workspace, since: running.get(workspace) ?? a.since, ...a.made }]
        : []
    )
    .sort((a, b) => b.since - a.since || (a.workspace < b.workspace ? -1 : 1))
  const { home } = state
  if (!newest || newest.instance === (home?.tried ?? home?.instance)) return
  const { instance, port } = newest
  const slug = home?.slug ?? newSlug()
  const previous =
    home?.url && home.instance ? { instance: home.instance, url: home.url } : undefined
  await change((s) => void (s.home = { ...s.home, slug, tried: instance }))
  const moved = await moveHome({ instance, slug, port, previous }).then(
    (url) => ({ url }),
    () => undefined
  )
  await change((s) => {
    if (s.home?.slug !== slug || s.home.tried !== instance) return
    // It came back as it was, it had to be taken away, or nobody knows where it is.
    if (moved?.url) s.home = { slug, instance, port, url: moved.url }
    else if (moved) s.home = { slug, port, tried: instance }
  })
}

// Takes away what is on the list, and keeps on it whatever could not be reached.
async function withdraw() {
  const state = read()
  const current = Object.values(state.addresses ?? {})
  const work = new Map<string, (() => Promise<void>)[]>()
  const done: Exposure[] = []
  for (const [index, made] of (state.leaving ?? []).entries()) {
    const task = async () => {
      // An address that is in use again under the same name is not taken from whoever has it now.
      if (!current.some((a) => same(a.made, made)))
        await publisher(made)
          .withdraw()
          .then(() => done.push(made))
          .catch(() => {})
      else done.push(made)
    }
    const key = lane(made, 'luxor ' + index)
    work.set(key, [...(work.get(key) ?? []), task])
  }
  if (!work.size) return
  await within(roundMs, lanes(work))
  await change((s) => {
    s.leaving = s.leaving?.filter((made) => !done.some((gone) => same(gone, made)))
    if (!s.leaving?.length) delete s.leaving
  })
}

// One pass: what is no longer wanted leaves, every running workspace that should have an address
// gets or keeps one, and the shared address follows. `installed` says which runtimes are there.
export async function reach(found: Found, installed: (candidate: Candidate) => boolean) {
  await change((s) => retire(s, found))
  const state = read()
  const work = new Map<string, (() => Promise<void>)[]>()
  const pending = new Set<string>()
  for (const candidate of found.candidates) {
    const { workspace, place } = candidate
    const existing = state.addresses?.[workspace] !== undefined
    if (!candidate.running || !installed(candidate) || !keeps(state, workspace, existing)) continue
    const key = lane(place, workspace)
    pending.add(workspace)
    const task = () => attempt(candidate).finally(() => pending.delete(workspace))
    work.set(key, [...(work.get(key) ?? []), task])
  }
  if (work.size && (await within(roundMs, lanes(work))) === 'late')
    await change((s) => {
      for (const workspace of pending) s.failures[workspace] = slow
    })
  await within(roundMs, rehome(found))
  await withdraw()
}

// Everything Nodia made is to go: for a reset, which forgets what there is to take away.
export async function forget() {
  await change((s) => {
    for (const address of Object.values(s.addresses ?? {})) leave(s, address.made)
    delete s.addresses
    if (s.home) forsake(s, s.home)
    delete s.home
    for (const { invitation } of s.pairings ?? []) endPairing(s, invitation)
  })
  await withdraw()
  return read().leaving ?? []
}

export type Kind = 'own address' | 'Tailscale' | 'relay' | 'manual'
// How a phone gets to this workspace, or would.
export function kindOf(state: State, candidate: Pick<Candidate, 'workspace' | 'provider'>): Kind {
  if (state.direct[candidate.workspace]) return 'manual'
  if (!state.addresses?.[candidate.workspace] && state.relay) return 'relay'
  return candidate.provider === 'luxor' ? 'own address' : 'Tailscale'
}
