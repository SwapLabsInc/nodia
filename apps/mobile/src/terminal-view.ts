import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { Bytes } from '../../../src/access/protocol/bytes'
import { h } from './dom'

const light = {
  background: '#ffffff',
  foreground: '#1b1f24',
  cursor: '#1f5fbf',
  cursorAccent: '#ffffff',
  selectionBackground: '#cfe0fb',
  black: '#1b1f24',
  red: '#b42318',
  green: '#1a7f37',
  yellow: '#8a5a00',
  blue: '#1f5fbf',
  magenta: '#8250df',
  cyan: '#0f6f78',
  white: '#5b646e',
  brightBlack: '#5b646e',
  brightRed: '#cf222e',
  brightGreen: '#1a7f37',
  brightYellow: '#8a5a00',
  brightBlue: '#1f5fbf',
  brightMagenta: '#8250df',
  brightCyan: '#0f6f78',
  brightWhite: '#1b1f24'
}
const dark = {
  background: '#101214',
  foreground: '#e4e7eb',
  cursor: '#8ab4f8',
  cursorAccent: '#101214',
  selectionBackground: '#2c4468',
  black: '#2a2f36',
  red: '#ff8a80',
  green: '#7ee0a1',
  yellow: '#f0c674',
  blue: '#8ab4f8',
  magenta: '#d0a9f5',
  cyan: '#7fd6dc',
  white: '#c5cad1',
  brightBlack: '#8b949e',
  brightRed: '#ffb3ab',
  brightGreen: '#a6f0bf',
  brightYellow: '#ffdf9e',
  brightBlue: '#b3cdfb',
  brightMagenta: '#e2c8fa',
  brightCyan: '#a9e8ec',
  brightWhite: '#ffffff'
}
const scheme = matchMedia('(prefers-color-scheme: dark)')

export type TerminalView = {
  element: HTMLElement
  write: (bytes: Bytes, drawn: () => void) => void
  note: (text: string) => void
  fit: () => { cols: number; rows: number } | undefined
  editable: (on: boolean) => void
  focus: () => void
  dispose: () => void
}

export function terminalView(type: (text: string) => void, resized: () => void): TerminalView {
  const terminal = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", Menlo, "Roboto Mono", "DejaVu Sans Mono", monospace',
    fontSize: 13,
    lineHeight: 1.15,
    scrollback: 4000,
    overviewRuler: { width: 8 },
    cursorBlink: false,
    screenReaderMode: false,
    macOptionIsMeta: true,
    theme: scheme.matches ? dark : light
  })
  // A program may not reach the clipboard, open addresses or rename anything outside its own screen.
  terminal.parser.registerOscHandler(52, () => true)
  terminal.parser.registerOscHandler(8, () => true)
  terminal.options.linkHandler = { activate: () => {} }
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  const screen = h('div', { class: 'screen' })
  const recolor = () => (terminal.options.theme = scheme.matches ? dark : light)
  scheme.addEventListener('change', recolor)

  let control = false
  const controlKey = h('button', { class: 'key', attrs: { 'aria-pressed': 'false' } }, 'Ctrl')
  const setControl = (on: boolean) => {
    control = on
    controlKey.setAttribute('aria-pressed', String(on))
  }
  const send = (text: string) => {
    if (control && text.length === 1) {
      const code = text.toUpperCase().charCodeAt(0)
      if (code >= 0x40 && code < 0x60) text = String.fromCharCode(code & 0x1f)
      setControl(false)
    }
    type(text)
  }
  terminal.onData(send)
  // Keeps the on-screen keyboard open while its helper keys are used.
  const key = (label: string, name: string, run: () => void) => {
    const element = h('button', { class: 'key', attrs: { 'aria-label': name } }, label)
    element.addEventListener('pointerdown', (event) => event.preventDefault())
    element.addEventListener('click', run)
    return element
  }
  controlKey.addEventListener('pointerdown', (event) => event.preventDefault())
  controlKey.addEventListener('click', () => setControl(!control))
  const arrow = (letter: string) => () =>
    send((terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + letter)
  const keys = h(
    'div',
    { class: 'keys', attrs: { role: 'toolbar', 'aria-label': 'Terminal keys' } },
    key('Esc', 'Escape', () => send('\x1b')),
    key('Tab', 'Tab', () => send('\t')),
    controlKey,
    key('^C', 'Interrupt, control C', () => send('\x03')),
    key('←', 'Left', arrow('D')),
    key('↓', 'Down', arrow('B')),
    key('↑', 'Up', arrow('A')),
    key('→', 'Right', arrow('C')),
    key('Paste', 'Paste', () => {
      navigator.clipboard.readText().then(
        (text) => terminal.paste(text),
        () => {}
      )
    })
  )
  const element = h('div', { class: 'terminal' }, screen, keys)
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
      resized()
    })
    observer.observe(screen)
  })
  return {
    element,
    write: (bytes, drawn) => terminal.write(bytes, drawn),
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
    dispose() {
      scheme.removeEventListener('change', recolor)
      observer?.disconnect()
      terminal.dispose()
    }
  }
}
