import { Fault } from '../../errors'
import { endPairing } from './reach'
import { abandoned, type Device, type State } from './state'

// What an invitation writes when its phone is let in, and how all of it is taken back. The phone
// counts as a member from the moment it is written, because the directory that is signed for it
// has to name it. So everything that letting it in changed is written with it, and stays on the
// invitation until the approval is complete. Found there afterwards, it says that the phone never
// came in.
//
// One phone is let in at a time. What an approval finds is therefore never something that another
// one may still take back, and what it takes back is never something another one was built on.

const of = (state: State, invitation: string) =>
  state.pairings?.find((p) => p.invitation === invitation)

// Why a phone that was being let in is not a member after all, in words for the person.
export class Refused extends Fault {
  constructor(message: string) {
    super('access', message)
  }
}
const revokedMeanwhile =
  'That phone was revoked while it was being let in, so it is not paired. Start pairing again if that was a mistake.'
const endedMeanwhile =
  'This invitation was ended while the phone was being let in, so the phone is not paired. Start pairing again.'

export function admit(
  state: State,
  by: {
    invitation: string
    device: Device
    include: 'all' | 'selected'
    selected: string[]
    relay?: string
  }
) {
  const mine = of(state, by.invitation)
  if (!mine || mine.approving) throw new Fault('invitation')
  const gone = abandoned(state)
  for (const other of state.pairings ?? []) {
    if (other === mine || !other.approving) continue
    // Another phone is being let in right now. Whoever asked for this one waits for that.
    if (!gone.includes(other)) throw new Fault('busy')
    // Or it was, and the process that did it is gone: that phone never came in.
    takeBack(state, other.invitation)
  }
  const { device } = by
  const added = [...new Set(by.selected)].filter((w) => !state.selected.includes(w))
  // The runtime that was set up for meeting becomes a reader of the directory with this phone,
  // unless one is there for that workspace already.
  const { workspace, meeting } = mine
  const joins = workspace && meeting && !state.nodes.some((n) => n.workspace === workspace)
  mine.approving = {
    device: device.key,
    replaced: state.devices.find((d) => d.key === device.key),
    enabled: state.enabled ? undefined : true,
    include: by.include === 'all' && state.include !== 'all' ? true : undefined,
    selected: added,
    relay: by.relay && by.relay !== state.relay ? { was: state.relay } : undefined,
    node: joins ? meeting.key : undefined
  }
  state.enabled = true
  if (by.include === 'all') state.include = 'all'
  state.selected = [...state.selected, ...added]
  if (by.relay) state.relay = by.relay
  state.devices = [...state.devices.filter((d) => d.key !== device.key), device]
  state.unanswered = state.unanswered?.filter((key) => key !== device.key)
  if (joins) state.nodes = [...state.nodes, { workspace, ...meeting, acknowledged: 0 }]
}

// The approval is complete. From now on the phone decides what is kept, not its invitation. It
// says so only if that is still true: an invitation that was ended meanwhile lets nobody in, and
// neither does one whose phone was revoked while it came in.
export function complete(state: State, invitation: string) {
  const mine = of(state, invitation)
  const begun = mine?.approving
  if (!mine || !begun) throw new Refused(endedMeanwhile)
  if (!state.devices.some((d) => d.key === begun.device)) throw new Refused(revokedMeanwhile)
  delete mine.approving
  delete mine.workspace
  delete mine.meeting
  mine.paired = true
  // Until the phone and the person have their answer.
  mine.phone = begun.device
}

// Both have their answer.
export function answered(state: State, invitation: string) {
  const mine = of(state, invitation)
  if (mine) delete mine.phone
}

// The phone never came in. Everything that letting it in changed is changed back, as far as it
// is still the way this approval left it.
export function takeBack(state: State, invitation: string) {
  const mine = of(state, invitation)
  const begun = mine?.approving
  if (!mine || !begun) return
  // A phone that was revoked since is gone, and so is the record it had before: what a person
  // took away is never brought back.
  if (state.devices.some((d) => d.key === begun.device)) {
    state.devices = state.devices.filter((d) => d.key !== begun.device)
    if (begun.replaced) state.devices.push(begun.replaced)
  }
  if (begun.include) state.include = 'selected'
  state.selected = state.selected.filter((w) => !begun.selected.includes(w))
  if (begun.relay?.was) state.relay = begun.relay.was
  else if (begun.relay) delete state.relay
  if (begun.node) state.nodes = state.nodes.filter((n) => n.key !== begun.node)
  if (begun.enabled && !state.devices.length) state.enabled = false
  delete mine.approving
}

// A person decided about these workspaces themselves. No approval changes that back.
export function decided(state: State, workspaces: string[]) {
  for (const { approving } of state.pairings ?? [])
    if (approving) approving.selected = approving.selected.filter((w) => !workspaces.includes(w))
}

// An invitation is over, whichever way. A phone that was half let in is taken back, and a runtime
// that was set up for meeting alone is written down as one to take away. A phone that was let in
// while nobody lived to tell it is written down too, for a person to hear of.
export function finish(state: State, invitation: string) {
  const over = of(state, invitation)
  if (!over) return
  takeBack(state, invitation)
  if (over.workspace && !over.paired)
    state.strays = [...new Set([...(state.strays ?? []), over.workspace])].slice(-256)
  if (over.phone && state.devices.some((d) => d.key === over.phone))
    state.unanswered = [...new Set([...(state.unanswered ?? []), over.phone])].slice(-16)
  endPairing(state, invitation)
}
