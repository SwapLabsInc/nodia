import { z } from 'zod'
import { target } from '../../../src/access/protocol/schema'
import { amend, load } from './storage'

// Every key the terminal can show. The first grid holds eleven of them beside the keyboard key, and
// the second grid holds the rest, so no choice here can take a key away.
export const keyNames = [
  'esc',
  'tab',
  'ctrl',
  'up',
  'shift',
  'alt',
  'paste',
  'left',
  'down',
  'right',
  'enter',
  'home',
  'end',
  'pgup',
  'pgdn',
  '^c',
  '^d',
  '^z',
  '^l',
  '|',
  '~',
  '/',
  '-'
] as const
export type KeyName = (typeof keyNames)[number]
export const keyLabels: Record<KeyName, string> = {
  esc: 'Esc',
  tab: 'Tab',
  ctrl: 'Ctrl',
  up: '↑',
  shift: 'Shift',
  alt: 'Alt',
  paste: 'Paste',
  left: '←',
  down: '↓',
  right: '→',
  enter: 'Enter',
  home: 'Home',
  end: 'End',
  pgup: 'PgUp',
  pgdn: 'PgDn',
  '^c': '^C',
  '^d': '^D',
  '^z': '^Z',
  '^l': '^L',
  '|': '|',
  '~': '~',
  '/': '/',
  '-': '-'
}
export const firstGrid = 11
export const textSizes = { min: 9, max: 24 }

const defaults = {
  theme: 'system' as 'system' | 'light' | 'dark',
  terminal: 'app' as 'app' | 'dark',
  textSize: 13,
  awake: false,
  // The view of a session that was chosen last: its conversation or its terminal.
  view: 'chat' as 'chat' | 'terminal',
  keys: keyNames.slice(0, firstGrid) as KeyName[],
  sort: 'recent' as 'recent' | 'name',
  pinned: [] as string[],
  // Workspaces opened on this phone, newest first.
  recent: [] as string[],
  folded: [] as string[]
}
export type Options = typeof defaults

const workspaces = (most: number) => z.array(target.shape.workspace).max(most)
// Each value stands alone. One that is unknown or damaged becomes its default and the rest stay.
const shape: { [K in keyof Options]: z.ZodType<Options[K]> } = {
  theme: z.enum(['system', 'light', 'dark']),
  terminal: z.enum(['app', 'dark']),
  textSize: z.number().int().min(textSizes.min).max(textSizes.max),
  awake: z.boolean(),
  view: z.enum(['chat', 'terminal']),
  keys: z
    .array(z.enum(keyNames))
    .max(firstGrid)
    .refine((keys) => new Set(keys).size === keys.length),
  sort: z.enum(['recent', 'name']),
  pinned: workspaces(32),
  recent: workspaces(16),
  folded: z.array(z.string().max(20)).max(8)
}
export function read(stored: unknown): Options {
  const record = z.looseObject({ v: z.literal(1) }).safeParse(stored)
  const values: Record<string, unknown> = record.success ? record.data : {}
  const one = <K extends keyof Options>(key: K): Options[K] => {
    const parsed = shape[key].safeParse(values[key])
    return parsed.success ? parsed.data : defaults[key]
  }
  return Object.fromEntries(
    Object.keys(defaults).map((k) => [k, one(k as keyof Options)])
  ) as Options
}

export let options: Options = { ...defaults }
const listeners = new Set<() => void>()
export const onOptions = (listener: () => void, signal: AbortSignal) => {
  listeners.add(listener)
  signal.addEventListener('abort', () => listeners.delete(listener))
}
// Storage that cannot be read is no reason not to start. The app then looks as it does by default.
export async function loadOptions() {
  options = read(await load('options').catch(() => undefined))
  paint()
}
export function setOption<K extends keyof Options>(key: K, value: Options[K]) {
  if (JSON.stringify(options[key]) === JSON.stringify(value)) return
  options = read({ v: 1, ...options, [key]: value })
  // Only this value: the others are whatever is stored now, also by another tab or a later version.
  const mine = options[key]
  void amend('options', (stored) => ({
    ...(stored instanceof Object ? stored : {}),
    v: 1,
    [key]: mine
  })).catch(() => {})
  paint()
  for (const listener of listeners) listener()
}

const canvas = { light: '#ffffff', dark: '#0b0b0d' }
// The page follows the phone unless a theme was chosen. The bar around it follows the page.
function paint() {
  const { theme } = options
  const root = document.documentElement
  if (theme === 'system') delete root.dataset.theme
  else root.dataset.theme = theme
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) {
    const own = meta.media.includes('dark') ? 'dark' : 'light'
    meta.content = canvas[theme === 'system' ? own : theme]
  }
}
const dark = matchMedia('(prefers-color-scheme: dark)')
export const isDark = () => (options.theme === 'system' ? dark.matches : options.theme === 'dark')
export const onScheme = (listener: () => void, signal: AbortSignal) =>
  dark.addEventListener('change', listener, { signal })
