// Runs inside Claude Code, for one session. It tells the bridge what happens and does what the
// bridge orders. Every event goes on unchanged and at once, nothing here is ever waited for, and
// once the bridge is gone this says no more.
//
// `./bridge.js` is not in the checkout: the runtime writes it beside this file, with how to start
// the bridge on this machine.
import { bridge } from './bridge.js'

// Longer than any text that is shown whole. What is longer is cut here, and the bridge is told.
const most = 64_000
let token
let begun = false
let cut = false

const brief = (_, value) =>
  typeof value === 'string' && value.length > most ? ((cut = true), value.slice(0, most)) : value

function say($, message) {
  if (!token) return
  try {
    cut = false
    let text = JSON.stringify(message, brief)
    // A row of very many long parts: only that it was there is told.
    if (text.length > 16 * most) text = JSON.stringify({ is: 'row', door: message.door, cut: true })
    else if (cut) text = text.slice(0, -1) + ',"cut":true}'
    $.process.send({ token, text: text + '\n' }).catch(() => (token = undefined))
  } catch {
    token = undefined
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
        .finally(() => (token = undefined))
    }
    return next(e)
  })
  // `/clear`, `/resume`, `/branch` and `/rewind`: another conversation from here on.
  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (loaded && loaded.id) say($, { is: 'load', session: loaded.id })
    return loaded
  })
  on('session.append', { door: ['prompt', 'response', 'tool-result'] }, ($, e, next) => {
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
