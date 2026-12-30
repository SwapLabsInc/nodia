import { button, h, press } from './dom'
import {
  firstGrid,
  keyLabels,
  keyNames,
  options,
  setOption,
  textSizes,
  type KeyName,
  type Options
} from './options'

let groups = 0

// One of a few values, all of them in sight.
function choice<K extends 'theme' | 'terminal' | 'sort'>(
  title: string,
  key: K,
  values: [Options[K], string][],
  changed?: () => void
) {
  const name = 'choice-' + ++groups
  return h(
    'div',
    { class: 'option', attrs: { role: 'radiogroup', 'aria-labelledby': name } },
    h('span', { attrs: { id: name } }, title),
    h(
      'div',
      { class: 'segments' },
      ...values.map(([value, label]) => {
        const input = h('input', {
          type: 'radio',
          attrs: { name, checked: options[key] === value }
        })
        input.addEventListener('change', () => {
          setOption(key, value)
          changed?.()
        })
        return h('label', {}, input, h('span', {}, label))
      })
    )
  )
}
const section = (title: string, ...parts: (Node | false | undefined)[]) =>
  h('section', {}, h('h2', { class: 'label' }, title), ...parts)

export type About = {
  phone: string
  allowed: string
  until: string
  version: string
  disconnect: () => void
  // Asks the host for a newer version and says in a sentence what came of it.
  check: () => Promise<{ text: string; ready: boolean }>
  update: () => void
  say: (text: string) => void
}

export function settingsView(about: About) {
  const sample = h('pre', { class: 'preview' }, '$ nodia list\ncheckout-api    running')
  const size = h('output', {}, '')
  const smaller = press('Smaller text', h('span', {}, '−'), () => resize(-1), 'step')
  const larger = press('Larger text', h('span', {}, '+'), () => resize(1), 'step')
  const preview = h('div', { class: 'previewed' }, sample)
  const draw = () => {
    size.textContent = String(options.textSize)
    sample.style.fontSize = options.textSize + 'px'
    smaller.ariaDisabled = String(options.textSize <= textSizes.min)
    larger.ariaDisabled = String(options.textSize >= textSizes.max)
    if (options.terminal === 'dark') preview.dataset.theme = 'dark'
    else delete preview.dataset.theme
  }
  const resize = (by: number) => {
    setOption('textSize', options.textSize + by)
    draw()
    about.say(`Text size ${options.textSize}`)
  }
  draw()

  const full = h('p', { class: 'small' })
  const toggles = keyNames.map((name) => {
    const element = h('button', { class: 'key' }, keyLabels[name])
    element.addEventListener('click', () => {
      const on = options.keys.includes(name)
      if (!on && options.keys.length >= firstGrid) return
      setOption(
        'keys',
        keyNames.filter((k) => (k === name ? !on : options.keys.includes(k)))
      )
      drawKeys()
    })
    return element
  })
  const drawKeys = () => {
    const room = options.keys.length < firstGrid
    toggles.forEach((element, index) => {
      const on = options.keys.includes(keyNames[index])
      element.setAttribute('aria-pressed', String(on))
      element.ariaDisabled = String(!on && !room)
    })
    full.textContent = `${options.keys.length} of ${firstGrid} chosen. The others are one long press on the keyboard key away.`
  }
  drawKeys()

  const awake = h('input', {
    type: 'checkbox',
    attrs: { role: 'switch', checked: options.awake }
  })
  awake.addEventListener('change', () => setOption('awake', awake.checked))

  const outcome = h('p', { class: 'small' })
  const apply = button('Update now', about.update)
  apply.hidden = true
  const check = button('Check for an update', () => {
    check.ariaDisabled = 'true'
    outcome.textContent = 'Checking…'
    void about.check().then(({ text, ready }) => {
      check.ariaDisabled = 'false'
      outcome.textContent = text
      apply.hidden = !ready
      about.say(text)
    })
  })

  return h(
    'main',
    { class: 'page settings' },
    section(
      'Appearance',
      choice('Theme', 'theme', [
        ['system', 'System'],
        ['light', 'Light'],
        ['dark', 'Dark']
      ]),
      choice(
        'Terminal colours',
        'terminal',
        [
          ['app', 'Match the app'],
          ['dark', 'Always dark']
        ],
        draw
      ),
      h(
        'div',
        { class: 'option', attrs: { role: 'group', 'aria-label': 'Terminal text size' } },
        h('span', {}, 'Terminal text size'),
        h('div', { class: 'stepper' }, smaller, size, larger)
      ),
      preview,
      h('p', { class: 'small' }, 'In a terminal, two fingers change it too.')
    ),
    section(
      'Terminal',
      'wakeLock' in navigator &&
        h(
          'label',
          { class: 'option' },
          h('span', {}, 'Keep the screen on while a terminal is open'),
          awake
        ),
      h(
        'div',
        {
          class: 'option keys-option',
          attrs: { role: 'group', 'aria-label': 'Keys in the first grid' }
        },
        h('span', {}, 'Keys in the first grid'),
        h('div', { class: 'grid' }, ...toggles),
        full
      )
    ),
    section(
      'Workspaces',
      choice('Sort by', 'sort', [
        ['recent', 'Recently opened'],
        ['name', 'Name']
      ]),
      h('p', { class: 'small' }, 'Pin a workspace from its menu to keep it on top.')
    ),
    section(
      'This phone',
      h(
        'dl',
        {},
        h('dt', {}, 'Your computer calls it'),
        h('dd', {}, about.phone),
        h('dt', {}, 'It may'),
        h('dd', {}, about.allowed),
        h('dt', {}, 'Access lasts until'),
        h('dd', {}, about.until)
      ),
      h('p', { class: 'small' }, 'Access is renewed whenever Nodia is used on your computer.'),
      button('Disconnect this phone…', about.disconnect, 'danger')
    ),
    section(
      'About',
      h('dl', {}, h('dt', {}, 'Version'), h('dd', {}, about.version)),
      h('div', { class: 'actions wrap' }, check, apply),
      outcome,
      h('p', { class: 'small' }, 'Nodia, by SwapLabs')
    )
  )
}
