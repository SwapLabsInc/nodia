import { normalizeCode, readInvitation } from '../../../src/access/protocol/pairing'
import { hex, random } from '../../../src/access/protocol/bytes'
import {
  AccessFault,
  label as labelSchema,
  type FaultCode,
  type Invitation,
  type OperationView,
  type Reply,
  type Row,
  type TerminalInfo
} from '../../../src/access/protocol/schema'
import { retryDelay } from '../../../src/access/protocol/limits'
import { ago, button, change, day, duration, h } from './dom'
import { Network, Refused, openDirectory, usesTailscale, type Directory } from './network'
import { defaultRelay, installed, pairOnce, platform, type Way } from './pairing'
import { TerminalSession, type Status } from './session'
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
const root = document.getElementById('app')!
const live = h('div', { class: 'visually-hidden', attrs: { 'aria-live': 'polite' } })
document.body.append(live)
const announce = (text: string) => (live.textContent = text)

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

function show(...children: Parameters<typeof h>[2][]) {
  root.replaceChildren(...(children.filter(Boolean) as Node[]))
}
function screen(render: (signal: AbortSignal) => void) {
  leave.abort()
  leave = new AbortController()
  current = undefined
  render(leave.signal)
}
const heading = (text: string) => h('h1', { attrs: { tabindex: '-1' } }, text)
const bar = (title: Node | string, left?: Node, right?: Node) =>
  h(
    'header',
    { class: 'bar' },
    left ?? h('span'),
    typeof title === 'string' ? heading(title) : title,
    right ?? h('span')
  )
const back = (run: () => void) => button('Back', run, 'quiet')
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

function message(title: string, text: string, ...actions: Node[]) {
  screen(() =>
    show(
      h(
        'main',
        { class: 'page center' },
        heading(title),
        h('p', {}, text),
        h('div', { class: 'actions' }, ...actions)
      )
    )
  )
  announce(title)
}

// Pairing ----------------------------------------------------------------------------------------

// The relay named by this copy of the app, once that is known. Null means it names none.
let codeRelay: string | null | undefined

function welcome(problem?: string) {
  screen((signal) => {
    const iphone = /^iP/.test(platform())
    const safari = iphone && !installed()
    const render = () =>
      show(
        h(
          'main',
          { class: 'page center' },
          heading('Connect this phone'),
          h(
            'p',
            {},
            'On the computer with your workspaces, run ',
            h('code', {}, 'nodia pair'),
            ' or choose Pair phone in Orca.'
          ),
          problem && h('p', { class: 'problem', attrs: { role: 'alert' } }, problem),
          safari &&
            h(
              'p',
              { class: 'note' },
              'First add Nodia to your Home Screen from the Share menu, then open it from there. What you connect in Safari may not carry over.'
            ),
          h(
            'div',
            { class: 'actions' },
            button('Scan the code', scanning, safari ? '' : 'primary'),
            codeRelay && button('Enter a code instead', () => typing(codeRelay!), 'quiet'),
            // Still connected, as far as anybody has proven. There has to be a way back.
            paired && !blocked && button('Not now', list, 'quiet')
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
        if (!signal.aborted) render()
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
      bar(
        'Scan the code',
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
        required: true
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
      bar(
        'Enter the code',
        back(() => welcome())
      ),
      form
    )
    code.focus()
  })
}
function asked(invitation: Invitation, already: boolean) {
  message(
    already ? 'Connect to another computer?' : 'Connect this phone?',
    already
      ? 'This phone is already connected. Going on replaces that connection. Only do this if you just started pairing on your own computer.'
      : 'Only go on if you just started pairing on your own computer.',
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
        heading('Connect this phone'),
        hint,
        digits,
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
        await adopt(who, result.paired, { value: snapshot, checkedAt: Date.now() })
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
function enter(next: Paired, found: Directory) {
  // Nothing that was true of an earlier pairing is true of this one.
  if (paired) network.reset()
  blocked = undefined
  gone = false
  freshness = 'checking'
  misses = 0
  lookedAt = 0
  paired = next
  pairedBefore = true
  directory = found
  network = new Network(device, next, () => directory)
  network.onchange = () => current?.()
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
// The one place that decides whether anything may be asked: only while the app is in front and the
// list is what it shows. Not from the background, and not from behind another screen.
const watching = () => document.visibilityState === 'visible' && current !== undefined
// Soon when nothing answered, now and then when something did, also when all it said was no.
function lookAgain() {
  clearTimeout(again)
  if (!paired || blocked) return
  const wait =
    freshness === 'checking'
      ? 0
      : freshness === 'offline'
        ? 1000 + retryDelay(misses)
        : Math.max(0, lookedAt + lookEveryMs - Date.now())
  again = setTimeout(() => void refresh(), wait)
}
// Whatever was being asked, and whatever was waiting to be, ends at once.
function standDown() {
  clearTimeout(again)
  turn++
  refreshing = undefined
  network.rest()
}
// Rows on screen are the only ones asked whether they answer, each at its own address.
function watch() {
  if (!watching()) return
  const rows = new Map(directory.view.rows.map((row) => [row.workspace, row]))
  network.look(
    [...root.querySelectorAll<HTMLElement>('li[data-workspace]')].flatMap((element) => {
      const { top, bottom } = element.getBoundingClientRect()
      const row = rows.get(element.dataset.workspace!)
      return row && bottom > 0 && top < innerHeight ? [row] : []
    })
  )
}
function refresh(): Promise<void> {
  clearTimeout(again)
  if (!paired || !watching()) return Promise.resolve()
  const mine = turn
  return (refreshing ??= (async () => {
    let saving = Promise.resolve()
    try {
      // Every answer is shown as it arrives. The slowest place asked does not hold up the first.
      const round = network.refresh((found) => {
        if (mine !== turn) return
        directory = found ?? { ...directory, checkedAt: Date.now() }
        freshness = 'fresh'
        const { verified, checkedAt } = directory
        const list = { value: verified.snapshot, checkedAt }
        saving = saving.then(() => keep((store) => store.put(list, 'snapshot')))
        current?.()
      })
      watch()
      const { answered, accepted, refused, trust, revoked } = await round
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
// The four facts stay separate: what was last seen, whether it answers, what is allowed, how old this is.
function facts(row: Row) {
  const { observed, capabilities } = row
  const reach = network.reach(row)
  const lines = [
    `Last seen ${seen[observed.value]}, ${ago(observed.at)}`,
    reach === undefined
      ? 'Checking the connection…'
      : reach === 'online'
        ? 'Online'
        : reach === 'refused'
          ? refusedLine
          : usesTailscale(row)
            ? "Can't reach it. Check that Tailscale is on."
            : "Can't reach it right now"
  ]
  let reason: string | undefined
  if (!canAttach()) reason = 'This phone can see the list only.'
  else if (!capabilities.attach)
    reason =
      observed.value === 'paused'
        ? 'Joins the next time you start it from your computer.'
        : 'Not set up for phones yet.'
  else if (reach === 'silent')
    reason =
      capabilities.wake && network.canStart()
        ? undefined
        : observed.value === 'paused' || observed.value === 'running'
          ? 'If it is paused, resume it from your computer.'
          : undefined
  return { lines, reach, reason }
}
const providers = { docker: 'Docker', ssh: 'SSH', luxor: 'Luxor' }
const describe = (row: Row) => `${providers[row.provider]} · ${row.workspace.slice(-4)}`

// One row of the list. It is built once and afterwards changed only where something differs, so the
// focus and a finger that is already on a button survive every new answer.
function rowView() {
  let row: Row
  const name = h('h2')
  const kind = h('span', { class: 'small' })
  const state = h('p', { class: 'state' })
  const last = h('p', { class: 'small' })
  const note = h('p', { class: 'small' })
  const why = h('p', { class: 'small' })
  const open = button('Open', () => workspace(row))
  const start = button('Start…', () => void waking(row), 'primary')
  const again = button('Connect again', () => welcome())
  const actions = h('div', { class: 'actions' }, open, start, again)
  const element = h(
    'li',
    { class: 'row' },
    h('div', { class: 'what' }, name, kind),
    state,
    last,
    note,
    why,
    actions
  )
  function update(next: Row) {
    row = next
    const { lines, reach, reason } = facts(row)
    const allowed = !blocked && !expired()
    const mayOpen = canAttach() && row.capabilities.attach && allowed
    const mayStart =
      reach === 'silent' &&
      row.capabilities.wake &&
      network.canStart() &&
      directory.view.scopes.includes('wake') &&
      allowed
    if (element.dataset.workspace !== row.workspace) element.dataset.workspace = row.workspace
    change(name, { text: row.label })
    change(kind, { text: describe(row) })
    change(state, { text: lines[1], class: reach === 'online' ? 'state on' : 'state' })
    change(last, { text: lines[0] })
    change(note, { text: row.note ?? '', hidden: !row.note })
    change(why, { text: reason ?? '', hidden: !reason })
    change(open, {
      hidden: !mayOpen,
      class: reach === 'online' ? 'button primary' : 'button',
      off: reach === 'silent' || reach === 'refused',
      label: `Open ${row.label}`
    })
    change(start, { hidden: !mayStart, label: `Start ${row.label}` })
    change(again, { hidden: reach !== 'refused' || !allowed })
    change(actions, { hidden: !mayOpen && !mayStart && reach !== 'refused' })
  }
  return { element, update }
}

function list() {
  screen((signal) => {
    const notice = h('section', { class: 'banner', attrs: { role: 'alert' } })
    let noticed: string | undefined
    const status = h('span')
    const asking = button('Refresh', startOver, 'quiet')
    const rows = h('ul', { class: 'rows' })
    const views = new Map<string, ReturnType<typeof rowView>>()
    const none = h(
      'p',
      { class: 'empty' },
      'No workspaces yet. When you create one on your computer, it appears here by itself.'
    )
    const newer = h(
      'div',
      { class: 'freshness' },
      h('span', {}, 'A new version of this app is ready.'),
      button('Update', () => update?.postMessage('activate'), 'quiet')
    )
    show(
      bar('Workspaces', undefined, button('Settings', settings, 'quiet')),
      h(
        'main',
        { class: 'page list' },
        notice,
        h('div', { class: 'freshness', attrs: { 'aria-live': 'polite' } }, status, asking),
        rows,
        none,
        newer
      )
    )
    const render = () => {
      const say = blocked
        ? { ...blocked, again: true }
        : expired()
          ? {
              title: 'Access has ended',
              text: `It ended on ${day(directory.view.until)}, because your computer has not renewed it. Use Nodia on your computer, then refresh.`,
              again: false
            }
          : freshness === 'refused'
            ? {
                title: 'This phone may have been removed',
                text: 'Every workspace that answered refused this phone. It may have been removed on your computer.',
                again: true
              }
            : undefined
      const saying = JSON.stringify(say ?? null)
      if (saying !== noticed) {
        noticed = saying
        notice.replaceChildren(
          ...(say ? [h('h2', {}, say.title), h('p', {}, say.text)] : []),
          ...(say?.again ? [button('Connect again', () => welcome(), 'primary')] : [])
        )
        notice.hidden = !say
      }
      change(status, {
        text:
          freshness === 'checking'
            ? 'Checking for changes…'
            : freshness === 'fresh'
              ? `Up to date, ${ago(directory.checkedAt)}`
              : freshness === 'offline'
                ? `Nothing answered. This list is from ${day(directory.checkedAt)}.`
                : `This list is from ${day(directory.checkedAt)}.`
      })
      change(asking, { off: freshness === 'checking' })
      const wanted = directory.view.rows
      const kept = new Set(wanted.map((row) => row.workspace))
      for (const [workspace, view] of views)
        if (!kept.has(workspace)) {
          view.element.remove()
          views.delete(workspace)
        }
      wanted.forEach((row, index) => {
        let view = views.get(row.workspace)
        if (!view) views.set(row.workspace, (view = rowView()))
        view.update(row)
        if (rows.children[index] !== view.element)
          rows.insertBefore(view.element, rows.children[index] ?? null)
      })
      change(rows, { hidden: !wanted.length })
      change(none, { hidden: wanted.length > 0 })
      change(newer, { hidden: !update })
    }
    current = () => {
      render()
      watch()
    }
    let settle: ReturnType<typeof setTimeout> | undefined
    addEventListener(
      'scroll',
      () => {
        clearTimeout(settle)
        settle = setTimeout(watch, 150)
      },
      { passive: true, signal }
    )
    signal.addEventListener('abort', () => {
      clearTimeout(settle)
      standDown()
    })
    current()
    lookAgain()
  })
}
const sameTarget = (a: Row, b: Row) =>
  a.workspace === b.workspace && a.incarnation === b.incarnation

function switcher(row: Row) {
  const select = h(
    'select',
    {
      class: 'switcher',
      attrs: { 'aria-label': 'Workspace' },
      on: {
        change: () => {
          const next = directory.view.rows.find((r) => r.workspace === select.value)
          if (next) workspace(next)
        }
      }
    },
    ...directory.view.rows
      .filter((r) => r.capabilities.attach)
      .map((r) =>
        h('option', { attrs: { value: r.workspace, selected: sameTarget(r, row) } }, r.label)
      )
  )
  return select
}
const kinds = { shell: 'Shell', claude: 'Claude', codex: 'Codex', task: 'Task' }

function workspace(row: Row) {
  screen((signal) => {
    const body = h(
      'main',
      { class: 'page' },
      h('p', { attrs: { 'aria-live': 'polite' } }, 'Connecting…')
    )
    show(bar(switcher(row), back(list)), body)
    const fail = (error: unknown) => {
      if (signal.aborted) return
      const code = error instanceof AccessFault ? error.code : undefined
      const stale = code === 'stale_target'
      // Only the workspace itself, with its key proven, gets this far with that word.
      const ended = code === 'revoked'
      if (ended) removal()
      body.replaceChildren(
        h(
          'p',
          { class: 'problem', attrs: { role: 'alert' } },
          stale ? 'This workspace was replaced. Refresh the list to see the new one.' : words(error)
        ),
        h(
          'div',
          { class: 'actions' },
          stale
            ? button('Refresh', () => (list(), startOver()), 'primary')
            : !ended && button('Try again', () => workspace(row), 'primary'),
          (ended || error instanceof Refused) &&
            button('Connect again', () => welcome(), ended ? 'primary' : '')
        )
      )
    }
    const start = (kind: 'shell' | 'claude' | 'codex') => async () => {
      body.replaceChildren(h('p', { attrs: { 'aria-live': 'polite' } }, 'Starting…'))
      try {
        const channel = await network.runtime(row)
        try {
          terminal(row, await channel.call('terminal.create', { kind, cols: 80, rows: 24 }))
        } finally {
          channel.close()
        }
      } catch (error) {
        fail(error)
      }
    }
    network
      .runtime(row)
      .then(async (channel) => {
        const terminals = await channel.call('terminal.list', {}).finally(() => channel.close())
        if (signal.aborted) return
        const running = terminals.filter((t) => t.state === 'running').reverse()
        const ended = terminals
          .filter((t) => t.state !== 'running')
          .reverse()
          .slice(0, 5)
        body.replaceChildren(
          ...(running.length
            ? [
                h('h2', {}, 'Running'),
                h(
                  'ul',
                  { class: 'rows' },
                  ...running.map((t) =>
                    h(
                      'li',
                      { class: 'row' },
                      h(
                        'div',
                        { class: 'what' },
                        h('h3', {}, t.title),
                        h(
                          'span',
                          { class: 'small' },
                          `${kinds[t.kind]}, started ${ago(t.createdAt)}`
                        )
                      ),
                      t.activity === 'active' && h('p', { class: 'state on' }, 'Working'),
                      h(
                        'div',
                        { class: 'actions' },
                        button('Continue', () => terminal(row, t), 'primary', {
                          'aria-label': `Continue ${t.title}`
                        })
                      )
                    )
                  )
                )
              ]
            : [h('p', {}, 'Nothing is running here yet.')]),
          h('h2', {}, 'Start something new'),
          h(
            'div',
            { class: 'actions wrap' },
            button('Shell', () => void start('shell')()),
            button('Claude', () => void start('claude')()),
            button('Codex', () => void start('codex')())
          ),
          h(
            'p',
            { class: 'small' },
            'What you start here keeps running when you close your phone. Programs started in an ordinary terminal or an Orca pane do not appear here.'
          ),
          ...(ended.length
            ? [
                h('h2', {}, 'Ended'),
                h(
                  'ul',
                  { class: 'rows' },
                  ...ended.map((t) =>
                    h(
                      'li',
                      { class: 'row' },
                      h(
                        'div',
                        { class: 'what' },
                        h('h3', {}, t.title),
                        h(
                          'span',
                          { class: 'small' },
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

function terminal(row: Row, info: TerminalInfo) {
  screen((signal) => {
    const status = h('p', { class: 'status', attrs: { role: 'status' } }, 'Connecting…')
    const notice = h('div', { class: 'notice' })
    const host = h('main', { class: 'full' }, status, notice)
    show(
      bar(
        switcher(row),
        back(() => workspace(row))
      ),
      host
    )
    document.documentElement.classList.add('in-terminal')
    signal.addEventListener('abort', () => document.documentElement.classList.remove('in-terminal'))
    void import('./terminal-view').then(({ terminalView }) => {
      if (signal.aborted) return
      let state: Status = { kind: 'connecting' }
      const describeState = () => {
        const { writer, state: running, exitCode } = session.info
        if (state.kind === 'ended')
          return state.code === 'revoked'
            ? 'This phone was removed. Its access has ended.'
            : state.code === 'not_found'
              ? 'This program is no longer there.'
              : state.reason
        if (running === 'exited') return `Finished with code ${exitCode ?? 'unknown'}.`
        if (state.kind === 'connecting') return 'Connecting…'
        if (state.kind === 'refused') return refusedLine
        if (state.kind === 'waiting') return 'Connection lost. Trying again…'
        return writer === 'you' ? '' : 'Someone else is typing on another device.'
      }
      const render = () => {
        const text = describeState()
        const mine = session.info.writer === 'you'
        const typing = state.kind === 'live' && mine && session.info.state === 'running'
        status.replaceChildren(
          text,
          ...(state.kind === 'live' && !mine && session.info.state === 'running'
            ? [button('Take over', () => void session.claim().catch(() => {}), 'quiet')]
            : []),
          ...(state.kind === 'refused' || (state.kind === 'ended' && state.code === 'revoked')
            ? [button('Connect again', () => welcome(), 'quiet')]
            : [])
        )
        status.toggleAttribute('hidden', !text)
        view.editable(typing)
      }
      const view = terminalView(
        (text) => {
          if (session.type(text)) notice.replaceChildren()
        },
        () => {
          const size = view.fit()
          if (size) session.resize(size)
        }
      )
      host.append(view.element)
      const session = new TerminalSession(row, info, () => network.runtime(row), {
        output: (bytes) => {
          const { cursor } = session
          view.write(bytes, () => session.drawn(cursor))
        },
        skipped: () => view.note('[some earlier output is no longer available]'),
        info: render,
        status: (next) => {
          state = next
          if (next.kind === 'ended' && next.code === 'revoked') removal()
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
      signal.addEventListener('abort', () => {
        session.close()
        view.dispose()
      })
      resume = () => session.reconnect()
      signal.addEventListener('abort', () => (resume = undefined))
      render()
      void session.run()
      view.focus()
    })
  })
}
// Set while a terminal is open, so returning to the app reconnects it at once.
let resume: (() => void) | undefined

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
    const body = h(
      'main',
      { class: 'page' },
      h('p', { attrs: { 'aria-live': 'polite' } }, 'Checking…')
    )
    show(bar(`Start ${row.label}`, back(list)), body)
    const target = {
      workspace: row.workspace,
      incarnation: row.incarnation,
      generation: row.generation
    }
    const key = Object.values(target).join('/')
    const fail = (error: unknown) => {
      if (!signal.aborted)
        body.replaceChildren(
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
          body.replaceChildren(
            h('p', { attrs: { 'aria-live': 'polite' } }, outcomes[now.state]),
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
            body.append(button('Back to the list', list, 'primary'))
            return
          }
        } finally {
          channel.close()
        }
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
    }
    async function begin(status: Reply<'authority', 'status'>) {
      const operation = 'op-' + hex(random(16))
      // Kept before anything is sent. After a reload the phone asks about this one, and starts no other.
      const open = { ...((await load('wake')) ?? {}), [key]: operation }
      await keep((store) => store.put(open, 'wake'))
      body.replaceChildren(h('p', { attrs: { 'aria-live': 'polite' } }, 'Starting…'))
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
        return body.replaceChildren(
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
      body.replaceChildren(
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

function settings() {
  screen(() => {
    const { scopes, until } = directory.view
    const allowed = scopes.includes('wake')
      ? 'See, open and start workspaces'
      : scopes.includes('attach')
        ? 'See and open workspaces'
        : 'See the list only'
    show(
      bar('Settings', back(list)),
      h(
        'main',
        { class: 'page' },
        h(
          'dl',
          {},
          h('dt', {}, 'This phone'),
          h('dd', {}, paired!.name),
          h('dt', {}, 'It may'),
          h('dd', {}, allowed),
          h('dt', {}, 'Access ends'),
          h('dd', {}, `${day(until)}, unless your computer is used before then`),
          h('dt', {}, 'App version'),
          h('dd', {}, VERSION)
        ),
        h('h2', {}, 'Forget this phone'),
        h(
          'p',
          {},
          'Erases its keys and list from this phone. To use it again you need your computer. Remove it there too, with ',
          h('code', {}, 'nodia devices'),
          '.'
        ),
        button('Forget this phone…', forgetting, 'danger')
      )
    )
  })
}
function forgetting() {
  message(
    'Forget this phone?',
    'It loses access at once and cannot get it back without your computer.',
    button(
      'Forget it',
      () => {
        network.reset()
        forget().then(
          () => location.reload(),
          (error) => message('Not erased', words(error), button('Back', settings, 'primary'))
        )
      },
      'danger'
    ),
    button('Keep it', settings, 'quiet')
  )
}

// Start ------------------------------------------------------------------------------------------

function returning() {
  if (!paired) return
  if (document.visibilityState !== 'visible') return standDown()
  // Sockets rarely survive the background, and nothing here relies on them doing so.
  startOver()
  resume?.()
}
// The on-screen keyboard covers the page on iOS. Terminals use only what is left visible.
const fitKeyboard = () =>
  document.documentElement.style.setProperty(
    '--visible',
    `${visualViewport?.height ?? innerHeight}px`
  )

export async function start(invited: Invitation | AccessFault | undefined) {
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
  fitKeyboard()
  visualViewport?.addEventListener('resize', fitKeyboard)
  document.addEventListener('visibilitychange', returning)
  addEventListener('online', returning)
  addEventListener('pageshow', (event) => event.persisted && returning())
  if (invited instanceof AccessFault) return welcome(invited.message)
  // Opening a link is not a decision. Somebody else may have sent it.
  if (invited) return asked(invited, known !== undefined)
  if (typeof known === 'string') return welcome(known)
  if (!known || !stored) return welcome()
  try {
    enter(known, await openDirectory(stored.value, known.owner, device, stored.checkedAt))
    if (wasRemoved) removal()
    current?.()
  } catch {
    welcome(unreadable)
  }
}
// An invitation that arrived while the app was open. It only asks, like one the app was opened with.
export function invite(invited: Invitation | AccessFault) {
  if (!device) return
  if (invited instanceof AccessFault) return paired ? undefined : welcome(invited.message)
  asked(invited, paired !== undefined)
}
export function offer(worker: ServiceWorker) {
  update = worker
  current?.()
}
