import { Fault } from '../../errors'
import { tailscaleHere, tailscaleThere, type Tailscale } from '../address'
import type { Candidate, Found } from './inventory'
import { notReady, patiently } from './reach'

// Where a phone and this computer find each other while they are being paired.
export type Meeting =
  | { kind: 'relay'; url: string }
  // At the address of a running workspace, whose runtime holds the mailbox for a while.
  | { kind: 'workspace'; candidate: Candidate }
  // At a server on this computer that exists for one invitation.
  | { kind: 'here' }

export type Wish = {
  // Named for this pairing alone.
  relay?: string
  // The one a person configured before.
  configured?: string
  // A workspace by its name or ID.
  via?: string
  // Whether the phone that is being paired would see this workspace.
  shown: (workspace: string) => boolean
}

// Not knowing is not ready: nobody is paired through a machine that did not answer.
const ready = (reading: Promise<Tailscale>) =>
  reading.then(
    (tailscale) => tailscale,
    (): Tailscale => ({ state: 'stopped' })
  )
const there = (candidate: Candidate, stop?: AbortSignal) => {
  const { place } = candidate
  return place.kind === 'machine'
    ? ready(patiently(() => tailscaleThere(place.beside(stop))))
    : Promise.resolve<Tailscale>({ state: 'missing' })
}

async function through(candidate: Candidate, shown: Wish['shown']): Promise<Meeting> {
  if (!candidate.running)
    throw new Fault('access', 'Start that workspace first. Pairing goes through it.')
  if (!shown(candidate.workspace))
    throw new Fault('access', 'That workspace is not among the ones this phone will see.')
  if (candidate.place.kind === 'luxor') return { kind: 'workspace', candidate }
  const where = candidate.place.kind
  const missing = notReady(
    await (where === 'here' ? ready(tailscaleHere()) : there(candidate)),
    where
  )
  if (missing) throw new Fault('access', missing)
  // A container here is reached through this computer, so this computer is where they meet.
  return where === 'here' ? { kind: 'here' } : { kind: 'workspace', candidate }
}

// A relay somebody set up comes first, then a workspace that has an address without any help, then
// one whose machine can serve it, then this computer. Nothing is made here: every reading is a look.
export async function choose(found: Found, wish: Wish): Promise<Meeting> {
  if (wish.relay) return { kind: 'relay', url: wish.relay }
  if (wish.via !== undefined) {
    const named = found.candidates.filter((c) => c.workspace === wish.via || c.label === wish.via)
    if (named.length !== 1)
      throw new Fault(
        'access',
        named.length
          ? 'More than one workspace has that name. Pass its ID from nodia access status.'
          : 'No workspace has that name. Run nodia access status for the ones there are.'
      )
    return through(named[0], wish.shown)
  }
  if (wish.configured) return { kind: 'relay', url: wish.configured }
  const running = found.candidates.filter((c) => c.running && wish.shown(c.workspace))
  // The newest of them: the shared address leads there anyway, so it never has to move for this.
  const [own] = running
    .filter((c) => c.place.kind === 'luxor')
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  if (own) return { kind: 'workspace', candidate: own }
  // Every machine is asked at once, each once however many workspaces it holds, and the first
  // that is ready will do. The others are not waited for: one that does not answer would keep a
  // person waiting for a machine that has nothing to do with where they pair.
  const machines = new Map<string, Candidate>()
  for (const candidate of running)
    if (candidate.place.kind === 'machine' && !machines.has(candidate.place.host))
      machines.set(candidate.place.host, candidate)
  const others = new AbortController()
  const reachable = await Promise.any(
    [...machines.values()].map(async (candidate) => {
      if ((await there(candidate, others.signal)).state !== 'ready') throw new Error('not ready')
      return candidate
    })
  ).catch(() => undefined)
  others.abort()
  if (reachable) return { kind: 'workspace', candidate: reachable }
  if ((await ready(tailscaleHere())).state === 'ready') return { kind: 'here' }
  throw new Fault('needs_workspace')
}
