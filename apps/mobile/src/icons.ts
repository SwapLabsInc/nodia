// Every picture in the app is drawn here from a few strokes. Nothing is fetched, and nothing is an
// image file, so the content policy needs no exception for them.
const NS = 'http://www.w3.org/2000/svg'
// A dot big enough to see beside strokes of the same width.
const dots = (...at: [number, number][]) =>
  at.map(([x, y]) => `M${x - 0.5} ${y}a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0`).join('')
const paths = {
  back: 'M15 5l-7 7 7 7',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3L20 9M20 4v5h-5',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4',
  more: dots([5, 12], [12, 12], [19, 12]),
  menu: dots([12, 5], [12, 12], [12, 19]),
  plus: 'M12 5v14M5 12h14',
  fold: 'M6 9l6 6 6-6',
  pin: 'M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7',
  terminal:
    'M4 6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM8 10l3 2.5L8 15M13 15h3',
  agent: 'M12 4v16M4 12h16M6.5 6.5l11 11M17.5 6.5l-11 11',
  keyboard:
    'M3.5 7.5A1.5 1.5 0 0 1 5 6h14a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 18H5a1.5 1.5 0 0 1-1.5-1.5zM7 10h.01M11 10h.01M15 10h.01M8 14h8',
  chat: 'M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5H12l-4.5 3.5V16h-2A1.5 1.5 0 0 1 4 14.5v-8A1.5 1.5 0 0 1 5.5 5z',
  send: 'M12 19V5M6 11l6-6 6 6',
  stop: 'M7.5 7.5h9v9h-9z',
  edit: 'M5 19l.8-3.8L16 5l3 3L8.8 18.2zM14 7l3 3',
  file: 'M7 4h7l4 4v12H7zM14 4v4h4M10 13h5M10 16h5',
  tool: 'M14 6.5a4 4 0 0 0-4.6 5.3L4.5 16.7a2 2 0 0 0 2.8 2.8l4.9-4.9A4 4 0 0 0 17.5 10l-2.6 2.6-2.5-2.5z',
  close: 'M6 6l12 12M18 6L6 18',
  details: 'M12 8h.01M11 12h1v5h1M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  start: 'M8 5.5v13l10-6.5z',
  link: 'M9 15l6-6M10.5 6.5l1-1a4.2 4.2 0 0 1 6 6l-1 1M13.5 17.5l-1 1a4.2 4.2 0 0 1-6-6l1-1',
  docker: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8',
  ssh: 'M4 5h16v6H4zM4 13h16v6H4zM7.5 8h.01M7.5 16h.01',
  luxor: 'M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.5 4.25 4.25 0 0 1 17.5 18z'
}
export type IconName = keyof typeof paths

function draw(box: number, attrs: Record<string, string>, ...children: SVGElement[]) {
  const svg = document.createElementNS(NS, 'svg')
  const all = { viewBox: `0 0 ${box} ${box}`, fill: 'none', 'aria-hidden': 'true', ...attrs }
  for (const [name, value] of Object.entries(all)) svg.setAttribute(name, value)
  svg.append(...children)
  return svg
}
function part(tag: string, attrs: Record<string, string>) {
  const element = document.createElementNS(NS, tag)
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value)
  return element
}
// Always beside a label or inside a named button, so a screen reader skips it.
export const icon = (name: IconName, kind = '') =>
  draw(24, { class: ('icon ' + kind).trim() }, part('path', { d: paths[name] }))

// Nodia's mark: an N of two rounded strokes, in the gradient of the SwapLabs logo.
const colors = { from: '#FC466B', to: '#3F5EFB' }
const strokes = [
  [
    [8, 24],
    [8, 9],
    [13.4, 13.7]
  ],
  [
    [18.6, 18.3],
    [24, 23],
    [24, 8]
  ]
]
export function mark() {
  const gradient = part('linearGradient', {
    id: 'nodia-mark',
    gradientUnits: 'userSpaceOnUse',
    x1: '6',
    y1: '6',
    x2: '26',
    y2: '26'
  })
  gradient.append(
    part('stop', { 'stop-color': colors.from }),
    part('stop', { offset: '1', 'stop-color': colors.to })
  )
  const d = strokes.map((s) => 'M' + s.map((p) => p.join(' ')).join('L')).join('')
  return draw(
    32,
    { class: 'mark' },
    gradient,
    part('path', {
      d,
      stroke: 'url(#nodia-mark)',
      'stroke-width': '4.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    })
  )
}
