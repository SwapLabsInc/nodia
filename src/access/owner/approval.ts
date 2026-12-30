import { Fault } from '../../errors'
import { endPairing } from './reach'
import type { Device, State } from './state'

// What an invitation writes when its phone is let in, and how all of it is taken back. The phone
// counts as a member from the moment it is written, because the directory that is signed for it
// has to name it. So everything that letting it in changed is written with it, and stays on the
// invitation until the approval is complete. Found there afterwards, it says that the phone never
// came in.

const of = (state: State, invitation: string) =>
  state.pairings?.find((p) => p.invitation === invitation)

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
  if (joins) state.nodes = [...state.nodes, { workspace, ...meeting, acknowledged: 0 }]
}

// The approval is complete. From now on the phone decides what is kept, not its invitation.
export function complete(state: State, invitation: string) {
  const mine = of(state, invitation)
  if (!mine) return
  delete mine.approving
  delete mine.workspace
  delete mine.meeting
  mine.paired = true
}

// The phone never came in. Everything that letting it in changed is changed back.
export function takeBack(state: State, invitation: string) {
  const mine = of(state, invitation)
  const begun = mine?.approving
  if (!mine || !begun) return
  state.devices = state.devices.filter((d) => d.key !== begun.device)
  if (begun.replaced) state.devices.push(begun.replaced)
  if (begun.include) state.include = 'selected'
  state.selected = state.selected.filter((w) => !begun.selected.includes(w))
  if (begun.relay?.was) state.relay = begun.relay.was
  else if (begun.relay) delete state.relay
  if (begun.node) state.nodes = state.nodes.filter((n) => n.key !== begun.node)
  if (begun.enabled && !state.devices.length) state.enabled = false
  delete mine.approving
}

// An invitation is over, whichever way. A phone that was half let in is taken back, and a runtime
// that was set up for meeting alone is written down as one to take away.
export function finish(state: State, invitation: string) {
  const over = of(state, invitation)
  if (!over) return
  takeBack(state, invitation)
  if (over.workspace && !over.paired)
    state.strays = [...new Set([...(state.strays ?? []), over.workspace])].slice(-256)
  endPairing(state, invitation)
}
