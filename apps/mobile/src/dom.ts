type Child = Node | string | false | null | undefined
type Props = {
  class?: string
  type?: string
  on?: Record<string, (event: Event) => void>
  attrs?: Record<string, string | boolean | undefined>
}
// Text always goes through text nodes, so a workspace or phone name can never become markup.
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  if (props.class) element.className = props.class
  if (tag === 'button') element.setAttribute('type', props.type ?? 'button')
  else if (props.type) element.setAttribute('type', props.type)
  for (const [name, value] of Object.entries(props.attrs ?? {}))
    if (value !== undefined && value !== false)
      element.setAttribute(name, value === true ? '' : value)
  for (const [name, listener] of Object.entries(props.on ?? {}))
    element.addEventListener(name, listener)
  element.append(...children.filter((c): c is Node | string => !!c || c === ''))
  return element
}
// `aria-disabled` switches a button off without taking the focus away from it, as `disabled` would.
export const button = (label: string, run: () => void, kind = '', attrs: Props['attrs'] = {}) => {
  const element = h('button', { class: ('button ' + kind).trim(), attrs }, label)
  element.addEventListener('click', () => element.ariaDisabled !== 'true' && run())
  return element
}
// A button that shows a picture and is named for those who cannot see it.
export const press = (label: string, picture: Node, run: () => void, kind = '') => {
  const element = h(
    'button',
    { class: ('tap ' + kind).trim(), attrs: { 'aria-label': label } },
    picture
  )
  element.addEventListener('click', () => element.ariaDisabled !== 'true' && run())
  return element
}
// Changes an element only where it differs. Whatever is focused or under a finger stays as it is.
export function change(
  element: HTMLElement,
  to: { text?: string; class?: string; hidden?: boolean; off?: boolean; label?: string }
) {
  if (to.text !== undefined && element.textContent !== to.text) element.textContent = to.text
  if (to.class !== undefined && element.className !== to.class) element.className = to.class
  if (to.hidden !== undefined && element.hidden !== to.hidden) element.hidden = to.hidden
  const off = to.off === undefined ? element.ariaDisabled : String(to.off)
  if (element.ariaDisabled !== off) element.ariaDisabled = off
  if (to.label !== undefined && element.ariaLabel !== to.label) element.ariaLabel = to.label
}

export function ago(at: number, now = Date.now()) {
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}
export const day = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit'
  })
export function duration(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  return minutes < 90 ? `${minutes} minutes` : `${Math.round(minutes / 6) / 10} hours`
}
