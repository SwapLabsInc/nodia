// Runs inside Claude Code, for one session. It tells the bridge what happens and does what the
// bridge orders. Every event goes on unchanged and at once, nothing here is ever waited for, and
// once the bridge is gone this says no more.
//
// `./bridge.js` is not in the checkout: the runtime writes it beside this file, with how to start
// the bridge on this machine.
import { bridge } from './bridge.js'

// Longer than any text that is shown whole. What is longer is cut here, and the bridge is told.
const most = 64_000
// The conversation, and what a person types into it while the agent works.
const doors = ['prompt', 'response', 'tool-result', 'queue', 'delivery']
let token
let begun = false
let cut = false

const brief = (_, value) =>
  typeof value === 'string' && value.length > most ? ((cut = true), value.slice(0, most)) : value

// Of a row that is too large, only whose it is and which tool calls it holds: so that it stays out
// where it would have, and a call that ended is not left running.
const bare = ({ door, uuid, origin, agentId, message }) => ({
  is: 'row',
  ...{ door, uuid, origin, agentId, cut: true },
  message: {
    isMeta: message?.isMeta,
    content: (Array.isArray(message?.content) ? message.content : []).slice(0, 64).map((block) => ({
      type: block?.type,
      id: block?.id,
      tool_use_id: block?.tool_use_id,
      name: block?.name,
      is_error: block?.is_error
    }))
  }
})

// The bridge takes no more. Closed, it ends, and the host says that nothing follows the agent now.
function stop($) {
  const was = token
  token = undefined
  try {
    if (was) $.process.close({ token: was }).catch(() => {})
  } catch {
    // Closed already, or never open.
  }
}

function say($, message) {
  if (!token) return
  try {
    cut = false
    let text = JSON.stringify(message, brief)
    if (text.length > 16 * most) text = JSON.stringify(bare(message), brief)
    else if (cut) text = text.slice(0, -1) + ',"cut":true}'
    $.process.send({ token, text: text + '\n' }).catch(() => stop($))
  } catch {
    stop($)
  }
}

function obey($, order) {
  // Not awaited: a message is taken only when its turn starts, and a stop has to get through
  // meanwhile.
  if (order.chat === 'submit')
    $.prompt.submit({ text: order.text, asUser: true }).then(
      (sent) => say($, { is: 'sent', send: order.send, drop: sent.drop }),
      () => say($, { is: 'sent', send: order.send, refused: true })
    )
  else if (order.chat === 'abort') $.turn.abort({ turnId: order.turn }).catch(() => {})
}

async function follow($) {
  token = (await $.process.open({ argv: bridge })).token
  say($, { is: 'start', session: await $.session.id() })
  let rest = ''
  for (;;) {
    const piece = await $.process.read({ token })
    if (piece.exit) return
    if (piece.stream !== 'stdout' || typeof piece.text !== 'string') continue
    const lines = (rest + piece.text).split('\n')
    rest = lines.pop()
    if (rest.length > most) return
    for (const line of lines) if (line) obey($, JSON.parse(line))
  }
}

export function register(on) {
  on('session.start', ($, e, next) => {
    // Once. A bridge that ended is not started again.
    if (!begun) {
      begun = true
      follow($)
        .catch(() => {})
        .finally(() => stop($))
    }
    return next(e)
  })
  // `/clear`, `/resume`, `/branch` and `/rewind`: another conversation from here on.
  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    // `{ messages: [] }` clears. Whatever else is loaded has a beginning that was not told here.
    const cleared = e.id === undefined && Array.isArray(e.messages) && !e.messages.length
    if (loaded && loaded.id) say($, { is: 'load', session: loaded.id, lost: !cleared })
    return loaded
  })
  on('session.append', { door: doors }, ($, e, next) => {
    say($, { is: 'row', ...e })
    return next(e)
  })
  on('session.state', ($, e, next) => {
    say($, { is: 'state', status: e.status })
    return next(e)
  })
  on('turn.start', ($, e, next) => {
    say($, { is: 'turn', turnId: e.turnId, agentId: e.agentId })
    return next(e)
  })
  on('turn.complete', ($, e, next) => {
    say($, { is: 'ended', turnId: e.turnId, agentId: e.agentId, reason: e.reason })
    return next(e)
  })
}
