import type { Channel } from '../../../src/access/protocol/channel'
import type { Entry } from '../../../src/access/protocol/chat'
import { card, div, quiet } from './chat-card'
import { ChatSession, type Held } from './chat-session'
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
const longer = () => quiet('This is longer than the chat shows. The terminal has all of it.')
// What was written and not sent, and what was sent and nobody has confirmed, for as long as the
// app stays open. None of it is ever stored.
const memory = new Map<string, Held & { draft: string }>()

export function chatView(target: { terminal: string; life: string }, events: Events) {
  const { agent } = events
  const onlyTerminal = `${agent} is asking something that only the terminal can answer.`
  const openTerminal = () => button('Open terminal', events.terminal)
  const [above, items, below] = ['', 'entries past', 'entries'].map((name) => div(name))
  const log = { role: 'log', tabindex: '0', 'aria-label': 'Conversation' }
  const talk = h('div', { class: 'talk', attrs: log }, above, items, below)
  const held = memory.get(target.life)
  // A browser keeps what is in a field with its session, on disk, unless it is told not to.
  const field = { rows: '1', maxlength: '8000', autocomplete: 'off', 'aria-label': 'Message' }
  const input = h('textarea', { attrs: field })
  input.placeholder = `Message ${agent}`
  input.value = held?.draft ?? ''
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
  const composer = div('composer', input, act)
  const dock = div('dock', toEnd, note, banner, request, composer, hint)
  // The one button sends or stops. When it becomes the other by anything but typing, it takes no
  // tap for a moment: a finger may be on its way to what it was.
  let turning = true
  const turned = unhurried(composer, '.send', () => {
    turning = false
    render()
  })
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
  const listener = {
    changed: () => render(),
    back(text: string) {
      // Never over what somebody has written meanwhile.
      input.value = input.value ? text + '\n' + input.value : text
      render()
    }
  }
  const session = new ChatSession(target, events.open, listener, held)
  // Whether something lies over the conversation: a sheet, or whatever the phone shows instead.
  // What is asked under it has not been seen.
  const covered = () =>
    document.visibilityState !== 'visible' || document.querySelector('dialog[open]') !== null
  const look = () => current?.cover(covered())
  const sheets = new MutationObserver(look)
  sheets.observe(document.body, { childList: true })
  document.addEventListener('visibilitychange', look)
  // True once something has lasted so long. Until then the screen is drawn again when it has.
  const lasting = (ms: number) => {
    let since = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    return (on: boolean) => {
      clearTimeout(timer)
      if (!on) since = 0
      else if ((since ||= Date.now()) + ms <= Date.now()) return true
      else timer = setTimeout(render, since + ms - Date.now())
      return false
    }
  }
  const [unseen, slow] = [lasting(1000), lasting(4000)]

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
  // What is out of sight has only a guessed height until it is laid out: the end moves then.
  resized.observe(items)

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
  let first: number | undefined
  function render(typed = false) {
    if (over) return
    const { link } = session
    const closed = link.kind === 'ended'
    // A phone whose access has ended shows nothing of what it was allowed to see before.
    if (closed && (link.code === 'revoked' || link.code === 'unauthorized'))
      Object.assign(session, { entries: [], page: undefined, unsent: undefined, queued: undefined })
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
    const starting = status === 'starting'
    let sentence = loading ? 'Loading…' : ''
    if (starting || status === 'working') sentence = starting ? 'Starting…' : 'Working…'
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
    // An agent that takes long to start may be asking something first, which the terminal shows.
    const stuck = slow(starting)
    tail([none && (page?.why ?? 'none'), waiting, unsent, sentence, off, stuck], () => [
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
            button('Edit', () => session.edit(), 'quiet')
          )
        : unsent
          ? pending(unsent.text, quiet('Sending…'))
          : []),
      sentence && h('p', { class: 'quiet' }, sentence),
      stuck && openTerminal()
    ])
    if (pinned) talk.scrollTop = talk.scrollHeight
    // Older entries came in above: what was being read stays where it was.
    else if (first !== undefined && entries.length && entries[0].entry < first)
      talk.scrollTop = talk.scrollHeight - fromEnd
    first = entries[0]?.entry
    hide(toEnd, pinned)

    const ask = page?.ask
    if (ask !== current?.ask) {
      current =
        ask &&
        card(ask, {
          agent,
          open: () => session.link.kind === 'live' && !session.busy,
          answered: () => session.answered === ask.ask,
          answer: (answer) => void session.answer(ask.ask, answer),
          openTerminal
        })
      current?.cover(covered())
      fill(request, [current?.element])
    }
    current?.sync()
    // Waiting for somebody, and nothing that a phone could show: a helper that needs permission, or
    // a dialog of the terminal. The request itself may only be a moment behind, so this waits too.
    const mute = unseen(status === 'waiting' && !ask)
    const stale = page?.why === 'stopped'
    const why = stale
      ? reasons.stopped
      : page?.halted
        ? `${agent} was stopped on the computer. Send the next message from the terminal.`
        : mute
          ? onlyTerminal
          : ''
    said(why, () => (why ? [h('p', {}, why), openTerminal()] : []))
    const stopping = page?.turn !== undefined && session.stopping === page.turn
    change(note, { text: session.note || (stopping ? 'Stopping…' : '') })

    grow()
    const text = input.value.trim()
    const command = /^[/!]/.test(text)
    const open = live && !busy && !stale && page?.chat !== undefined
    const takes = open && !page?.halted && ['idle', 'working', 'waiting'].includes(status!)
    // Stop is offered whenever there is a turn to stop and nothing that could be sent.
    const nothing = !text || command || !!waiting || !!unsent
    const mode = nothing && page?.turn !== undefined && status !== 'ended' ? 'stop' : 'send'
    const wait = text && waiting ? 'One message is already waiting.' : ''
    change(hint, { text: command ? 'What begins with / or ! only works in the terminal.' : wait })
    if (act.dataset.is !== mode) {
      if (act.dataset.is && !typed) {
        turning = true
        turned.begin()
      }
      act.dataset.is = mode
      act.replaceChildren(icon(mode))
    }
    change(act, {
      class: mode === 'stop' ? 'tap send stop' : 'tap send',
      label: mode === 'stop' ? 'Stop' : 'Send',
      off: turning || (mode === 'stop' ? !open : !takes || nothing)
    })
  }
  input.addEventListener('input', () => render(true))
  render()
  void session.run()
  return {
    element: talk,
    dock,
    reconnect: () => session.line.reconnect(),
    dispose() {
      over = true
      resized.disconnect()
      sheets.disconnect()
      document.removeEventListener('visibilitychange', look)
      const { unsent, queued } = session
      memory.delete(target.life)
      if (input.value || unsent || queued)
        memory.set(target.life, { draft: input.value, unsent, queued })
      for (const oldest of memory.keys()) if (memory.size > 16) memory.delete(oldest)
      session.line.close()
    }
  }
}
