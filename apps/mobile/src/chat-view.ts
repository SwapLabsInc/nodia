import type { Channel } from '../../../src/access/protocol/channel'
import type { Ask, ChatAnswer, Entry } from '../../../src/access/protocol/chat'
import { ChatSession } from './chat-session'
import { button, change, h, press } from './dom'
import { icon, type IconName } from './icons'
import { markup, plain } from './markup'
import type { Status } from './session'
import { unhurried } from './sheet'

type Part = Node | string | false | undefined
type Events = {
  open: () => Promise<Channel<'runtime'>>
  // Somebody asked for the chat. Otherwise a session that has none shows its terminal at once.
  asked: boolean
  // What the agent is called.
  agent: string
  terminal: () => void
  // How the connection stands, for the line that both views of a session share.
  status: (state: Status, finished: boolean) => void
}

// Why a session has no chat, as its workspace says it.
const reasons: Record<string, string> = {
  old: 'This Claude Code is too old for the chat. Update it to 2.1.339 or newer.',
  off: 'Extensions are switched off in this Claude Code, and the chat is one of them.',
  trust: 'Claude asks whether to trust this folder. Answer in the terminal, and the chat begins.',
  before_update: 'This session began before there was a chat. Sessions you start now have one.',
  agent: 'There is no chat for this kind of session yet.',
  stopped: 'The chat of this session has stopped. The terminal still shows everything.'
}
const pictures: Record<string, IconName> = { Bash: 'terminal', Edit: 'edit', Write: 'edit' }
const states = { running: 'Running…', done: '', failed: 'Failed', refused: 'Not allowed' }
const div = (name: string, ...parts: Part[]) => h('div', { class: name }, ...parts)
const quiet = (text: string) => h('p', { class: 'small' }, text)
const longer = () => quiet('This is longer than the chat shows. The terminal has all of it.')
// What was written and not sent, for as long as the app stays open. It is never stored.
const drafts = new Map<string, string>()

export function chatView(target: { terminal: string; life: string }, events: Events) {
  const { agent } = events
  const onlyTerminal = `${agent} is asking something that only the terminal can answer.`
  const openTerminal = () => button('Open terminal', events.terminal)
  const [above, items, below] = ['', 'entries', 'entries'].map((name) => div(name))
  const log = { role: 'log', tabindex: '0', 'aria-label': 'Conversation' }
  const talk = h('div', { class: 'talk', attrs: log }, above, items, below)
  const input = h('textarea', { attrs: { rows: '1', maxlength: '8000', 'aria-label': 'Message' } })
  input.placeholder = `Message ${agent}`
  input.value = drafts.get(target.life) ?? ''
  const act = press('Send', icon('send'), () => {
    if (act.dataset.is === 'stop') return void session.stop()
    const text = input.value
    input.value = ''
    void session.send(text)
  })
  // Keeps the keyboard open, as the keys under a terminal do.
  act.addEventListener('pointerdown', (event) => event.preventDefault())
  const [note, hint] = [0, 1].map(() => h('p', { class: 'small', attrs: { role: 'status' } }))
  const [banner, request] = [div('banner'), div('request')]
  const toEnd = press('Newest messages', icon('fold'), () => (talk.scrollTop = talk.scrollHeight))
  toEnd.classList.add('round', 'to-end')
  const dock = div('dock', toEnd, note, banner, request, div('composer', input, act), hint)
  // Whoever was on something that is gone is taken to the conversation, and not left nowhere.
  const kept = (slot: HTMLElement, change: () => void) => {
    const on = slot.contains(document.activeElement)
    change()
    if (on && !(slot.contains(document.activeElement) && slot.checkVisibility()))
      talk.focus({ preventScroll: true })
  }
  const fill = (slot: HTMLElement, parts: Part[]) =>
    kept(slot, () => slot.replaceChildren(...(parts.filter(Boolean) as Node[])))
  const hide = (slot: HTMLElement, on: boolean) => kept(slot, () => (slot.hidden = on))
  // Draws a part of the screen again only when it says something else, so that whoever reads it
  // or has a finger on it is not interrupted for nothing.
  const part = (slot: HTMLElement) => {
    let shown = ''
    return (key: unknown, make: () => Part[]) => {
      const now = JSON.stringify(key)
      if (now !== shown) fill(slot, make())
      shown = now
    }
  }
  const [top, tail, said] = [above, below, banner].map(part)
  const session = new ChatSession(target, events.open, {
    changed: () => render(),
    back(text) {
      // Never over what somebody has written meanwhile.
      input.value = input.value ? text + '\n' + input.value : text
      render()
    }
  })

  // New text never pulls the list away from somebody who has scrolled up to read.
  let pinned = true
  talk.addEventListener('scroll', () => {
    pinned = talk.scrollHeight - talk.scrollTop - talk.clientHeight < 48
    hide(toEnd, pinned)
  })
  const grow = () => {
    if (!input.scrollHeight) return
    input.style.height = 'auto'
    input.style.height = Math.min(input.scrollHeight, 144) + 'px'
  }
  const resized = new ResizeObserver(() => {
    if (pinned) talk.scrollTop = talk.scrollHeight
    grow()
    current?.sync()
  })
  resized.observe(talk)

  const opened = new Set<number>()
  function tool(e: Entry) {
    const words = [
      icon(pictures[e.name ?? ''] ?? 'tool'),
      h('span', {}, e.title || e.name || 'Tool'),
      e.state && states[e.state] && h('span', { class: 'value' }, states[e.state])
    ]
    const attrs = { 'data-state': e.state }
    if (!e.detail) return div('tool-row', h('p', { class: 'tool', attrs }, ...words))
    const line = h('button', { class: 'tool', attrs }, ...words, icon('fold', 'small'))
    const detail = div('detail')
    const block = (label: string, text?: string) =>
      text ? [h('p', { class: 'label' }, label), h('pre', {}, ...plain(text))] : []
    // Asked for when somebody opens it, and again when the call it belongs to has changed.
    const show = (on: boolean) => {
      line.ariaExpanded = String(on)
      detail.hidden = !on
      opened[on ? 'add' : 'delete'](e.entry)
      if (!on) return
      detail.replaceChildren(quiet('Loading…'))
      session.detail(e.entry).then(
        ({ input, output, cut }) =>
          detail.replaceChildren(
            ...block('Input', input),
            ...block('Output', output),
            ...(cut ? [longer()] : []),
            ...(input || output ? [] : [quiet('There is nothing more to show.')])
          ),
        () => detail.replaceChildren(quiet('The details cannot be loaded right now.'))
      )
    }
    line.addEventListener('click', () => show(detail.hidden))
    show(opened.has(e.entry))
    return div('tool-row', line, detail)
  }
  const draw = (e: Entry) =>
    e.kind === 'tool'
      ? tool(e)
      : div(
          e.kind === 'person' ? 'said mine' : e.kind === 'agent' ? 'said' : 'said aside',
          e.kind !== 'note' &&
            h('span', { class: 'visually-hidden' }, e.kind === 'person' ? 'You: ' : agent + ': '),
          ...(e.kind === 'agent' ? markup(e.text) : plain(e.text)),
          e.cut && longer()
        )

  // The request that waits for an answer, with everything that would be done. Its buttons belong to
  // this one request: they name it, and they take no tap in the moment after they appear, when a
  // finger may still be on its way to what was there before.
  function card(ask: Ask) {
    const [plan, question] = [ask.kind === 'plan', ask.kind === 'question']
    // Whoever cannot see all of it cannot allow it, whatever else is said about it. Neither can
    // anybody allow what shows nothing.
    const mine = ask.answerable && !ask.cut && (question || ask.body !== '')
    const questions = mine ? (ask.questions ?? []) : []
    const answer = (is: () => ChatAnswer) => () => void session.answer(ask.ask, is())
    const all = { tabindex: '0', role: 'group', 'aria-label': 'All of it' }
    const text = plan ? markup(ask.body) : [h('pre', {}, ...plain(ask.body))]
    const body = ask.body ? h('div', { class: 'ask-body', attrs: all }, ...text) : undefined
    const more = quiet(`There is more below.${mine ? ' Scroll to the end before you answer.' : ''}`)
    const chosen = (): number[][] =>
      questions.map((_, q) =>
        [...element.querySelectorAll<HTMLInputElement>(`[name=q${q}]`)].flatMap((box, i) =>
          box.checked ? [i] : []
        )
      )
    const yes = question
      ? button(
          'Answer',
          answer(() => ({ is: 'choose', choices: chosen() })),
          'primary'
        )
      : button(
          plan ? 'Approve' : 'Allow once',
          answer(() => ({ is: 'allow' })),
          'primary'
        )
    const no =
      !question &&
      button(
        plan ? 'Keep planning' : 'Deny',
        answer(() => ({ is: 'deny' }))
      )
    const what = plan
      ? 'has a plan'
      : question
        ? 'is asking'
        : `wants to use ${ask.tool || 'a tool'}`
    const element: HTMLElement = h(
      'section',
      { class: 'ask', attrs: { 'aria-label': `${agent} ${what}` } },
      h('p', { class: 'label' }, `${agent} ${what}`),
      // A plan and a question say themselves what they are about.
      (ask.kind === 'permission' || !mine) && h('h2', {}, ...plain(ask.title)),
      body,
      body && more,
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
              : onlyTerminal
        ),
      !mine && openTerminal()
    )
    // Not before the end of it has been on screen, and not in the first moment.
    let [settled, read] = [false, !body]
    const sync = () => {
      if (body?.clientHeight && body.scrollTop + body.clientHeight >= body.scrollHeight - 4)
        read = true
      more.hidden = read
      if (!settled) return
      const off = session.busy || session.link.kind !== 'live'
      change(yes, { off: off || !read || chosen().some((picked) => !picked.length) })
      if (no) change(no, { off })
    }
    body?.addEventListener('scroll', sync)
    element.addEventListener('change', sync)
    unhurried(element, '.answers button', () => {
      settled = true
      sync()
    })()
    return { ask, element, sync }
  }
  let current: ReturnType<typeof card> | undefined

  const shown = new Map<number, { revision: number; element: HTMLElement }>()
  // An entry is drawn again only when it has changed, and is put where it belongs in the order.
  function list(entries: Entry[]) {
    const wanted = new Set(entries.map((e) => e.entry))
    for (const [entry, { element }] of shown)
      if (!wanted.has(entry)) {
        element.remove()
        shown.delete(entry)
      }
    entries.forEach((e, index) => {
      let now = shown.get(e.entry)
      if (now?.revision !== e.revision) {
        const element = draw(e)
        const on = now?.element.contains(document.activeElement)
        now?.element.replaceWith(element)
        if (on) (element.querySelector('button') ?? talk).focus({ preventScroll: true })
        shown.set(e.entry, (now = { revision: e.revision, element }))
      }
      if (items.children[index] !== now.element)
        items.insertBefore(now.element, items.children[index] ?? null)
    })
  }

  let over = false
  // Since when the agent has been waiting for somebody without a request that could be shown.
  let silent = 0
  let later: ReturnType<typeof setTimeout> | undefined
  let first: number | undefined
  function render() {
    if (over) return
    const { link } = session
    const closed = link.kind === 'ended'
    // A phone whose access has ended shows nothing of what it was allowed to see before.
    if (closed && (link.code === 'revoked' || link.code === 'unauthorized'))
      Object.assign(session, { entries: [], page: undefined, unsent: undefined })
    const { page, unsent, busy } = session
    const live = link.kind === 'live'
    // An older workspace does not know the question. A newer one says why there is no chat.
    const none = page?.status === 'none' || (closed && link.code === 'invalid')
    if (none && !events.asked) return events.terminal()
    const ended = closed && !none
    // What was last said about a session that nobody tells of any more is not said again.
    const status = ended ? undefined : page?.status
    // The first connection is part of loading. After that the line says what the terminal's does.
    const loading = !page && link.kind === 'connecting'
    events.status(none || loading ? { kind: 'live' } : link, status === 'ended')
    const fromEnd = talk.scrollHeight - talk.scrollTop
    const entries = none ? [] : session.entries
    list(entries)
    hide(dock, none || ended || status === 'ended')
    const waiting = !none && page?.waiting
    let sentence = loading ? 'Loading…' : ''
    if (status === 'starting' || status === 'working')
      sentence = status === 'starting' ? 'Starting…' : 'Working…'
    else if (status === 'idle' && !entries.length && !waiting && !unsent)
      sentence = 'Nothing asked yet.'
    top([session.earlier, page?.lost, none], () => [
      !none && session.earlier
        ? button('Earlier messages', () => session.showEarlier(), 'quiet')
        : !none && page?.lost && quiet('The chat begins here. What came before is in the terminal.')
    ])
    const off = { 'aria-disabled': String(busy || !live) }
    const pending = (text: string, ...after: Part[]) => [
      div('said mine pending', ...plain(text)),
      div('after', ...after)
    ]
    const lost = 'This may not have arrived. Look before you send it again.'
    tail([none && (page?.why ?? 'none'), waiting, unsent, sentence, off], () => [
      none &&
        div(
          'empty',
          h('p', {}, reasons[page?.why ?? ''] ?? 'This session has no chat.'),
          openTerminal()
        ),
      ...(waiting
        ? pending(
            waiting.text,
            quiet(`Waits until ${agent} has finished.`),
            button('Take back', () => void session.unsend(), 'quiet', off)
          )
        : []),
      ...(unsent?.lost
        ? pending(
            unsent.text,
            h('p', { class: 'problem', attrs: { role: 'alert' } }, lost),
            button('Send again', () => void session.sendAgain(), 'quiet', off),
            button('Discard', () => session.discard(), 'quiet')
          )
        : unsent
          ? pending(unsent.text, quiet('Sending…'))
          : []),
      sentence && h('p', { class: 'quiet' }, sentence)
    ])
    if (pinned) talk.scrollTop = talk.scrollHeight
    // Older entries came in above: what was being read stays where it was.
    else if (first !== undefined && entries.length && entries[0].entry < first)
      talk.scrollTop = talk.scrollHeight - fromEnd
    first = entries[0]?.entry
    hide(toEnd, pinned)

    const ask = page?.ask
    if (ask !== current?.ask) {
      current = ask && card(ask)
      fill(request, [current?.element])
    }
    current?.sync()
    // Waiting for somebody, and nothing that a phone could show: a helper that needs permission, or
    // a dialog of the terminal. The request itself may only be a moment behind, so this waits too.
    clearTimeout(later)
    later = undefined
    if (status !== 'waiting' || ask) silent = 0
    else if (Date.now() - (silent ||= Date.now()) < 1000) later = setTimeout(render, 1000)
    const stale = page?.why === 'stopped'
    const why = stale
      ? reasons.stopped
      : page?.halted
        ? `${agent} was stopped on the computer. Send the next message from the terminal.`
        : silent && !later
          ? onlyTerminal
          : ''
    said(why, () => (why ? [h('p', {}, why), openTerminal()] : []))
    change(note, { text: session.note })

    grow()
    const text = input.value.trim()
    const stop = !text && page?.turn !== undefined && status !== 'ended'
    const command = /^[/!]/.test(text)
    const open = live && !busy && !stale && page?.chat !== undefined
    const takes = open && !page?.halted && ['idle', 'working', 'waiting'].includes(status!)
    const wait = text && waiting ? 'One message is already waiting.' : ''
    change(hint, { text: command ? 'What begins with / or ! only works in the terminal.' : wait })
    if (act.dataset.is !== (stop ? 'stop' : 'send')) {
      act.dataset.is = stop ? 'stop' : 'send'
      act.replaceChildren(icon(stop ? 'stop' : 'send'))
    }
    change(act, {
      class: stop ? 'tap send stop' : 'tap send',
      label: stop ? 'Stop' : 'Send',
      off: stop ? !open : !takes || !text || command || !!waiting || !!unsent
    })
  }
  input.addEventListener('input', render)
  render()
  void session.run()
  return {
    element: talk,
    dock,
    reconnect: () => session.line.reconnect(),
    dispose() {
      over = true
      clearTimeout(later)
      resized.disconnect()
      drafts.delete(target.life)
      if (input.value) drafts.set(target.life, input.value)
      for (const oldest of drafts.keys()) if (drafts.size > 16) drafts.delete(oldest)
      session.line.close()
    }
  }
}
