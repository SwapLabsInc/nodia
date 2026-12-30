import { h } from './dom'

type Part = Node | string | false | null | undefined
let open: HTMLDialogElement | undefined
let count = 0
// Sheets that were closed because the screen behind them was replaced, which moves the focus itself.
const replaced = new WeakSet<HTMLDialogElement>()
// Whether a finger or a button is down somewhere, and where one last came up, so that a sheet knows
// when the press that opened it has ended and where it was.
let down = false
let lifted: { x: number; y: number; at: number } | undefined
addEventListener('pointerdown', () => (down = true), true)
addEventListener('pointercancel', () => (down = false), true)
addEventListener(
  'pointerup',
  (event) => {
    down = false
    lifted = { x: event.clientX, y: event.clientY, at: performance.now() }
  },
  true
)
const settleMs = 250
const forGoodMs = 400
const forGood = "[data-final='for good']"
// What was pressed to open a sheet: the control under the finger that has just come up, or without
// a finger the control that has the focus. Not every browser moves the focus to a button on a tap.
function pressed(focused: HTMLElement | null) {
  if (lifted && performance.now() - lifted.at < 1000) {
    const under = document.elementFromPoint(lifted.x, lifted.y)?.closest('button, a, label, input')
    return under?.getBoundingClientRect() ?? new DOMRect(lifted.x - 28, lifted.y - 28, 56, 56)
  }
  return focused && focused !== document.body ? focused.getBoundingClientRect() : undefined
}

export function closeSheet(giveBack = true) {
  if (open && !giveBack) replaced.add(open)
  open?.close()
}

// A small decision, asked from the bottom of the screen. The browser's own dialog keeps the focus
// inside, closes on Escape and makes everything behind it inert. Closing gives the focus back.
export function sheet(title: string, ...parts: Part[]) {
  // Asked before anything closes or opens, while what was pressed is still what is there.
  const opener = pressed(document.activeElement as HTMLElement | null)
  closeSheet()
  const from = document.activeElement as HTMLElement | null
  const id = 'sheet-' + ++count
  const heading = h('h2', { attrs: { id, tabindex: '-1' } }, title)
  const body = h('div', { class: 'sheet-body' }, ...parts)
  const inner = h('div', { class: 'sheet-in' }, h('div', { class: 'grab' }), heading, body)
  const dialog = h('dialog', { class: 'sheet', attrs: { 'aria-labelledby': id } }, inner)
  // A second tap of the finger that opened the sheet would land on whatever the sheet put under
  // it. So that spot, and only that spot, takes no tap until the finger is up and a moment has
  // passed: something that is in the way there for so long. Everything else answers at once.
  if (opener?.width) {
    const guard = h('div', { class: 'guard', attrs: { 'aria-hidden': 'true' } })
    for (const side of ['left', 'top', 'width', 'height'] as const)
      guard.style.setProperty(side, opener[side] + 'px')
    dialog.append(guard)
    const settle = () => setTimeout(() => guard.remove(), settleMs)
    if (down)
      for (const up of ['pointerup', 'pointercancel'])
        addEventListener(up, () => guard.isConnected && settle(), { capture: true, once: true })
    else settle()
  }
  const { hold } = unhurried(dialog, forGood)
  // What cannot be undone never lies where the control that opened the sheet is: a slow second tap
  // there must not reach it either. It goes to the far end of its row, or failing that to the top
  // of the sheet. Only when neither clears the spot is the whole sheet lifted over it.
  const finals = () => [...body.querySelectorAll<HTMLElement>('[data-final]')]
  const clear = () => {
    // The sheet slides in, and is measured where it comes to rest.
    const sliding = inner.getBoundingClientRect().bottom - dialog.getBoundingClientRect().bottom
    const under = finals()
      .map((final) => final.getBoundingClientRect())
      .filter(
        (final) =>
          final.width > 0 &&
          final.left < opener!.right &&
          final.right > opener!.left &&
          final.top - sliding < opener!.bottom &&
          final.bottom - sliding > opener!.top
      )
    return under.length ? Math.max(...under.map((final) => final.bottom - sliding)) : undefined
  }
  const apart = () => {
    for (const moved of body.querySelectorAll('.far, .first'))
      moved.classList.remove('far', 'first')
    inner.style.removeProperty('--lift')
    if (!opener?.width || clear() === undefined) return
    const rows = new Set(finals().map((final) => final.parentElement!))
    for (const row of rows) row.classList.add('far')
    if (clear() === undefined) return
    for (const row of rows) {
      row.classList.remove('far')
      ;[...body.children].find((part) => part.contains(row))?.classList.add('first')
    }
    const lowest = clear()
    if (lowest !== undefined) inner.style.setProperty('--lift', lowest - opener.top + 8 + 'px')
  }
  // Only the dimmed area outside is the dialog element itself.
  dialog.addEventListener('click', (event) => event.target === dialog && dialog.close())
  dialog.addEventListener('close', () => {
    dialog.remove()
    if (open !== dialog) return
    open = undefined
    if (!replaced.has(dialog) && from?.isConnected) from.focus({ preventScroll: true })
  })
  document.body.append(dialog)
  open = dialog
  dialog.showModal()
  heading.focus()
  hold()
  apart()
  return {
    close: () => dialog.close(),
    // Puts other content in its place. The focus goes back to the title when it was in what is gone.
    fill(...next: Part[]) {
      const inside = body.contains(document.activeElement)
      body.replaceChildren(...next.filter((p): p is Node | string => !!p))
      if (inside) heading.focus()
      hold()
      apart()
    },
    get open() {
      return dialog.open
    }
  }
}

// What cannot be taken back takes no tap at all in its first moment, wherever it lies and wherever
// the tap lands: a tap meant for what was there before, or a second one a few pixels off, must not
// reach it. It is shown as not ready for so long, and `then` hears when the moment is over.
export function unhurried(within: HTMLElement, which: string, then?: () => void) {
  // No tap is taken before this: never while a finger is down, or while it was told to wait.
  let ready = Infinity
  // Counts the moments, so that a finger coming up ends only the one it went down in.
  let moment = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const held = new Set<HTMLElement>()
  const release = () => {
    for (const button of held) button.ariaDisabled = 'false'
    held.clear()
    then?.()
  }
  // Whatever is put there later waits out the rest of the moment.
  const hold = () => {
    if (performance.now() >= ready) return
    for (const button of within.querySelectorAll<HTMLElement>(which)) {
      button.ariaDisabled = 'true'
      held.add(button)
    }
    clearTimeout(timer)
    if (ready !== Infinity) timer = setTimeout(release, ready - performance.now())
  }
  // Until `begin`: for what is covered, where no moment may pass without anybody seeing it.
  const wait = () => {
    moment++
    ready = Infinity
    hold()
  }
  // The moment begins now, or once the finger that is down is up. Again for what has been
  // uncovered or has changed its meaning.
  const begin = () => {
    const mine = ++moment
    const from = () => {
      if (mine !== moment || ready !== Infinity) return
      ready = performance.now() + forGoodMs
      hold()
    }
    ready = Infinity
    hold()
    if (!down) return from()
    for (const up of ['pointerup', 'pointercancel'])
      addEventListener(up, from, { capture: true, once: true })
  }
  within.addEventListener(
    'click',
    (event) => {
      if (performance.now() >= ready || !(event.target as Element).closest(which)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    },
    true
  )
  begin()
  return { hold, wait, begin }
}

// One row of a sheet: a thing to do, with what it currently is at the right when that helps.
export function item(label: string, run: () => void, picture?: Node, value?: string) {
  const element = h(
    'button',
    { class: 'item' },
    picture,
    h('span', {}, label),
    value !== undefined && h('span', { class: 'value' }, value)
  )
  element.addEventListener('click', run)
  return element
}
