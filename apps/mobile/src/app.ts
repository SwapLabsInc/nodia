import { normalizeCode, readInvitation } from '../../../src/access/protocol/pairing'
import { hex, random } from '../../../src/access/protocol/bytes'
import {
  AccessFault,
  label as labelSchema,
  type FaultCode,
  type Invitation,
  relayed,
  type OperationView,
  type Reply,
  type Row,
  type TerminalInfo
} from '../../../src/access/protocol/schema'
import { retryDelay } from '../../../src/access/protocol/limits'
import { ago, button, change, day, duration, h, press } from './dom'
import { icon, mark, type IconName } from './icons'
import { Network, Refused, openDirectory, usesTailscale, type Directory } from './network'
import { loadOptions, onOptions, options, setOption } from './options'
import { defaultRelay, installed, pairOnce, platform, type Way } from './pairing'
import { TerminalSession, type Status } from './session'
import { settingsView } from './settings-view'
import { closeSheet, item, sheet } from './sheet'
import {
  adopt,
  forget,
  load,
  loadPaired,
  newDevice,
  openDevice,
  whileMine,
  type Device,
  type Paired
} from './storage'

declare const VERSION: string
// `refused`: every address that answered turned this phone away, and none of them proved who it is.
type Freshness = 'checking' | 'fresh' | 'offline' | 'refused'
type Part = Node | string | false | null | undefined
const root = document.getElementById('app')!
const live = h('div', { class: 'visually-hidden', attrs: { 'aria-live': 'polite' } })
document.body.append(live)
// The same words are said once, however often the screen is drawn again. `anew` is for something
// that happened again, such as copying twice.
let said = ''
function announce(text: string, anew = false) {
  if (text === said && !anew) return
  said = text
  live.textContent = ''
  setTimeout(() => (live.textContent = said), 50)
}

let device: Device
let paired: Paired | undefined
let directory: Directory
let network: Network
let freshness: Freshness = 'checking'
let blocked: { title: string; text: string } | undefined
// A workspace that had proven its key said that this phone was removed. That stays true until one
// accepts the phone again or the phone pairs again, however long nobody answers in between.
let gone = false
// Whether these keys have been paired before. If so, the next pairing is made with new ones.
let pairedBefore = false
let candidate: Device | undefined
let update: ServiceWorker | undefined
// Ends whatever the current screen started: camera, sockets, timers.
let leave = new AbortController()
let current: (() => void) | undefined

function show(...children: Part[]) {
  root.replaceChildren(...(children.filter(Boolean) as Node[]))
}
function screen(render: (signal: AbortSignal) => void) {
  leave.abort()
  leave = new AbortController()
  current = undefined
  closeSheet(false)
  scrollTo(0, 0)
  render(leave.signal)
  // Whoever cannot see the change is taken to it: to the field that wants an answer, or the title.
  const to = root.querySelector<HTMLElement>('[data-focus]') ?? root.querySelector('h1')
  to?.focus({ preventScroll: true })
}
// Puts other content into the screen that is showing. Whoever was on something that is gone now is
// taken to the title, and not left nowhere.
function fill(body: HTMLElement, ...parts: Part[]) {
  const lost = body.contains(document.activeElement)
  body.replaceChildren(...(parts.filter(Boolean) as Node[]))
  if (lost) root.querySelector('h1')?.focus({ preventScroll: true })
}
// Code that is fetched when it is first needed. Where it cannot be, the screen says so and what
// waited for it goes on waiting, instead of a line that says "Connecting…" for ever.
const part = <T>(loading: Promise<T>, line: HTMLElement, over: AbortSignal) =>
  loading.catch(() => {
    if (!over.aborted) {
      line.hidden = false
      line.replaceChildren(
        'This part of the app could not be loaded.',
        button('Load the app again', () => location.reload(), 'quiet')
      )
    }
    return new Promise<T>(() => {})
  })
const heading = (text: string) => h('h1', { attrs: { tabindex: '-1' } }, text)
const back = (run: () => void) => press('Back', icon('back'), run, 'round')
const capsule = (...buttons: Part[]) => h('div', { class: 'capsule' }, ...buttons)
// The top of every screen inside the app: where back leads, what this is, and what else there is.
const top = (title: string, sub: Part, left: Part, ...right: Part[]) =>
  h(
    'header',
    { class: 'top' },
    left,
    h('div', { class: 'title' }, heading(title), sub && h('p', { class: 'sub' }, sub)),
    right.some(Boolean) && capsule(...right)
  )
const waiting = (text: string) => h('p', { class: 'quiet', attrs: { role: 'status' } }, text)
const sentences: Partial<Record<FaultCode, string>> = {
  revoked: 'This phone was removed. Its access has ended.'
}
// A fault that carries nothing but its code has no words a person could read.
function words(error: unknown) {
  const unknown = 'Something went wrong. Try again.'
  if (!(error instanceof AccessFault)) return unknown
  return error.message === error.code ? (sentences[error.code] ?? unknown) : error.message
}
const removed = {
  title: 'This phone was removed',
  text: 'Its access was ended from your computer. To use it again, connect it again.'
}
const refusedLine = new Refused().message

// One thing in the middle of the screen: what happened, and what to do about it.
function message(title: string, text: Part, ...rest: Node[]) {
  const actions = rest.filter((node) => node instanceof HTMLButtonElement)
  screen(() =>
    show(
      h(
        'main',
        { class: 'page center' },
        heading(title),
        h('p', {}, text),
        ...rest.filter((node) => !actions.includes(node as HTMLButtonElement)),
        h('div', { class: 'actions' }, ...actions)
      )
    )
  )
}

// Pairing ----------------------------------------------------------------------------------------

// The relay named by this copy of the app, once that is known. Null means it names none.
let codeRelay: string | null | undefined

// What is connected in Safari stays in Safari.
const homeScreen = () =>
  h(
    'p',
    { class: 'note' },
    'First add Nodia to your Home Screen from the Share menu, then open it from there. What you connect in Safari may not carry over.'
  )
function welcome(problem?: string) {
  screen((signal) => {
    const iphone = /^iP/.test(platform())
    const safari = iphone && !installed()
    const render = () =>
      show(
        h(
          'main',
          { class: 'page center' },
          mark(),
          heading('Connect this phone'),
          h(
            'p',
            {},
            'On the computer with your workspaces, run ',
            h('code', {}, 'nodia pair'),
            ' or choose Pair phone in Orca.'
          ),
          problem && h('p', { class: 'problem', attrs: { role: 'alert' } }, problem),
          safari && homeScreen(),
          h(
            'div',
            { class: 'actions' },
            button('Scan the code', scanning, safari ? '' : 'primary'),
            codeRelay && button('Enter a code instead', () => typing(codeRelay!), 'quiet'),
            // Still connected, as far as anybody has proven. There has to be a way back.
            paired && !blocked && button('Not now', () => list(), 'quiet')
          ),
          // A short code has no room for an address, so without a relay the link has to be opened.
          codeRelay === null &&
            h(
              'p',
              { class: 'small' },
              "Or scan the code with your phone's camera app and open the link it shows.",
              iphone &&
                installed() &&
                ' On an iPhone that link may open in Safari instead of this app.'
            ),
          safari && h('p', { class: 'small' }, 'You can still connect in Safari for now.')
        )
      )
    render()
    if (codeRelay === undefined)
      void defaultRelay().then((relay) => {
        codeRelay = relay
        if (signal.aborted) return
        // Drawn again with what is now known. Whoever was on a button stays on it.
        const on = document.activeElement?.textContent
        render()
        const again = [...root.querySelectorAll('button')].find((b) => b.textContent === on)
        ;(again ?? root.querySelector('h1'))?.focus({ preventScroll: true })
      })
  })
}
function scanning() {
  screen((signal) => {
    const video = h('video', { attrs: { playsinline: true, muted: true, 'aria-label': 'Camera' } })
    video.muted = true
    const hint = h(
      'p',
      { attrs: { 'aria-live': 'polite' } },
      'Point the camera at the code on your computer.'
    )
    show(
      top(
        'Scan the code',
        undefined,
        back(() => welcome())
      ),
      h(
        'main',
        { class: 'page scan' },
        video,
        hint,
        codeRelay && button('Enter a code instead', () => typing(codeRelay!), 'quiet')
      )
    )
    import('./scan')
      .then(({ scan }) =>
        scan(
          video,
          (text) => {
            try {
              const invitation = readInvitation(text, location.origin)
              void pairing({ invitation })
              return true
            } catch (error) {
              hint.textContent = words(error)
              return false
            }
          },
          signal
        )
      )
      .catch(async () => {
        const relay = await defaultRelay()
        if (signal.aborted) return
        if (relay)
          typing(relay, 'Nodia cannot use the camera. Enter the code shown under it instead.')
        else welcome('Nodia cannot use the camera here.')
      })
  })
}
function typing(relay: string, note?: string) {
  screen(() => {
    const code = h('input', {
      type: 'text',
      attrs: {
        id: 'code',
        autocomplete: 'off',
        autocapitalize: 'characters',
        spellcheck: 'false',
        placeholder: 'XXXX-XXXX',
        maxlength: '12',
        required: true,
        'data-focus': true
      }
    })
    const problem = h('p', { class: 'problem', attrs: { role: 'alert' } })
    const form = h(
      'form',
      {
        class: 'page',
        on: {
          submit: (event) => {
            event.preventDefault()
            try {
              void pairing({ code: normalizeCode(code.value), relay })
            } catch (error) {
              problem.textContent = words(error)
            }
          }
        }
      },
      note && h('p', {}, note),
      h('label', { attrs: { for: 'code' } }, 'Code'),
      code,
      problem,
      h('button', { class: 'button primary', type: 'submit' }, 'Connect')
    )
    show(
      top(
        'Enter the code',
        undefined,
        back(() => welcome())
      ),
      form
    )
  })
}
function asked(invitation: Invitation, already: boolean) {
  message(
    already ? 'Connect to another computer?' : 'Connect this phone?',
    already
      ? 'This phone is already connected. Going on replaces that connection. Only do this if you just started pairing on your own computer.'
      : 'Only go on if you just started pairing on your own computer.',
    ...(/^iP/.test(platform()) && !installed() ? [homeScreen()] : []),
    button('Connect', () => void pairing({ invitation }), 'primary'),
    button('Not now', () => location.reload(), 'quiet')
  )
}
const phoneName = () => {
  const named = labelSchema.safeParse(platform() === 'Browser' ? 'Web browser' : `My ${platform()}`)
  return named.success ? named.data : 'Phone'
}
async function pairing(way: Way) {
  // After a removal the owner refuses the old keys for weeks, so a phone that was paired before asks
  // with keys the owner has never seen. They take the place of the old ones only when the owner has
  // approved. Until then the old pairing is untouched, and a lost reply asks again with these.
  const who = pairedBefore ? (candidate ??= await newDevice()) : device
  let finished = false
  screen((signal) => {
    const digits = h('p', { class: 'digits', attrs: { 'aria-live': 'assertive' } })
    const hint = h('p', {}, 'Connecting to your computer…')
    show(
      h(
        'main',
        { class: 'page center' },
        mark(),
        heading('Connect this phone'),
        digits,
        hint,
        h(
          'div',
          { class: 'actions' },
          button('Cancel', () => welcome(), 'quiet')
        )
      )
    )
    const attempt = async () => {
      // A lost reply is not a lost pairing. The same keys may ask again for a while.
      for (let tries = 0; ; tries++) {
        try {
          return await pairOnce(
            way,
            who,
            phoneName(),
            (shown) => {
              digits.textContent = shown.slice(0, 3) + ' ' + shown.slice(3)
              hint.textContent =
                'Check that your computer shows the same number, then approve there.'
            },
            signal
          )
        } catch (error) {
          const lost = error instanceof AccessFault && error.code === 'unavailable'
          if (signal.aborted || !lost || !digits.textContent || tries === 4) throw error
          await new Promise((resolve) => setTimeout(resolve, 1000 * (tries + 1)))
        }
      }
    }
    attempt().then(
      async (result) => {
        const { snapshot } = result.directory.verified
        try {
          await adopt(who, result.paired, { value: snapshot, checkedAt: Date.now() })
        } catch {
          if (signal.aborted) return
          return welcome(
            'Your computer approved this phone, but this browser could not store the connection. Make room or leave private browsing, then connect again. If you do not, remove this phone on the computer with nodia devices.'
          )
        }
        device = who
        candidate = undefined
        void navigator.storage?.persist?.()
        finished = true
        enter(result.paired, result.directory)
      },
      (error) => {
        if (!signal.aborted && !finished) welcome(words(error))
      }
    )
  })
}

// Workspaces -------------------------------------------------------------------------------------

// Writes something that belongs to the pairing this tab works with. If another tab has paired
// again meanwhile, nothing is written and this tab loads what is stored now.
async function keep(write: (store: IDBObjectStore) => void) {
  if (await whileMine(paired!, write)) return
  location.reload()
  await new Promise(() => {})
}
// A workspace learns of a phone when it has stored the list that names it. Until then it turns the
// phone away exactly as it would a removed one, so for this long after connecting a refusal is
// taken to mean "not yet" and is asked about again soon.
const settleMs = 120_000
const settleEveryMs = 3000
const settling = () => paired !== undefined && Date.now() - paired.pairedAt < settleMs
let settled: ReturnType<typeof setTimeout> | undefined
function enter(next: Paired, found: Directory) {
  // Nothing that was true of an earlier pairing is true of this one.
  if (paired) network.reset()
  blocked = undefined
  gone = false
  freshness = 'checking'
  misses = 0
  lookedAt = 0
  sessions.clear()
  paired = next
  pairedBefore = true
  directory = found
  network = new Network(device, next, () => directory)
  network.onchange = () => {
    current?.()
    redraw?.()
  }
  clearTimeout(settled)
  settled = setTimeout(() => current?.(), Math.max(0, next.pairedAt + settleMs - Date.now()))
  list()
  startOver()
}
const lookEveryMs = 30_000
let refreshing: Promise<void> | undefined
let again: ReturnType<typeof setTimeout> | undefined
let misses = 0
let lookedAt = 0
// Raised whenever everything starts over, so a round that began before then publishes nothing.
let turn = 0
// Counts the rounds, so that each workspace is asked what runs in it once a round.
let round = 0
// The one place that decides whether anything may be asked: only while the app is in front and the
// list is what it shows. Not from the background, and not from behind another screen.
const watching = () => document.visibilityState === 'visible' && current !== undefined
const gettingReady = () =>
  settling() && directory.view.rows.some((row) => network.reach(row) === 'refused')
// Soon when nothing answered, now and then when something did, also when all it said was no.
function lookAgain() {
  clearTimeout(again)
  if (!paired || blocked) return
  const wait =
    freshness === 'checking'
      ? 0
      : freshness === 'offline'
        ? 1000 + retryDelay(misses)
        : Math.max(0, lookedAt + (gettingReady() ? settleEveryMs : lookEveryMs) - Date.now())
  again = setTimeout(() => void refresh(), wait)
}
// Whatever was being asked, and whatever was waiting to be, ends at once.
function standDown() {
  clearTimeout(again)
  turn++
  refreshing = undefined
  callOff()
  network.rest()
}
// Rows on screen are the only ones asked whether they answer, each at its own address. A group
// that is folded stands for its rows while its heading is on screen. A search stands for none.
function watch() {
  if (!watching()) return
  const rows = new Map(directory.view.rows.map((row) => [row.workspace, row]))
  const listed = root.querySelectorAll<HTMLElement>('li[data-workspace]:not([hidden])')
  const seen = [...listed].flatMap((element) => {
    const shown = element.offsetParent ? element : element.closest('section')!
    const { top, bottom } = shown.getBoundingClientRect()
    const row = rows.get(element.dataset.workspace!)
    return row && bottom > 0 && top < innerHeight ? [row] : []
  })
  network.look(seen)
  survey(seen.filter((row) => network.reach(row) === 'online' && facts(row).mayOpen))
}

// What runs in a workspace, as far as it has said so itself. Kept only while the app is open, and
// only ever what a workspace answered: a count that nobody gave is not shown.
type Summary = { running: number; working: boolean; waiting: boolean }
const sessions = new Map<string, Summary>()
// The round in which each workspace last answered, or could not be asked.
const surveyed = new Map<string, number>()
type Poll = { answer: Promise<TerminalInfo[]>; stop: AbortController }
// Those waiting to be asked and those being asked. A workspace is in at most one of the two.
let asking: Row[] = []
const polls = new Map<string, Poll>()
const life = (row: Row) => row.workspace + '/' + row.incarnation
const kinds = { shell: 'Shell', claude: 'Claude', codex: 'Codex', task: 'Task' }
type Kind = 'shell' | 'claude' | 'codex'
// An agent reports its own work. One that says it has stopped is waiting for its person. A shell
// reports nothing, and nothing is claimed for it.
const waits = (t: TerminalInfo) =>
  t.activity === 'idle' && (t.kind === 'claude' || t.kind === 'codex')
const summarize = (terminals: TerminalInfo[]): Summary => {
  const running = terminals.filter((t) => t.state === 'running')
  return {
    running: running.length,
    working: running.some((t) => t.activity === 'active'),
    waiting: running.some(waits)
  }
}
const listTerminals = (row: Row, stop: AbortSignal) =>
  network
    .runtime(row, stop)
    .then((channel) => channel.call('terminal.list', {}).finally(() => channel.close()))
// Each online workspace on screen is asked once a round, two at a time. It counts as asked when
// it has answered, so an answer that was called off is asked for again.
function survey(rows: Row[]) {
  for (const row of rows) {
    const id = life(row)
    if (surveyed.get(id) === round || polls.has(id) || asking.some((r) => life(r) === id)) continue
    asking.push(row)
  }
  while (polls.size < 2 && asking.length) {
    const row = asking.shift()!
    const id = life(row)
    const asked = round
    const stop = new AbortController()
    const poll = { answer: listTerminals(row, stop.signal), stop }
    polls.set(id, poll)
    // Called off, or taken over by somebody who opened the workspace: then nothing is published.
    const mine = () => polls.get(id) === poll
    poll.answer
      .then(
        (terminals) => {
          if (mine()) sessions.set(id, summarize(terminals))
        },
        (error: unknown) => {
          if (!mine()) return
          sessions.delete(id)
          // Only the workspace itself, with its key proven, gets this far with that word.
          if (error instanceof AccessFault && error.code === 'revoked') removal()
        }
      )
      .finally(() => {
        if (!mine()) return
        polls.delete(id)
        surveyed.set(id, asked)
        current?.()
        survey([])
      })
  }
}
// Ends every poll at once: those waiting, and the connections of those under way.
function callOff() {
  asking = []
  for (const { stop } of polls.values()) stop.abort()
  polls.clear()
}
// Opening comes first. A workspace that is being asked at this moment is not connected to a second
// time: whoever opens it takes the answer that is already on its way.
function takeOver(row: Row) {
  const poll = polls.get(life(row))
  polls.delete(life(row))
  return poll
}
function refresh(): Promise<void> {
  clearTimeout(again)
  if (!paired || !watching()) return Promise.resolve()
  const mine = turn
  return (refreshing ??= (async () => {
    let saving = Promise.resolve()
    round++
    try {
      // Every answer is shown as it arrives. The slowest place asked does not hold up the first.
      const asked = network.refresh((found) => {
        if (mine !== turn) return
        directory = found ?? { ...directory, checkedAt: Date.now() }
        freshness = 'fresh'
        const { verified, checkedAt } = directory
        const list = { value: verified.snapshot, checkedAt }
        // Not being able to store it says nothing about who answered. The next answer tries again.
        saving = saving.then(() => keep((store) => store.put(list, 'snapshot'))).catch(() => {})
        current?.()
      })
      watch()
      const { answered, accepted, refused, trust, revoked } = await asked
      await saving
      if (mine !== turn) return
      freshness = answered ? 'fresh' : refused ? 'refused' : 'offline'
      if (revoked) removal()
      else if (accepted && gone) {
        gone = false
        void keep((store) => store.delete('removed')).catch(() => {})
      }
      blocked = gone
        ? removed
        : trust && {
            title: 'This list cannot be trusted',
            text:
              trust.code === 'rollback'
                ? 'Your computer started over with new keys. Connect this phone again.'
                : 'Two different versions of your workspace list claim to be the same one. Nodia kept the version it already had. Check your computer, then connect again.'
          }
    } catch {
      if (mine === turn) freshness = 'offline'
    } finally {
      if (mine === turn) {
        refreshing = undefined
        lookedAt = Date.now()
        misses = freshness === 'offline' ? misses + 1 : 0
        current?.()
        lookAgain()
      }
    }
  })())
}
function removal() {
  gone = true
  blocked = removed
  void keep((store) => store.put(true, 'removed')).catch(() => {})
}
// After the background, or when somebody asks: drop every socket and what was known about who
// answers, and ask afresh.
function startOver() {
  turn++
  refreshing = undefined
  callOff()
  network.reset()
  misses = 0
  freshness = 'checking'
  current?.()
  void refresh()
}
const canAttach = () => directory.view.scopes.includes('attach')
const expired = () =>
  Date.now() >= Math.min(directory.view.until, directory.verified.manifest.expiresAt)

const seen: Record<Row['observed']['value'], string> = {
  running: 'running',
  paused: 'paused',
  terminated: 'gone',
  transition: 'starting or stopping',
  unknown: 'in an unknown state'
}
const count = (running: number) =>
  running === 0 ? 'No sessions' : running === 1 ? '1 session' : `${running} sessions`
// The four facts stay separate: what was last seen, whether it answers, what is allowed, how old
// this is. `state` is only about whether it answers. `ready` is a refusal too early to mean one.
function facts(row: Row) {
  const { observed, capabilities } = row
  const reach = network.reach(row)
  const state = reach ?? 'checking'
  const ready = state === 'refused' && settling()
  const allowed = !blocked && !expired()
  const mayOpen = canAttach() && capabilities.attach && allowed
  const summary = state === 'online' ? sessions.get(life(row)) : undefined
  let reason: string | undefined
  if (!canAttach()) reason = 'This phone can see the list only.'
  else if (!capabilities.attach)
    reason =
      observed.value === 'paused'
        ? 'Joins the next time you start it from your computer.'
        : 'Not set up for phones yet.'
  else if (state === 'silent')
    reason =
      capabilities.wake && network.canStart()
        ? undefined
        : observed.value === 'paused' || observed.value === 'running'
          ? 'If it is paused, resume it from your computer.'
          : undefined
  return {
    state,
    ready,
    allowed,
    mayOpen,
    // Not known to be out of reach. Whether it really opens is found out by opening it.
    openable: mayOpen && (state === 'online' || state === 'checking'),
    mayStart:
      state === 'silent' &&
      capabilities.wake &&
      network.canStart() &&
      directory.view.scopes.includes('wake') &&
      allowed,
    summary,
    reason,
    short:
      state === 'checking'
        ? 'Checking…'
        : state === 'online'
          ? summary
            ? count(summary.running)
            : 'Online'
          : ready
            ? 'Getting ready'
            : state === 'refused'
              ? 'Refused'
              : // Only what the provider itself read says paused. It is how the machine was last seen.
                observed.value === 'paused' && observed.source === 'provider'
                ? 'Paused'
                : 'Not reachable',
    long:
      state === 'checking'
        ? 'Checking the connection…'
        : state === 'online'
          ? 'Online'
          : ready
            ? 'Getting ready. A workspace needs a minute or two before it lets a newly connected phone in.'
            : state === 'refused'
              ? refusedLine
              : usesTailscale(row)
                ? "Can't reach it. Check that Tailscale is on."
                : "Can't reach it right now",
    // What the registry says was never read from the machine, and its time is that of creation.
    lastSeen:
      `Last seen ${seen[observed.value]}` +
      (observed.source === 'registry' ? '' : `, ${ago(observed.at)}`)
  }
}
const providers = { docker: 'Docker', ssh: 'SSH', luxor: 'Luxor' }
const describe = (row: Row) => `${providers[row.provider]} · ${row.workspace.slice(-4)}`
const sameTarget = (a: Row, b: Row) =>
  a.workspace === b.workspace && a.incarnation === b.incarnation
// The newest the list says about a workspace that some sheet was opened for. Nothing, once it has
// left the list: then what was known about it is not said of it any more.
const latest = (row: Row) => directory.view.rows.find((r) => sameTarget(r, row))
const departed = () => ({
  key: 'departed',
  parts: [h('p', {}, 'This workspace is not in your list any more.')]
})
const pinned = (row: Row) => options.pinned.includes(row.workspace)
const remember = (row: Row) =>
  setOption(
    'recent',
    [row.workspace, ...options.recent.filter((w) => w !== row.workspace)].slice(0, 16)
  )

// Where a row stands in the list. Only what a workspace has said about itself moves it out of
// Idle. The last group is for those that cannot be used now, whether they said nothing or said no:
// the row says which.
const groups = [
  ['needs', 'Needs input'],
  ['working', 'Working'],
  ['idle', 'Idle'],
  ['unreachable', 'Not available']
] as const
type Group = (typeof groups)[number][0]
function groupOf(row: Row): Group | undefined {
  const { state, ready, summary } = facts(row)
  // Not known yet, so it stays where it was.
  if (state === 'checking' || ready) return
  if (state !== 'online') return 'unreachable'
  return summary?.waiting ? 'needs' : summary?.working ? 'working' : 'idle'
}

let rowIds = 0
// One row of the list. It is built once and afterwards changed only where something differs, so the
// focus and a finger that is already on a button survive every new answer.
function rowView() {
  let row: Row
  const id = 'row-' + ++rowIds
  const name = h('h2')
  const glyph = h('span', { class: 'glyph' })
  const provider = h('span')
  const state = h('span', { class: 'state' })
  const line = h('p', { class: 'line', attrs: { id } }, provider, state)
  // The whole row is this one button, stretched over it. The name stays a heading beside it.
  const open = h('button', { class: 'open', attrs: { 'aria-describedby': id } })
  open.addEventListener('click', () => (facts(row).openable ? workspace(row) : details(row)))
  const more = press('', icon('menu'), () => details(row), 'more')
  const element = h(
    'li',
    { class: 'row' },
    glyph,
    h('div', { class: 'what' }, name, line),
    open,
    more
  )
  const view = {
    element,
    open,
    group: 'idle' as Group,
    update(next: Row) {
      row = next
      const { state: reach, ready, openable, short } = facts(row)
      const set = (key: string, value: string) => {
        if (element.dataset[key] !== value) element.dataset[key] = value
      }
      set('workspace', row.workspace)
      set('reach', ready ? 'ready' : reach)
      // Where it runs is the row's picture, with the dot for whether it answers.
      if (glyph.dataset.kind !== row.provider) {
        glyph.dataset.kind = row.provider
        glyph.replaceChildren(icon(row.provider), h('span', { class: 'dot' }))
      }
      change(provider, { text: providers[row.provider] })
      change(name, { text: row.label })
      change(state, { text: short })
      change(open, { label: openable ? `Open ${row.label}` : `About ${row.label}` })
      change(more, { label: `More for ${row.label}` })
      change(element, { class: options.recent[0] === row.workspace ? 'row last' : 'row' })
      view.group = groupOf(row) ?? view.group
    }
  }
  return view
}
type RowView = ReturnType<typeof rowView>

// Moves a row to its place. Where the browser can, it stays the same live element throughout, and
// where it cannot, whoever was on it is put back on it.
function place(parent: HTMLElement, element: HTMLElement, before: Element | null) {
  const moving = parent as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }
  if (moving.moveBefore && element.isConnected) return moving.moveBefore(element, before)
  const on = element.contains(document.activeElement)
    ? (document.activeElement as HTMLElement)
    : null
  parent.insertBefore(element, before)
  on?.focus({ preventScroll: true })
}

// Set while a sheet shows something that new answers can change.
let redraw: (() => void) | undefined
let listAt = 0

function list(from?: Row) {
  screen((signal) => {
    const notice = h('section', { class: 'notice' })
    let noticed: string | undefined
    const fresh = h('p', { class: 'sub' })
    const asking = press('Refresh', icon('refresh'), startOver)
    const views = new Map<string, RowView>()
    const none = h(
      'div',
      { class: 'empty' },
      h('h2', {}, 'No workspaces yet'),
      h('p', {}, 'When you create one on your computer, it appears here by itself.'),
      button('Refresh', startOver)
    )
    const unmatched = h('p', { class: 'empty' }, 'No workspace has that in its name.')
    const newer = h(
      'div',
      { class: 'newer' },
      h('span', {}, 'A new version of this app is ready.'),
      button('Update', activate, 'quiet')
    )
    const section = (id: string, label: string) => {
      const rows = h('ul', { class: 'rows', attrs: { id: 'group-' + id } })
      const total = h('span', { class: 'count' })
      const fold = h(
        'button',
        { class: 'fold', attrs: { 'aria-controls': rows.id } },
        h('span', { class: 'ring ' + id }),
        h('span', {}, label),
        total,
        icon('fold', 'small')
      )
      fold.addEventListener('click', () => {
        const folded = options.folded.filter((g) => g !== id)
        setOption('folded', folded.length === options.folded.length ? [...folded, id] : folded)
      })
      return { id, rows, total, fold, element: h('section', { class: 'group' }, fold, rows) }
    }
    const sections = [
      section('pinned', 'Pinned'),
      ...groups.map(([id, label]) => section(id, label))
    ]
    let query = ''
    const find = h('input', {
      type: 'search',
      attrs: {
        'aria-label': 'Search workspaces',
        placeholder: 'Search',
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
        enterkeyhint: 'search'
      }
    })
    const finding = h(
      'div',
      { class: 'finding' },
      find,
      press('Close search', icon('close'), () => search(false))
    )
    finding.hidden = true
    const search = (on: boolean) => {
      finding.hidden = !on
      if (!on) find.value = query = ''
      current?.()
      if (on) find.focus()
      else searching.focus({ preventScroll: true })
    }
    find.addEventListener('input', () => {
      query = find.value.trim().toLowerCase()
      current?.()
    })
    find.addEventListener('keydown', (event) => event.key === 'Escape' && search(false))
    const searching = press('Search', icon('search'), () => search(finding.hidden))
    show(
      h(
        'header',
        { class: 'top' },
        mark(),
        h('div', { class: 'title' }, h('p', { class: 'name' }, 'Nodia'), fresh),
        capsule(asking)
      ),
      h(
        'main',
        { class: 'list' },
        finding,
        notice,
        // The groups say what is here. The title is for whoever hears the screen and cannot see it.
        h('h1', { class: 'visually-hidden', attrs: { tabindex: '-1' } }, 'Workspaces'),
        ...sections.map((s) => s.element),
        none,
        unmatched,
        newer
      ),
      h(
        'nav',
        { class: 'float', attrs: { 'aria-label': 'Nodia' } },
        capsule(
          searching,
          press('Settings', icon('settings'), settings),
          press('More', icon('more'), listMenu)
        ),
        press('Start something new', icon('plus'), starter, 'add')
      )
    )
    const render = () => {
      const say = blocked
        ? { ...blocked, action: 'again' }
        : expired()
          ? {
              title: 'Access has ended',
              text: `It ended on ${day(directory.view.until)}, because your computer has not renewed it. Use Nodia on your computer, then refresh.`,
              action: 'refresh'
            }
          : freshness === 'refused' && !settling()
            ? {
                title: 'This phone may have been removed',
                text: 'Every workspace that answered refused this phone. It may have been removed on your computer.',
                action: 'again'
              }
            : // With no workspace there is nobody to answer, and nothing to say about that.
              freshness === 'offline' && directory.view.rows.length
              ? {
                  title: 'Nothing answered',
                  text: `This list is from ${day(directory.checkedAt)}. Check that this phone is online.`,
                  action: 'refresh'
                }
              : undefined
      const saying = JSON.stringify(say ?? null)
      if (saying !== noticed) {
        noticed = saying
        notice.replaceChildren(
          ...(say
            ? [
                h('h2', {}, say.title),
                h('p', {}, say.text),
                say.action === 'again'
                  ? button('Connect again', () => welcome(), 'quiet')
                  : button('Try again', startOver, 'quiet')
              ]
            : [])
        )
        notice.hidden = !say
        // Losing the connection is said quietly. Losing access interrupts.
        notice.setAttribute('role', freshness === 'offline' && !blocked ? 'status' : 'alert')
      }
      const state =
        freshness === 'checking'
          ? 'Checking for changes…'
          : freshness === 'fresh'
            ? `Up to date, ${ago(directory.checkedAt)}`
            : `Not up to date`
      change(fresh, { text: state })
      // Said when it changes, not every time the minutes do.
      announce(state.split(',')[0])
      change(asking, { off: freshness === 'checking' })

      const wanted = directory.view.rows
      const kept = new Set(wanted.map((row) => row.workspace))
      for (const [workspace, view] of views)
        if (!kept.has(workspace)) {
          view.element.remove()
          views.delete(workspace)
        }
      const recent = (row: Row) => {
        const at = options.recent.indexOf(row.workspace)
        return at < 0 ? options.recent.length : at
      }
      const sorted = [...wanted].sort(
        options.sort === 'name'
          ? (a, b) => a.label.localeCompare(b.label)
          : (a, b) => recent(a) - recent(b)
      )
      const placed = new Map<string, RowView[]>(sections.map((s) => [s.id, []]))
      let matches = 0
      for (const row of sorted) {
        let view = views.get(row.workspace)
        if (!view) views.set(row.workspace, (view = rowView()))
        view.update(row)
        const match = !query || row.label.toLowerCase().includes(query)
        change(view.element, { hidden: !match })
        if (!match) continue
        matches++
        placed.get(pinned(row) ? 'pinned' : view.group)!.push(view)
      }
      for (const { id, rows, total, fold, element } of sections) {
        const mine = placed.get(id)!
        mine.forEach((view, index) => {
          if (rows.children[index] !== view.element)
            place(rows, view.element, rows.children[index] ?? null)
        })
        const folded = options.folded.includes(id)
        change(element, { hidden: !mine.length })
        change(rows, { hidden: folded })
        change(total, { text: String(mine.length) })
        if (fold.ariaExpanded !== String(!folded)) fold.ariaExpanded = String(!folded)
      }
      change(none, { hidden: wanted.length > 0 })
      change(unmatched, { hidden: !wanted.length || matches > 0 })
      change(newer, { hidden: !update })
    }
    current = () => {
      render()
      watch()
      redraw?.()
      if (gettingReady() && !refreshing) lookAgain()
    }
    onOptions(() => current?.(), signal)
    let settle: ReturnType<typeof setTimeout> | undefined
    // Other rows are on screen after scrolling, and after the phone was turned.
    const moved = () => {
      clearTimeout(settle)
      settle = setTimeout(watch, 150)
    }
    addEventListener('scroll', moved, { passive: true, signal })
    addEventListener('resize', moved, { signal })
    signal.addEventListener('abort', () => {
      listAt = scrollY
      clearTimeout(settle)
      standDown()
    })
    // Whatever was known is from before the list was left. Every workspace on screen is asked
    // again: by the round that is due anyway after a longer absence, and otherwise now. Not by
    // both, which would connect to each of them twice.
    surveyed.clear()
    const due = freshness !== 'offline' && !gettingReady() && Date.now() >= lookedAt + lookEveryMs
    if (due && !refreshing && !blocked) {
      render()
      void refresh()
    } else current()
    // Back to where the list was, and onto the row that was opened.
    if (from) {
      scrollTo(0, listAt)
      views.get(from.workspace)?.open.setAttribute('data-focus', '')
    }
    lookAgain()
  })
}

// Sheets -----------------------------------------------------------------------------------------

// Draws a sheet again whenever an answer or an option changes what it shows, and only then, so that
// whoever is reading it or has a finger on it is not interrupted for nothing.
function living(title: string, content: () => { key: unknown; parts: Part[] }) {
  const opened = sheet(title)
  let shown: string | undefined
  const draw = () => {
    if (!opened.open) return
    const { key, parts } = content()
    const now = JSON.stringify(key)
    if (now === shown) return
    shown = now
    opened.fill(...parts)
  }
  redraw = draw
  onOptions(draw, leave.signal)
  draw()
}
const named = (element: HTMLElement, label: string) => {
  element.ariaLabel = label
  return element
}
// What these start cannot be taken back from the phone, so a sheet keeps them away from where the
// finger that opened it was.
const startNew = (run: (kind: Kind) => void) =>
  h(
    'div',
    { class: 'new', attrs: { role: 'group', 'aria-label': 'Start something new' } },
    h('span', { class: 'label' }, 'Start new'),
    ...(['shell', 'claude', 'codex'] as const).map((kind) =>
      button(kinds[kind], () => run(kind), '', { 'data-final': true })
    )
  )
// Everything about one workspace that does not fit in its row, and what can be done with it.
function details(row: Row) {
  living(row.label, () => {
    const now = latest(row)
    if (!now) return departed()
    const f = facts(now)
    const isPinned = pinned(now)
    return {
      key: [f.long, f.reason, f.openable, f.mayStart, f.allowed, isPinned, now.note, now.observed],
      parts: [
        h('p', { class: 'small' }, describe(now)),
        h('p', { class: f.state === 'online' ? 'fact on' : 'fact' }, f.long),
        h('p', { class: 'small' }, f.lastSeen),
        now.note && h('p', { class: 'small' }, now.note),
        f.reason && h('p', { class: 'small' }, f.reason),
        h(
          'div',
          { class: 'items' },
          f.openable && item('Open', () => workspace(now), icon('terminal')),
          f.mayStart &&
            named(
              item('Start…', () => void waking(now), icon('start')),
              `Start ${now.label}`
            ),
          f.state === 'refused' &&
            !f.ready &&
            f.allowed &&
            item('Connect again', () => welcome(), icon('link')),
          (f.state === 'silent' || f.ready) &&
            item(
              'Try again',
              () => {
                closeSheet()
                startOver()
              },
              icon('refresh')
            ),
          item(
            isPinned ? 'Unpin' : 'Pin to the top',
            () =>
              setOption(
                'pinned',
                isPinned
                  ? options.pinned.filter((w) => w !== now.workspace)
                  : [now.workspace, ...options.pinned].slice(0, 32)
              ),
            icon('pin')
          ),
          item('Connection details', () => connection(now), icon('details'))
        ),
        f.openable && f.state === 'online' && startNew((kind) => workspace(now, { start: kind }))
      ]
    }
  })
}
// How one workspace is reached, in the words of the people who set that up. No address, no key.
function connection(row: Row) {
  living('Connection details', () => {
    const now = latest(row)
    if (!now) return departed()
    const ways = [
      ...(now.direct?.length ? [usesTailscale(now) ? 'Tailscale' : 'its own address'] : []),
      ...(relayed(directory.view.routes).length ? ['a relay'] : [])
    ].join(', or ')
    const heard = network.answered(now)
    const { issuedAt } = directory.verified.manifest
    const parts = [
      h('p', { class: 'small' }, now.label),
      h(
        'dl',
        {},
        h('dt', {}, 'Reached through'),
        h('dd', {}, ways ? ways[0].toUpperCase() + ways.slice(1) : 'Nothing yet'),
        h('dt', {}, 'Last answered'),
        h(
          'dd',
          {},
          heard
            ? `${ago(heard.at)}, ${heard.own ? (usesTailscale(now) ? 'through Tailscale' : 'at its own address') : 'through a relay'}`
            : 'Not since this app was opened'
        ),
        h('dt', {}, 'Directory'),
        h('dd', {}, `Written ${ago(issuedAt)}, checked ${ago(directory.checkedAt)}`)
      ),
      h(
        'div',
        { class: 'items' },
        item('Back', () => details(now), icon('back'))
      )
    ]
    return { key: [ways, heard?.own, Math.floor(Date.now() / 60_000), issuedAt], parts }
  })
}
// The round button: something new, in a workspace that answers. The workspace opened last is chosen
// to begin with. After that only the person changes the choice. Answers arriving in another order
// do not, and when the chosen one turns out not to answer, the sheet says so and chooses nothing.
function starter() {
  const opened = sheet('Start something new')
  const may = () => directory.view.rows.filter((row) => facts(row).mayOpen)
  // Not known to be out of reach. One that is still being asked may yet answer.
  const usable = (row: Row) => {
    const { state, ready } = facts(row)
    return state === 'online' || state === 'checking' || ready
  }
  const first = may()
  const last = options.recent
    .map((workspace) => first.find((row) => row.workspace === workspace))
    .find((row) => row && usable(row))
  let chosen = last ?? (first.length === 1 && usable(first[0]) ? first[0] : undefined)
  // The choice that stopped answering, for as long as that is still so.
  let lost: Row | undefined
  let rows: Row[] = []
  const choices = h('div', {
    class: 'choices',
    attrs: { role: 'radiogroup', 'aria-label': 'Workspace' }
  })
  // Keeps its room when it has nothing to say. The sheet stands on the bottom edge, so a line that
  // came and went would move every row above it under the finger.
  const note = h('p', { class: 'small room', attrs: { role: 'status' } })
  const starts = startNew((kind) => {
    if (chosen && facts(chosen).state === 'online') workspace(chosen, { start: kind })
  })
  const retry = h(
    'div',
    { class: 'items' },
    item(
      'Try again',
      () => {
        closeSheet()
        startOver()
      },
      icon('refresh')
    )
  )
  // What can be done follows the choice.
  const follow = () => {
    const state = chosen && facts(chosen).state
    for (const start of starts.querySelectorAll('button'))
      change(start, { off: state !== 'online' })
    change(note, {
      text: chosen
        ? state === 'online'
          ? ''
          : `Waiting for ${chosen.label} to answer…`
        : lost
          ? `${lost.label} does not answer any more. Choose another workspace.`
          : rows.some(usable)
            ? 'Choose a workspace.'
            : rows.length
              ? 'No workspace answers right now.'
              : 'Nothing can be opened from this phone right now.'
    })
  }
  // One row for each workspace, made once and then changed only where something differs. Answers
  // arrive while a finger is on its way to a row, and the row has to be where it was.
  const views = new Map<string, ReturnType<typeof choice>>()
  const choice = () => {
    let row: Row
    const input = h('input', { type: 'radio', attrs: { name: 'where' } })
    input.addEventListener('change', () => {
      chosen = row
      lost = undefined
      follow()
    })
    const name = h('span')
    const value = h('span', { class: 'value' })
    const element = h('label', { class: 'choice' }, input, name, value)
    return {
      element,
      update(next: Row) {
        row = next
        const { state, short } = facts(row)
        const picked = chosen !== undefined && sameTarget(row, chosen)
        if (input.checked !== picked) input.checked = picked
        if (input.disabled === usable(row)) input.disabled = !usable(row)
        change(element, { class: usable(row) ? 'choice' : 'choice off' })
        change(name, { text: row.label })
        change(value, { text: state === 'online' ? providers[row.provider] : short })
      }
    }
  }
  const draw = () => {
    if (!opened.open) return
    rows = may()
    const now = chosen && rows.find((row) => sameTarget(row, chosen!))
    if (chosen && !(now && usable(now))) {
      lost = chosen
      chosen = undefined
    } else chosen = now
    // Once it answers again there is nothing to say about it. Being asked again is not answering.
    // Choosing is left to the person.
    const back = lost && rows.find((row) => sameTarget(row, lost!))
    if (back && facts(back).state === 'online') lost = undefined
    const kept = new Set(rows.map(life))
    for (const [id, view] of views)
      if (!kept.has(id)) {
        view.element.remove()
        views.delete(id)
      }
    rows.forEach((row, index) => {
      let view = views.get(life(row))
      if (!view) views.set(life(row), (view = choice()))
      view.update(row)
      if (choices.children[index] !== view.element)
        place(choices, view.element, choices.children[index] ?? null)
    })
    change(choices, { hidden: !rows.length })
    change(starts, { hidden: !rows.some(usable) })
    change(retry, { hidden: rows.some(usable) })
    follow()
  }
  redraw = draw
  onOptions(draw, leave.signal)
  draw()
  // Filled once. From here on only what differs is changed, so nothing moves under a finger and
  // a long list stays where it was scrolled to.
  opened.fill(choices, note, starts, retry)
}
function listMenu() {
  living('Workspaces', () => ({
    key: options.sort,
    parts: [
      h(
        'div',
        { class: 'items' },
        item(
          'Refresh',
          () => {
            closeSheet()
            startOver()
          },
          icon('refresh')
        ),
        item(
          'Sort by',
          () => setOption('sort', options.sort === 'name' ? 'recent' : 'name'),
          icon('settings'),
          options.sort === 'name' ? 'Name' : 'Recently opened'
        ),
        item('Connect to another computer', () => welcome(), icon('link'))
      )
    ]
  }))
}

// Inside a workspace -----------------------------------------------------------------------------

// What a workspace says is running in it. A shell says nothing about itself, and nothing is added.
const doing = (t: TerminalInfo) =>
  t.activity === 'active' ? 'Working' : waits(t) ? 'Waiting for you' : ''
const kindIcon = (t: TerminalInfo): IconName => (t.kind === 'shell' ? 'terminal' : 'agent')

// Opens a workspace the shortest way: straight into the one thing that runs there, into something
// new when that was asked for, and otherwise to the choice between what runs and what to start.
function workspace(row: Row, how: { start?: Kind; choose?: boolean } = {}) {
  const taken = takeOver(row)
  screen((signal) => {
    remember(row)
    signal.addEventListener('abort', () => taken?.stop.abort())
    const body = h('main', { class: 'page' }, waiting(how.start ? 'Starting…' : 'Connecting…'))
    show(
      top(
        row.label,
        describe(row),
        back(() => list(row)),
        press('More', icon('more'), () => details(row))
      ),
      body
    )
    const fail = (error: unknown) => {
      if (signal.aborted) return
      const code = error instanceof AccessFault ? error.code : undefined
      const stale = code === 'stale_target'
      // Only the workspace itself, with its key proven, gets this far with that word.
      const ended = code === 'revoked'
      const refused = error instanceof Refused
      if (ended) removal()
      fill(
        body,
        h(
          'p',
          { class: 'problem', attrs: { role: 'alert' } },
          stale
            ? 'This workspace was replaced. Refresh the list to see the new one.'
            : refused && settling()
              ? 'This workspace is still getting ready for this phone. Try again in a moment.'
              : words(error)
        ),
        h(
          'div',
          { class: 'actions' },
          stale
            ? button('Refresh', () => (list(), startOver()), 'primary')
            : // Looks first. Something that was asked for may have started although no answer came.
              !ended && button('Try again', () => workspace(row), 'primary'),
          (ended || (refused && !settling())) &&
            button('Connect again', () => welcome(), ended ? 'primary' : '')
        )
      )
    }
    const start = (kind: Kind, running: number) => async () => {
      fill(body, waiting('Starting…'))
      try {
        const channel = await network.runtime(row, signal)
        try {
          const made = await channel.call('terminal.create', { kind, cols: 80, rows: 24 })
          // The count that was given is from before this one started.
          sessions.delete(life(row))
          if (!signal.aborted) session(row, made, running + 1)
        } finally {
          channel.close()
        }
      } catch (error) {
        fail(error)
      }
    }
    ;(taken?.answer ?? listTerminals(row, signal))
      .then((terminals) => {
        if (signal.aborted) return
        const running = terminals.filter((t) => t.state === 'running').reverse()
        sessions.set(life(row), summarize(terminals))
        if (how.start) return start(how.start, running.length)()
        if (running.length === 1 && !how.choose) return session(row, running[0], 1)
        const ended = terminals
          .filter((t) => t.state !== 'running')
          .reverse()
          .slice(0, 5)
        const entry = (t: TerminalInfo) => {
          const open = h('button', {
            class: 'open',
            attrs: { 'aria-label': `Continue ${t.title}` }
          })
          open.addEventListener('click', () => session(row, t, running.length))
          return h(
            'li',
            { class: 'row', attrs: { 'data-reach': t.activity === 'active' ? 'online' : 'idle' } },
            h('span', { class: 'glyph' }, icon(kindIcon(t)), h('span', { class: 'dot' })),
            h(
              'div',
              { class: 'what' },
              h('h3', {}, t.title),
              h(
                'p',
                { class: 'line' },
                h('span', {}, `${kinds[t.kind]}, started ${ago(t.createdAt)}`),
                doing(t) && h('span', { class: 'state' }, doing(t))
              )
            ),
            open
          )
        }
        body.className = 'list'
        fill(
          body,
          ...(running.length
            ? [
                h('h2', { class: 'label' }, 'Running'),
                h('ul', { class: 'rows' }, ...running.map(entry))
              ]
            : [h('div', { class: 'empty' }, h('p', {}, 'Nothing is running here yet.'))]),
          h(
            'div',
            { class: 'inset' },
            startNew((kind) => void start(kind, running.length)()),
            h(
              'p',
              { class: 'small' },
              'What you start here keeps running when you close your phone. Programs started in an ordinary terminal or an Orca pane do not appear here.'
            )
          ),
          ...(ended.length
            ? [
                h('h2', { class: 'label' }, 'Ended'),
                h(
                  'ul',
                  { class: 'rows ended' },
                  ...ended.map((t) =>
                    h(
                      'li',
                      { class: 'row' },
                      h('span', { class: 'glyph' }, icon(kindIcon(t))),
                      h(
                        'div',
                        { class: 'what' },
                        h('h3', {}, t.title),
                        h(
                          'p',
                          { class: 'line' },
                          t.state === 'lost'
                            ? 'Cut off when its machine stopped'
                            : `Finished with code ${t.exitCode ?? 'unknown'}`
                        )
                      )
                    )
                  )
                )
              ]
            : [])
        )
      })
      .catch(fail)
  })
}

// What ended a session, where that is said the same way whatever a workspace says about it.
const endings: Record<string, string | undefined> = {
  revoked: sentences.revoked,
  unauthorized: 'This phone may only see the list now.',
  not_found: 'This program is no longer there.'
}
// How the connection to a session stands, in the words that both of its views use.
function linked(state: Status) {
  if (state.kind === 'connecting') return 'Connecting…'
  if (state.kind === 'refused') return refusedLine
  if (state.kind === 'waiting') return 'Connection lost. Trying again…'
  return state.kind === 'ended' ? (endings[state.code ?? ''] ?? state.reason) : ''
}

type View = 'chat' | 'terminal'
// A running session has two views of the same thing: the conversation with its agent, where there
// is one, and its terminal. `running` is how many sessions the workspace had when this one was
// opened. With others beside it, back leads to the choice between them, and otherwise to the list.
function session(row: Row, info: TerminalInfo, running: number) {
  screen((signal) => {
    const line = h('p', { class: 'status', attrs: { role: 'status' } })
    const notice = h('div', { class: 'notice' })
    const host = h('main', { class: 'full' })
    const tabs = h('span', { class: 'tabs' }, String(running))
    const others = press('', tabs, () => switching(), 'count')
    const counted = (now: number) => {
      running = now
      tabs.textContent = String(now)
      others.ariaLabel = `${count(now)} here. Switch`
    }
    counted(running)
    let menu = () => {}
    const out = () => (running > 1 ? workspace(row, { choose: true }) : list(row))
    // Only an agent has a conversation. A shell or a task is its terminal and has nothing to
    // choose between.
    const views: View[] =
      info.kind === 'claude' || info.kind === 'codex' ? ['chat', 'terminal'] : []
    const switches = views.map((view) =>
      press(view === 'chat' ? 'Chat' : 'Terminal', icon(view), () => {
        setOption('view', view)
        use(view, true)
      })
    )
    const header = top(
      info.title,
      `${row.label} · ${providers[row.provider]}`,
      back(() => out()),
      ...switches,
      others,
      press('More', icon('more'), () => menu())
    )
    if (views.length) header.classList.add('views')
    show(header, host)
    function switching() {
      const opened = sheet('Sessions', waiting('Loading…'))
      listTerminals(row, signal).then(
        (terminals) => {
          if (!opened.open) return
          const all = terminals.filter((t) => t.state === 'running').reverse()
          counted(all.length)
          opened.fill(
            h(
              'div',
              { class: 'items' },
              ...all.map((t) =>
                item(
                  t.title,
                  () => (t.terminal === info.terminal ? closeSheet() : session(row, t, all.length)),
                  icon(kindIcon(t)),
                  t.terminal === info.terminal ? 'Open now' : doing(t)
                )
              )
            ),
            startNew((kind) => workspace(row, { start: kind }))
          )
        },
        (error) => opened.open && opened.fill(h('p', { class: 'problem' }, words(error)))
      )
    }
    const common = () => [
      item('Sessions', switching, icon('terminal'), count(running)),
      item('Connection details', () => connection(row), icon('details'))
    ]
    document.documentElement.classList.add('in-terminal')
    signal.addEventListener('abort', () => document.documentElement.classList.remove('in-terminal'))
    awake(signal)
    // One quiet line under either view: how its connection stands and what can be done about it.
    // Drawn again only when it says something else, so a button in it keeps the focus.
    let lined: string | undefined
    const stand = (state: Status, text: string, over: boolean, takeOver?: () => void) => {
      const gone = state.kind === 'ended' && state.code === 'revoked'
      const again = state.kind === 'refused' || gone
      const now = JSON.stringify([text, !!takeOver, again, over])
      if (now !== lined) {
        lined = now
        // Only the workspace itself, with its key proven, gets this far with that word.
        if (gone) removal()
        line.replaceChildren(
          text,
          ...(takeOver ? [button('Take over', takeOver, 'quiet')] : []),
          ...(again ? [button('Connect again', () => welcome(), 'quiet')] : []),
          ...(over && !again ? [button('Close', out, 'quiet')] : [])
        )
      }
      line.toggleAttribute('hidden', !text)
    }
    // Leaves the view that is showing: its connection, and whatever it put on the screen.
    let leaveView = () => {}
    signal.addEventListener('abort', () => leaveView())
    // `asked` is somebody choosing this view. It then keeps the focus where the finger is, and a
    // session without a chat says so instead of showing its terminal.
    function use(view: View, asked = false) {
      leaveView()
      const over = new AbortController()
      leaveView = () => over.abort()
      over.signal.addEventListener('abort', () => (resume = undefined))
      switches.forEach((button, i) => (button.ariaPressed = String(views[i] === view)))
      host.className = view === 'chat' ? 'full chat' : 'full'
      if (view === 'terminal' && options.terminal === 'dark') host.dataset.theme = 'dark'
      else delete host.dataset.theme
      lined = undefined
      stand({ kind: 'connecting' }, view === 'chat' ? '' : 'Connecting…', false)
      host.replaceChildren(line, notice)
      notice.replaceChildren()
      const { signal } = over
      if (view === 'chat')
        void part(import('./chat-view'), line, signal).then((loaded) => chat(signal, asked, loaded))
      else
        void part(import('./terminal-view'), line, signal).then((loaded) =>
          term(signal, asked, loaded)
        )
    }
    // The chat never attaches to the terminal: it neither takes the keyboard from whoever types
    // there nor changes its size.
    type Chat = typeof import('./chat-view')
    function chat(over: AbortSignal, asked: boolean, { chatView }: Chat) {
      if (over.aborted) return
      const view = chatView(info, {
        open: () => network.runtime(row),
        asked,
        agent: kinds[info.kind],
        terminal: () => use('terminal'),
        status: (state, finished) =>
          stand(
            state,
            linked(state) || (finished ? 'Finished' : ''),
            finished || state.kind === 'ended'
          )
      })
      host.prepend(view.element)
      host.append(view.dock)
      menu = () => sheet(info.title, h('div', { class: 'items' }, ...common()))
      resume = view.reconnect
      over.addEventListener('abort', view.dispose)
    }
    type Terminal = typeof import('./terminal-view')
    function term(over: AbortSignal, asked: boolean, { terminalView }: Terminal) {
      if (over.aborted) return
      let state: Status = { kind: 'connecting' }
      // Floats over the terminal. A line of its own would change the terminal's size, and a
      // terminal that changes size lets go of what is selected in it.
      const copy = button(
        'Copy',
        () => void view.copy().then((done) => announce(done ? 'Copied' : 'Could not copy', true)),
        'copy'
      )
      copy.hidden = true
      const describeState = () => {
        const { writer, state: running, exitCode } = session.info
        // What ended the access of this phone is said before what became of the program.
        const shut = state.kind === 'ended' && ['revoked', 'unauthorized'].includes(state.code!)
        if (!shut && running === 'exited') return `Finished with code ${exitCode ?? 'unknown'}.`
        if (state.kind !== 'ended' && running === 'lost') return 'Cut off when its machine stopped.'
        return (
          linked(state) || (writer === 'you' ? '' : 'Someone else is typing on another device.')
        )
      }
      const render = () => {
        // What a terminal still hears after its view was left is not said under the other one.
        if (over.aborted) return
        const mine = session.info.writer === 'you'
        const live = state.kind === 'live' && session.info.state === 'running'
        stand(
          state,
          describeState(),
          state.kind === 'ended' || session.info.state !== 'running',
          live && !mine ? () => void session.claim().catch(() => {}) : undefined
        )
        view.editable(live && mine)
      }
      const view = terminalView({
        type: (text) => {
          if (session.type(text)) notice.replaceChildren()
        },
        resized: () => {
          const size = view.fit()
          if (size) session.resize(size)
        },
        sized: (px) => setOption('textSize', px),
        selected: (some) => {
          copy.hidden = !some
          if (some) announce('Text selected', true)
        }
      })
      host.prepend(view.element)
      host.append(view.keys, copy)
      menu = () => {
        const size = h('output', {}, String(view.textSize()))
        const step = (by: number) => () => {
          size.textContent = String(view.textSize(view.textSize() + by))
          setOption('textSize', view.textSize())
        }
        sheet(
          info.title,
          h(
            'div',
            { class: 'option', attrs: { role: 'group', 'aria-label': 'Text size' } },
            h('span', {}, 'Text size'),
            h(
              'div',
              { class: 'stepper' },
              press('Smaller text', h('span', {}, '−'), step(-1), 'step'),
              size,
              press('Larger text', h('span', {}, '+'), step(1), 'step')
            )
          ),
          h(
            'div',
            { class: 'items' },
            item(
              'More keys',
              () => {
                closeSheet()
                view.moreKeys()
              },
              icon('keyboard')
            ),
            ...common()
          )
        )
      }
      const session = new TerminalSession(row, info, () => network.runtime(row), {
        output: (bytes, again) => {
          const { cursor } = session
          view.write(bytes, again, () => session.drawn(cursor))
        },
        skipped: () => view.note('[some earlier output is no longer available]'),
        info: render,
        status: (next) => {
          state = next
          render()
        },
        uncertain: () =>
          notice.replaceChildren(
            h(
              'p',
              { attrs: { role: 'alert' } },
              'Your last input may not have arrived. Look before you type it again.'
            ),
            button('OK', () => notice.replaceChildren(), 'quiet')
          )
      })
      over.addEventListener('abort', () => {
        session.close()
        view.dispose()
      })
      resume = () => session.reconnect()
      render()
      void session.run()
      if (!asked) view.focus()
    }
    // Chat first where there is one, and after that whichever view was chosen last on this phone.
    use(views.length ? options.view : 'terminal')
  })
}
// Set while a session is open, so returning to the app reconnects it at once.
let resume: (() => void) | undefined
// Keeps the screen on while a terminal is open, where the browser can and the person asked for it.
// A lock ends whenever the app is hidden, so it is asked for again each time the app comes back.
function awake(signal: AbortSignal) {
  if (!options.awake || !('wakeLock' in navigator)) return
  let lock: WakeLockSentinel | undefined
  const hold = () => {
    if (document.visibilityState !== 'visible') return
    navigator.wakeLock.request('screen').then(
      (held) => (signal.aborted ? void held.release() : (lock = held)),
      () => {}
    )
  }
  hold()
  document.addEventListener('visibilitychange', hold, { signal })
  signal.addEventListener('abort', () => void lock?.release())
}

// Starting a paused workspace --------------------------------------------------------------------

const outcomes: Record<OperationView['state'], string> = {
  pending: 'Starting…',
  running_unverified: 'It is running. Waiting for it to answer…',
  attach_ready: 'Ready.',
  blocked: 'It was not started.',
  failed: 'It could not be started.',
  unknown: 'It is not clear whether it started.'
}
async function waking(row: Row) {
  screen((signal) => {
    const body = h('main', { class: 'page' }, waiting('Checking…'))
    show(
      top(
        `Start ${row.label}`,
        describe(row),
        back(() => list(row))
      ),
      body
    )
    const target = {
      workspace: row.workspace,
      incarnation: row.incarnation,
      generation: row.generation
    }
    const key = Object.values(target).join('/')
    const fail = (error: unknown) => {
      if (!signal.aborted)
        fill(
          body,
          h('p', { class: 'problem', attrs: { role: 'alert' } }, words(error)),
          h('p', {}, 'You can resume it from your computer instead.'),
          button('Try again', () => void waking(row), 'primary')
        )
    }
    const finish = async () => {
      const wake = (await load('wake')) ?? {}
      delete wake[key]
      await keep((store) => store.put(wake, 'wake'))
    }
    async function follow(operation: string) {
      while (!signal.aborted) {
        const channel = await network.authority()
        try {
          const now = await channel.call('operation', { operation })
          if (signal.aborted) return
          fill(
            body,
            waiting(outcomes[now.state]),
            now.reason ? h('p', {}, now.reason) : '',
            now.mayBeBilling && now.state !== 'attach_ready'
              ? h('p', { class: 'problem' }, 'This may still be costing money.')
              : '',
            now.deadline && now.mayBeBilling
              ? h('p', { class: 'small' }, `It stops by itself at ${day(now.deadline)}.`)
              : ''
          )
          if (now.state === 'attach_ready') {
            // The service says it is ready. Open appears only once it has answered this phone too.
            const ready = await network.runtime(row).catch(() => undefined)
            if (ready) {
              ready.close()
              await finish()
              body.append(button('Open', () => workspace(row), 'primary'))
              announce('Ready to open')
              return
            }
          }
          if (now.state === 'blocked' || now.state === 'failed') {
            await finish()
            body.append(button('Back to the list', () => list(row), 'primary'))
            return
          }
        } finally {
          channel.close()
        }
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
    }
    async function begin(status: Reply<'authority', 'status'>) {
      // First of all, so that a second tap finds no button.
      fill(body, waiting('Starting…'))
      const operation = 'op-' + hex(random(16))
      // Kept before anything is sent. After a reload the phone asks about this one, and starts no other.
      const open = { ...((await load('wake')) ?? {}), [key]: operation }
      await keep((store) => store.put(open, 'wake'))
      const channel = await network.authority()
      try {
        await channel.call('wake', {
          operation,
          ...target,
          consent: {
            maxLeaseMs: status.maxLeaseMs!,
            hourlyUsd: status.hourlyUsd ?? 0,
            at: Date.now()
          }
        })
      } catch (error) {
        // Without an answer it may have started. Asking again by the same number is always safe.
        if (!(error instanceof AccessFault) || error.code !== 'unavailable') {
          await finish()
          throw error
        }
      } finally {
        channel.close()
      }
      await follow(operation)
    }
    ;(async () => {
      const open = (await load('wake'))?.[key]
      if (open) return follow(open)
      const channel = await network.authority()
      const status = await channel.call('status', target).finally(() => channel.close())
      if (signal.aborted) return
      if (status.outstanding) return follow(status.outstanding.operation)
      if (!status.canWake || !status.maxLeaseMs)
        return fill(
          body,
          h('p', {}, status.reason ?? 'It cannot be started from here.'),
          h('p', {}, 'You can resume it from your computer instead.')
        )
      const { hourlyUsd, maxLeaseMs } = status
      const price =
        hourlyUsd === undefined
          ? undefined
          : hourlyUsd.toLocaleString(undefined, {
              style: 'currency',
              currency: 'USD',
              maximumFractionDigits: 3
            })
      fill(
        body,
        h('p', {}, `${describe(row)}, ${seen[status.observed.value]} now.`),
        h(
          'dl',
          {},
          h('dt', {}, 'Price'),
          h('dd', {}, price ? `${price} an hour while it runs` : 'Not known'),
          h('dt', {}, 'Longest run'),
          h('dd', {}, duration(maxLeaseMs)),
          h('dt', {}, 'Pauses'),
          h('dd', {}, 'By itself once nothing is happening')
        ),
        h('p', { class: 'small' }, 'Starting it costs money on the account it belongs to.'),
        button('Start and pay for it', () => void begin(status).catch(fail), 'primary')
      )
    })().catch(fail)
  })
}

// Settings ---------------------------------------------------------------------------------------

// Asks the host whether there is a newer version, and waits for it to be whole before saying so.
async function checkForUpdate() {
  const registration = await navigator.serviceWorker?.getRegistration().catch(() => undefined)
  if (!registration)
    return { ready: false, text: 'This copy of the app does not update by itself. Open it again.' }
  try {
    await registration.update()
  } catch {
    return { ready: false, text: 'Could not check. Try again when this phone is online.' }
  }
  const arriving = registration.installing
  if (arriving)
    await new Promise<void>((resolve) => {
      const settled = () => ['installed', 'redundant'].includes(arriving.state) && resolve()
      arriving.addEventListener('statechange', settled)
      setTimeout(resolve, 20_000)
      settled()
    })
  if (update || registration.waiting) return { ready: true, text: 'A new version is ready.' }
  // Half of a release on the host, or one that is still being fetched, is not the newest version.
  return arriving?.state === 'redundant' || arriving?.state === 'installing'
    ? { ready: false, text: 'A new version is on its way. Try again in a few minutes.' }
    : { ready: false, text: 'This is the newest version.' }
}
// A later release may have taken the place of the one that was offered, which then hears nothing.
const activate = () =>
  void navigator.serviceWorker
    ?.getRegistration()
    .catch(() => undefined)
    .then((registration) => (registration?.waiting ?? update)?.postMessage('activate'))
function settings() {
  screen(() => {
    const { scopes, until } = directory.view
    show(
      top(
        'Settings',
        undefined,
        back(() => list())
      ),
      settingsView({
        phone: paired!.name,
        allowed: scopes.includes('wake')
          ? 'See, open and start workspaces'
          : scopes.includes('attach')
            ? 'See and open workspaces'
            : 'See the list only',
        until: day(until),
        version: VERSION,
        disconnect: disconnecting,
        check: checkForUpdate,
        update: activate,
        say: (text) => announce(text, true)
      })
    )
  })
}
// The one thing here that cannot be taken back, so it is asked about, with what it leaves undone.
function disconnecting() {
  const problem = h('p', { class: 'problem', attrs: { role: 'alert' } })
  sheet(
    'Disconnect this phone?',
    h(
      'p',
      {},
      'Its keys and its list are erased from this phone now. It cannot get them back without your computer.'
    ),
    h(
      'p',
      {},
      'Your computer goes on listing this phone until you remove it there too: run ',
      h('code', {}, 'nodia devices'),
      ' or use Orca.'
    ),
    problem,
    h(
      'div',
      { class: 'actions' },
      button(
        'Disconnect',
        () => {
          network.reset()
          forget().then(
            () => location.reload(),
            (error) => (problem.textContent = error instanceof Error ? error.message : words(error))
          )
        },
        'danger',
        { 'data-final': 'for good' }
      ),
      button('Keep it', () => closeSheet())
    )
  )
}

// Start ------------------------------------------------------------------------------------------

let updateAskedAt = Date.now()
function returning() {
  if (!paired) return
  if (document.visibilityState !== 'visible') return standDown()
  // Sockets rarely survive the background, and nothing here relies on them doing so.
  startOver()
  resume?.()
  // A browser looks for a new version when it loads the app, and an app that stays open is not
  // loaded again.
  if (Date.now() < updateAskedAt + 86_400_000) return
  void navigator.serviceWorker
    ?.getRegistration()
    .then((registration) => registration?.update())
    .then(() => (updateAskedAt = Date.now()))
    .catch(() => {})
}
// The on-screen keyboard covers the page on iOS. Terminals use only what is left visible.
const fitKeyboard = () =>
  document.documentElement.style.setProperty(
    '--visible',
    `${visualViewport?.height ?? innerHeight}px`
  )

// An invitation that arrived while the app was still starting. It is asked about once it has.
let arrived: Invitation | AccessFault | undefined
let started = false
export async function start(invited: Invitation | AccessFault | undefined) {
  await loadOptions()
  try {
    device = await openDevice()
  } catch {
    return message(
      'This browser is not supported',
      'Nodia needs a browser that can keep private keys to itself. Use Safari 17 or newer, Chrome 137 or newer, or Firefox 130 or newer, outside private browsing.'
    )
  }
  const unreadable = 'What this phone had stored cannot be read. Connect it again.'
  const [known, stored, wasRemoved] = await Promise.all([
    loadPaired().catch(() => unreadable),
    load('snapshot'),
    load('removed')
  ])
  pairedBefore = known !== undefined
  const found =
    known && typeof known !== 'string' && stored
      ? await openDirectory(stored.value, known.owner, device, stored.checkedAt).catch(
          () => undefined
        )
      : undefined
  fitKeyboard()
  visualViewport?.addEventListener('resize', fitKeyboard)
  document.addEventListener('visibilitychange', returning)
  addEventListener('online', returning)
  addEventListener('pageshow', (event) => event.persisted && returning())
  // Nothing waits from here to the first screen. An invitation has either arrived by now and is
  // the one asked about, or arrives to an app that has started and asks then.
  started = true
  invited = arrived ?? invited
  // An old link changes nothing for a phone that is connected: there is a way back to its list.
  if (invited instanceof AccessFault && known && typeof known !== 'string' && found) {
    enter(known, found)
    if (wasRemoved) removal()
    return welcome(invited.message)
  }
  if (invited instanceof AccessFault) return welcome(invited.message)
  // Opening a link is not a decision. Somebody else may have sent it.
  if (invited) return asked(invited, known !== undefined)
  if (typeof known === 'string') return welcome(known)
  if (!known || !stored) return welcome()
  if (!found) return welcome(unreadable)
  enter(known, found)
  if (wasRemoved) removal()
  current?.()
}
// An invitation that arrived while the app was open. It only asks, like one the app was opened with.
export function invite(invited: Invitation | AccessFault) {
  if (!started) return void (arrived = invited)
  if (!device) return
  if (invited instanceof AccessFault) return paired ? undefined : welcome(invited.message)
  asked(invited, paired !== undefined)
}
export function offer(worker: ServiceWorker) {
  update = worker
  current?.()
}
