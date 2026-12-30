import { withoutReplies } from '../../../src/access/protocol/replies'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { Bytes } from '../../../src/access/protocol/bytes'
import { h } from './dom'
import { icon } from './icons'
import { isDark, keyLabels, keyNames, onScheme, options, textSizes, type KeyName } from './options'

const light = {
  background: '#ffffff',
  foreground: '#17171a',
  cursor: '#17171a',
  cursorAccent: '#ffffff',
  selectionBackground: '#cdd6fe',
  // The strip at the right is where the scrollbar appears while scrolling. Its edge is not drawn.
  overviewRulerBorder: '#ffffff',
  scrollbarSliderBackground: 'rgba(23, 23, 26, 0.28)',
  scrollbarSliderHoverBackground: 'rgba(23, 23, 26, 0.4)',
  scrollbarSliderActiveBackground: 'rgba(23, 23, 26, 0.4)',
  black: '#17171a',
  red: '#b3261e',
  green: '#16803c',
  yellow: '#8a5a00',
  blue: '#2f4bd6',
  magenta: '#8250df',
  cyan: '#0f6f78',
  white: '#5b5b66',
  brightBlack: '#5b5b66',
  brightRed: '#cf222e',
  brightGreen: '#16803c',
  brightYellow: '#8a5a00',
  brightBlue: '#2f4bd6',
  brightMagenta: '#8250df',
  brightCyan: '#0f6f78',
  brightWhite: '#17171a'
}
const dark = {
  background: '#000000',
  foreground: '#e6e6ea',
  cursor: '#e6e6ea',
  cursorAccent: '#000000',
  selectionBackground: '#2f3f8f',
  overviewRulerBorder: '#000000',
  scrollbarSliderBackground: 'rgba(230, 230, 234, 0.28)',
  scrollbarSliderHoverBackground: 'rgba(230, 230, 234, 0.4)',
  scrollbarSliderActiveBackground: 'rgba(230, 230, 234, 0.4)',
  black: '#2a2a30',
  red: '#ff8a80',
  green: '#7ee0a1',
  yellow: '#f0c674',
  blue: '#93a4ff',
  magenta: '#d0a9f5',
  cyan: '#7fd6dc',
  white: '#c5c5cc',
  brightBlack: '#8b8b96',
  brightRed: '#ffb3ab',
  brightGreen: '#a6f0bf',
  brightYellow: '#ffdf9e',
  brightBlue: '#b9c4ff',
  brightMagenta: '#e2c8fa',
  brightCyan: '#a9e8ec',
  brightWhite: '#ffffff'
}
const theme = () => (options.terminal === 'dark' || isDark() ? dark : light)

export type TerminalView = {
  element: HTMLElement
  keys: HTMLElement
  // `again`: some terminal has drawn this before, and has answered whatever was asked in it.
  write: (bytes: Bytes, again: boolean, drawn: () => void) => void
  note: (text: string) => void
  fit: () => { cols: number; rows: number } | undefined
  editable: (on: boolean) => void
  focus: () => void
  // Shows or hides the second grid, and says which it now is.
  moreKeys: (on?: boolean) => boolean
  textSize: (px?: number) => number
  // Puts what is selected on the clipboard. False when the browser would not allow it.
  copy: () => Promise<boolean>
  dispose: () => void
}
type Events = {
  type: (text: string) => void
  resized: () => void
  // Somebody chose another text size with two fingers.
  sized: (px: number) => void
  selected: (some: boolean) => void
}

export function terminalView(events: Events): TerminalView {
  const terminal = new Terminal({
    fontFamily:
      'ui-monospace, "SF Mono", "Cascadia Mono", Menlo, "Roboto Mono", "DejaVu Sans Mono", monospace',
    fontSize: options.textSize,
    lineHeight: 1.15,
    scrollback: 4000,
    overviewRuler: { width: 4 },
    cursorBlink: false,
    screenReaderMode: false,
    macOptionIsMeta: true,
    theme: theme()
  })
  // A program may not reach the clipboard, open addresses or rename anything outside its own screen.
  terminal.parser.registerOscHandler(52, () => true)
  terminal.parser.registerOscHandler(8, () => true)
  terminal.options.linkHandler = { activate: () => {} }
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  const screen = h('div', { class: 'screen' })
  const over = new AbortController()
  onScheme(() => (terminal.options.theme = theme()), over.signal)

  // Ctrl, Shift and Alt stay down for the next key, wherever it comes from, and let go after it.
  const held = { ctrl: false, shift: false, alt: false }
  const sticky = new Map<keyof typeof held, HTMLElement>()
  const hold = (which: keyof typeof held, on: boolean) => {
    held[which] = on
    sticky.get(which)?.setAttribute('aria-pressed', String(on))
  }
  const release = () => {
    for (const which of Object.keys(held) as (keyof typeof held)[])
      if (held[which]) hold(which, false)
  }
  const modifier = () => 1 + Number(held.shift) + 2 * Number(held.alt) + 4 * Number(held.ctrl)
  // What the on-screen keyboard types, and the keys below that stand for one character.
  const send = (text: string) => {
    if (text.length === 1 && modifier() > 1) {
      if (held.shift) text = text.toUpperCase()
      const code = text.toUpperCase().charCodeAt(0)
      if (held.ctrl && code >= 0x40 && code < 0x60) text = String.fromCharCode(code & 0x1f)
      if (held.alt) text = '\x1b' + text
      release()
    }
    events.type(text)
  }
  let again = 0
  terminal.onData((text) => {
    // Only answers are left out. What a person types meanwhile never looks like one.
    const typed = again ? withoutReplies(text) : text
    if (typed) send(typed)
  })
  // Keys that move. With a modifier they are sent the way xterm programs expect them.
  const moving = (plain: string, letter: string) => () => {
    const m = modifier()
    release()
    events.type(m > 1 ? `\x1b[1;${m}${letter}` : plain + letter)
  }
  const arrow = (letter: string) => () =>
    moving(terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[', letter)()
  const page = (number: number) => () => {
    const m = modifier()
    release()
    events.type(m > 1 ? `\x1b[${number};${m}~` : `\x1b[${number}~`)
  }
  const plain = (text: string) => () => {
    release()
    events.type(text)
  }
  type Key = { name: string; run?: () => void; sticky?: keyof typeof held }
  const table: Record<KeyName, Key & { repeat?: boolean }> = {
    esc: { name: 'Escape', run: plain('\x1b') },
    tab: {
      name: 'Tab',
      run: () => (held.shift ? plain('\x1b[Z')() : send('\t'))
    },
    ctrl: { name: 'Control', sticky: 'ctrl' },
    up: { name: 'Up', run: arrow('A'), repeat: true },
    shift: { name: 'Shift', sticky: 'shift' },
    alt: { name: 'Alt', sticky: 'alt' },
    paste: {
      name: 'Paste',
      run: () =>
        void navigator.clipboard.readText().then(
          (text) => terminal.paste(text),
          () => {}
        )
    },
    left: { name: 'Left', run: arrow('D'), repeat: true },
    down: { name: 'Down', run: arrow('B'), repeat: true },
    right: { name: 'Right', run: arrow('C'), repeat: true },
    enter: { name: 'Enter', run: () => send('\r') },
    home: { name: 'Home', run: moving('\x1b[', 'H') },
    end: { name: 'End', run: moving('\x1b[', 'F') },
    pgup: { name: 'Page up', run: page(5), repeat: true },
    pgdn: { name: 'Page down', run: page(6), repeat: true },
    '^c': { name: 'Interrupt, control C', run: plain('\x03') },
    '^d': { name: 'End of input, control D', run: plain('\x04') },
    '^z': { name: 'Suspend, control Z', run: plain('\x1a') },
    '^l': { name: 'Clear the screen, control L', run: plain('\x0c') },
    '|': { name: 'Pipe', run: () => send('|') },
    '~': { name: 'Tilde', run: () => send('~') },
    '/': { name: 'Slash', run: () => send('/') },
    '-': { name: 'Minus', run: () => send('-') }
  }
  const button = (name: string, label: string | Node) => {
    const element = h('button', { class: 'key', attrs: { 'aria-label': name } }, label)
    // Keeps the on-screen keyboard open while these keys are used.
    element.addEventListener('pointerdown', (event) => event.preventDefault())
    return element
  }
  // Acts when the finger lifts. A key with `hold` does that instead once the finger has stayed
  // down long enough, and with `repeat` goes on doing it until the finger lifts.
  function pressed(
    element: HTMLElement,
    run: () => void,
    hold?: { afterMs: number; then: () => void; repeat?: boolean }
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined
    let again: ReturnType<typeof setInterval> | undefined
    let done = false
    const stop = () => {
      clearTimeout(timer)
      clearInterval(again)
    }
    if (hold) {
      element.addEventListener('pointerdown', () => {
        stop()
        done = false
        timer = setTimeout(() => {
          done = true
          hold.then()
          if (hold.repeat) again = setInterval(hold.then, 70)
        }, hold.afterMs)
      })
      for (const end of ['pointerup', 'pointercancel', 'pointerleave'])
        element.addEventListener(end, stop)
      over.signal.addEventListener('abort', stop)
    }
    element.addEventListener('click', () => {
      // A key that was held has already done its work.
      if (done) return void (done = false)
      run()
    })
  }
  const make = (name: KeyName) => {
    const key = table[name]
    const element = button(key.name, keyLabels[name])
    if (key.sticky) {
      const which = key.sticky
      element.setAttribute('aria-pressed', 'false')
      sticky.set(which, element)
      pressed(element, () => hold(which, !held[which]))
    } else
      pressed(
        element,
        key.run!,
        key.repeat ? { afterMs: 400, then: key.run!, repeat: true } : undefined
      )
    return element
  }
  const chosen = keyNames.filter((name) => options.keys.includes(name))
  const second = h(
    'div',
    { class: 'grid', attrs: { id: 'more-keys' } },
    ...keyNames.filter((name) => !chosen.includes(name)).map(make)
  )
  second.hidden = true
  const moreKeys = (on = second.hidden) => {
    second.hidden = !on
    board.setAttribute('aria-expanded', String(on))
    return on
  }
  const board = button('Keyboard. Hold for more keys', icon('keyboard'))
  board.setAttribute('aria-expanded', 'false')
  board.setAttribute('aria-controls', 'more-keys')
  pressed(
    board,
    () => {
      if (!second.hidden) return void moreKeys(false)
      if (document.activeElement === terminal.textarea) terminal.textarea?.blur()
      else terminal.focus()
    },
    { afterMs: 450, then: () => moreKeys() }
  )
  // What a long press becomes where the browser has a menu for it, and what a keyboard can ask for.
  board.addEventListener('contextmenu', (event) => {
    event.preventDefault()
    if ((event as PointerEvent).pointerType !== 'touch') moreKeys()
  })
  const first = chosen.map(make)
  first.splice(Math.min(5, first.length), 0, board)
  const keys = h(
    'div',
    { class: 'keys', attrs: { role: 'toolbar', 'aria-label': 'Terminal keys' } },
    second,
    h('div', { class: 'grid' }, ...first)
  )

  const textSize = (px?: number) => {
    const size = Math.min(textSizes.max, Math.max(textSizes.min, Math.round(px ?? NaN)))
    if (size && size !== terminal.options.fontSize) {
      terminal.options.fontSize = size
      events.resized()
    }
    return terminal.options.fontSize!
  }
  // Touch: two fingers change the text size, and one that rests selects from the word under it.
  // xterm scrolls with one moving finger and knows nothing of the other two, so these come first.
  const at = (touch: Touch) => {
    const box = (screen.querySelector('.xterm-screen') ?? screen).getBoundingClientRect()
    const within = (value: number, most: number) =>
      Math.min(most - 1, Math.max(0, Math.floor(value)))
    const column = within(((touch.clientX - box.left) / box.width) * terminal.cols, terminal.cols)
    const line = within(((touch.clientY - box.top) / box.height) * terminal.rows, terminal.rows)
    return (line + terminal.buffer.active.viewportY) * terminal.cols + column
  }
  const spread = ({ touches: [a, b] }: TouchEvent) =>
    Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)
  let pinch: { spread: number; size: number } | undefined
  let rest: ReturnType<typeof setTimeout> | undefined
  let began: { x: number; y: number } | undefined
  let word: { from: number; to: number } | undefined
  // Until when what the browser makes of a finger that has just lifted is still ignored.
  let until = 0
  // xterm reports a selection only when it differs from the one before, also after that one was
  // cleared. So whatever selects or clears here says so itself.
  const select = (from: number, to: number) => {
    terminal.select(from % terminal.cols, Math.floor(from / terminal.cols), to - from + 1)
    events.selected(true)
  }
  const touching = { capture: true, passive: false, signal: over.signal }
  screen.addEventListener(
    'touchstart',
    (event) => {
      clearTimeout(rest)
      word = undefined
      if (event.touches.length === 2)
        pinch = { spread: spread(event), size: terminal.options.fontSize! }
      if (event.touches.length !== 1) return
      const [touch] = event.touches
      began = { x: touch.clientX, y: touch.clientY }
      rest = setTimeout(() => {
        const cell = at(touch)
        const text = terminal.buffer.active
          .getLine(Math.floor(cell / terminal.cols))
          ?.translateToString(false)
        const column = cell % terminal.cols
        const blank = (index: number) => !text || !text[index]?.trim()
        let [from, to] = [column, column]
        if (!blank(column)) {
          while (from > 0 && !blank(from - 1)) from--
          while (to < terminal.cols - 1 && !blank(to + 1)) to++
        }
        word = { from: cell - column + from, to: cell - column + to }
        select(word.from, word.to)
      }, 450)
    },
    touching
  )
  screen.addEventListener(
    'touchmove',
    (event) => {
      const [touch] = event.touches
      if (pinch && event.touches.length === 2) {
        textSize((pinch.size * spread(event)) / pinch.spread)
      } else if (word) {
        const cell = at(touch)
        select(Math.min(word.from, cell), Math.max(word.to, cell))
      } else {
        if (began && Math.hypot(touch.clientX - began.x, touch.clientY - began.y) > 10)
          clearTimeout(rest)
        return
      }
      event.preventDefault()
      event.stopPropagation()
    },
    touching
  )
  const lifted = (event: TouchEvent) => {
    clearTimeout(rest)
    if (pinch && event.touches.length < 2) {
      pinch = undefined
      events.sized(terminal.options.fontSize!)
    }
    if (!word) return
    word = undefined
    until = performance.now() + 400
    // Lifting the finger ends the selection. It is not a tap, which would open the keyboard.
    event.preventDefault()
  }
  screen.addEventListener('touchend', lifted, touching)
  screen.addEventListener('touchcancel', lifted, touching)
  // Safari would zoom the whole page instead.
  screen.addEventListener('gesturestart', (event) => event.preventDefault(), touching)
  // A finger that rests is also the browser's sign to press a mouse button there and open a menu.
  // xterm would begin a selection of its own at that press, and lose the one just made.
  for (const made of ['mousedown', 'mouseup', 'click', 'contextmenu'])
    screen.addEventListener(
      made,
      (event) => {
        if (!word && performance.now() > until) return
        event.preventDefault()
        event.stopPropagation()
      },
      touching
    )
  terminal.onSelectionChange(() => events.selected(terminal.hasSelection()))

  let observer: ResizeObserver | undefined
  queueMicrotask(() => {
    terminal.open(screen)
    // Below 16 px iOS zooms the whole page as soon as the keyboard opens.
    const input = terminal.textarea
    input?.setAttribute('autocapitalize', 'off')
    input?.setAttribute('autocorrect', 'off')
    input?.setAttribute('autocomplete', 'off')
    input?.setAttribute('spellcheck', 'false')
    let last = ''
    observer = new ResizeObserver(() => {
      const size = fit.proposeDimensions()
      if (!size || `${size.cols}x${size.rows}` === last) return
      last = `${size.cols}x${size.rows}`
      events.resized()
    })
    observer.observe(screen)
  })
  return {
    element: screen,
    keys,
    write(bytes, old, drawn) {
      if (old) terminal.write('', () => again++)
      terminal.write(bytes, () => {
        if (old) again--
        drawn()
      })
    },
    note: (text) => terminal.write(`\r\n\x1b[2m${text}\x1b[0m\r\n`),
    fit() {
      const size = fit.proposeDimensions()
      if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return
      const bounded = {
        cols: Math.min(500, Math.max(20, size.cols)),
        rows: Math.min(300, Math.max(5, size.rows))
      }
      terminal.resize(bounded.cols, bounded.rows)
      return bounded
    },
    editable(on) {
      terminal.options.disableStdin = !on
      keys.toggleAttribute('inert', !on)
    },
    focus: () => terminal.focus(),
    moreKeys,
    textSize,
    async copy() {
      const text = terminal.getSelection()
      terminal.clearSelection()
      events.selected(false)
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => false
      )
    },
    dispose() {
      over.abort()
      clearTimeout(rest)
      observer?.disconnect()
      terminal.dispose()
    }
  }
}
