import type { Ask, ChatAnswer } from '../../../src/access/protocol/chat'
import { button, change, h } from './dom'
import { plain } from './markup'
import { unhurried } from './sheet'

type Part = Node | string | false | undefined
type Around = {
  // What the agent is called.
  agent: string
  // Whether an answer could go out now, and whether this request has had one from here already.
  open: () => boolean
  answered: () => boolean
  answer: (answer: ChatAnswer) => void
  openTerminal: () => HTMLElement
}

export const div = (name: string, ...parts: Part[]) => h('div', { class: name }, ...parts)
export const quiet = (text: string) => h('p', { class: 'small' }, text)

// The request that waits for an answer, as plain text and all of it: what would be done comes
// first, and what the agent says about it stands under it as the agent's own words. Its buttons
// belong to this one request. They take no tap in the moment after they appear, when a finger may
// still be on its way to what was there before, and none before the end of the request has been on
// screen. Neither counts while something lies over it: `cover` says when.
export function card(ask: Ask, around: Around) {
  const { agent } = around
  const [plan, question] = [ask.kind === 'plan', ask.kind === 'question']
  // Whoever cannot see all of it cannot allow it, whatever else is said about it. Neither can
  // anybody allow what shows nothing.
  const mine = ask.answerable && !ask.cut && (question || ask.body !== '')
  const questions = mine ? (ask.questions ?? []) : []
  const all = { tabindex: '0', role: 'group', 'aria-label': 'All of it' }
  const body = ask.body
    ? h('div', { class: 'ask-body', attrs: all }, h('pre', {}, ...plain(ask.body)))
    : undefined
  const verb = plan ? 'approve' : 'allow'
  const more = quiet(
    `There is more below.${mine ? ` Scroll to the end before you ${verb} it.` : ''}`
  )
  const chosen = (): number[][] =>
    questions.map((_, q) =>
      [...element.querySelectorAll<HTMLInputElement>(`[name=q${q}]`)].flatMap((box, i) =>
        box.checked ? [i] : []
      )
    )
  const yes = question
    ? button('Answer', () => around.answer({ is: 'choose', choices: chosen() }), 'primary')
    : button(plan ? 'Approve' : 'Allow once', () => around.answer({ is: 'allow' }), 'primary')
  const no =
    !question && button(plan ? 'Keep planning' : 'Deny', () => around.answer({ is: 'deny' }))
  const what = plan ? 'has a plan' : question ? 'is asking' : `wants to use ${ask.tool || 'a tool'}`
  const element: HTMLElement = h(
    'section',
    { class: 'ask', attrs: { 'aria-label': `${agent} ${what}` } },
    h('p', { class: 'label' }, `${agent} ${what}`),
    body,
    body && more,
    // The agent's own words about it, and marked as that: they are not what would be done.
    (ask.kind === 'permission' || !mine) &&
      ask.title !== '' &&
      h('p', { class: 'small' }, `${agent} says: `, ...plain(ask.title)),
    ...questions.map((q, n) =>
      h(
        'fieldset',
        {},
        h('legend', {}, q.header && h('span', { class: 'label' }, q.header), ...plain(q.text)),
        ...q.options.map(({ label, description }) =>
          h(
            'label',
            { class: 'choice' },
            h('input', { type: q.multi ? 'checkbox' : 'radio', attrs: { name: 'q' + n } }),
            h('span', {}, ...plain(label), description && h('small', {}, ...plain(description)))
          )
        )
      )
    ),
    questions.length > 0 && quiet('For any other answer, use the terminal.'),
    mine && div('actions answers', no, yes),
    !mine &&
      h(
        'p',
        {},
        ask.reason === 'helper'
          ? `A helper of ${agent} is asking. Only the terminal can answer it.`
          : ask.cut || ask.reason === 'too_long'
            ? 'This is too long to show whole, so only the terminal can answer it.'
            : `${agent} is asking something that only the terminal can answer.`
      ),
    !mine && around.openTerminal()
  )
  let [settled, read, covered] = [false, false, false]
  const answers = element.querySelector('.answers')
  // The end of it is on screen: scrolled to in its own box, and the lower edge of that box in
  // sight, which is above the buttons that stay at the bottom of a card with too little room.
  const seen = () => {
    if (!body) return true
    const [box, card] = [body.getBoundingClientRect(), element.getBoundingClientRect()]
    const floor = Math.min(card.bottom, answers?.getBoundingClientRect().top ?? card.bottom)
    const inside = body.scrollTop + body.clientHeight >= body.scrollHeight - 4
    return box.height > 0 && inside && box.bottom > card.top && box.bottom <= floor + 1
  }
  const sync = () => {
    // Where the buttons leave no room beside them, they come after the request, not over it.
    answers?.classList.toggle('after', element.clientHeight < answers.clientHeight + 16)
    // Not in the first moment: the keyboard may be opening, or the phone be turned, and what is in
    // sight at the first drawing is not what a person gets to see.
    if (settled && !covered && seen()) read = true
    more.hidden = read
    if (!settled) return
    const off = !around.open() || around.answered()
    change(yes, { off: off || !read || chosen().some((picked) => !picked.length) })
    if (no) change(no, { off })
  }
  // The box of the command scrolls, and so does the card around it where room is short.
  element.addEventListener('scroll', sync)
  body?.addEventListener('scroll', sync)
  element.addEventListener('change', sync)
  const moment = unhurried(element, '.answers button', () => {
    settled = true
    sync()
  })
  // Under a sheet, or with the phone showing something else, nobody has seen it and no moment has
  // passed. Both begin again when it is uncovered.
  const cover = (on: boolean) => {
    if (on === covered) return
    covered = on
    settled = read = false
    if (on) moment.wait()
    else moment.begin()
    sync()
  }
  return { ask, element, sync, cover }
}
