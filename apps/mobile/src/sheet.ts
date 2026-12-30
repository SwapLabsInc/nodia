import { h } from './dom'

type Part = Node | string | false | null | undefined
let open: HTMLDialogElement | undefined
let count = 0
// Sheets that were closed because the screen behind them was replaced, which moves the focus itself.
const replaced = new WeakSet<HTMLDialogElement>()

export function closeSheet(giveBack = true) {
  if (open && !giveBack) replaced.add(open)
  open?.close()
}

// A small decision, asked from the bottom of the screen. The browser's own dialog keeps the focus
// inside, closes on Escape and makes everything behind it inert. Closing gives the focus back.
export function sheet(title: string, ...parts: Part[]) {
  closeSheet()
  const from = document.activeElement as HTMLElement | null
  const id = 'sheet-' + ++count
  const heading = h('h2', { attrs: { id, tabindex: '-1' } }, title)
  const body = h('div', { class: 'sheet-body' }, ...parts)
  const dialog = h(
    'dialog',
    { class: 'sheet', attrs: { 'aria-labelledby': id } },
    h('div', { class: 'sheet-in' }, h('div', { class: 'grab' }), heading, body)
  )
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
  return {
    close: () => dialog.close(),
    // Puts other content in its place. The focus goes back to the title when it was in what is gone.
    fill(...next: Part[]) {
      const inside = body.contains(document.activeElement)
      body.replaceChildren(...next.filter((p): p is Node | string => !!p))
      if (inside) heading.focus()
    },
    get open() {
      return dialog.open
    }
  }
}
export type Sheet = ReturnType<typeof sheet>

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
