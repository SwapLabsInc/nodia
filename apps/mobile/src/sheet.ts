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
const settleMs = 350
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
  // A second tap of the finger that opened the sheet would land on whatever the sheet put there.
  // So the sheet takes no tap until that finger is up and a moment has passed. While it is
  // `opening` the style sheet lets no pointer through to it.
  const dialog = h('dialog', { class: 'sheet opening', attrs: { 'aria-labelledby': id } }, inner)
  const settle = () => setTimeout(() => dialog.classList.remove('opening'), settleMs)
  if (down)
    for (const up of ['pointerup', 'pointercancel'])
      addEventListener(up, () => dialog.classList.contains('opening') && settle(), {
        capture: true,
        once: true
      })
  else settle()
  // What cannot be undone never lies where the control that opened the sheet is: a slow second tap
  // there must not reach it either. The sheet stands on the bottom edge, so room under its content
  // lifts all of it.
  const apart = () => {
    inner.style.removeProperty('--lift')
    if (!opener?.width) return
    let lift = 0
    for (let pass = 0; pass < 3; pass++) {
      const under = [...body.querySelectorAll('[data-final]')]
        .map((final) => final.getBoundingClientRect())
        .filter(
          (final) =>
            final.width > 0 &&
            final.left < opener.right &&
            final.right > opener.left &&
            final.top < opener.bottom &&
            final.bottom > opener.top
        )
      if (!under.length) break
      lift += Math.max(...under.map((final) => final.bottom)) - opener.top + 8
      inner.style.setProperty('--lift', lift + 'px')
    }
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
  apart()
  return {
    close: () => dialog.close(),
    // Puts other content in its place. The focus goes back to the title when it was in what is gone.
    fill(...next: Part[]) {
      const inside = body.contains(document.activeElement)
      body.replaceChildren(...next.filter((p): p is Node | string => !!p))
      if (inside) heading.focus()
      apart()
    },
    get open() {
      return dialog.open
    }
  }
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
