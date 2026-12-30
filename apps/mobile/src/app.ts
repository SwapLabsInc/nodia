import { normalizeCode, readInvitation } from '../../../src/access/protocol/pairing'
import { hex, random } from '../../../src/access/protocol/bytes'
import {
  AccessFault,
  label as labelSchema,
  type Invitation,
  type OperationView,
  type Reply,
  type Row,
  type TerminalInfo
} from '../../../src/access/protocol/schema'
import { retryDelay } from '../../../src/access/protocol/limits'
import { ago, button, day, duration, h } from './dom'
import { Network, openDirectory, usesTailscale, type Directory } from './network'
import { defaultRelay, installed, pairOnce, platform, type Way } from './pairing'
import { TerminalSession, type Status } from './session'
import { forget, load, loadPaired, openDevice, save, type Device, type Paired } from './storage'

declare const VERSION: string
type Freshness = 'checking' | 'fresh' | 'offline'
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
const words = (error: unknown) =>
  error instanceof AccessFault ? error.message : 'Something went wrong. Try again.'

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
            codeRelay && button('Enter a code instead', () => typing(codeRelay!), 'quiet')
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
            device,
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
        await save('snapshot', { value: result.directory.verified.snapshot, checkedAt: Date.now() })
        await save('paired', result.paired)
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

function enter(next: Paired, found: Directory) {
  paired = next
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
// Only while somebody has the list in front of them: soon when nothing answered, now and then when
// it did. Nothing is asked from the background or from behind another screen.
function lookAgain() {
  clearTimeout(again)
  if (document.visibilityState !== 'visible' || !paired || blocked || !current) return
  const wait =
    freshness === 'fresh'
      ? Math.max(0, lookedAt + lookEveryMs - Date.now())
      : 1000 + retryDelay(misses)
  again = setTimeout(() => void refresh(), wait)
}
// Rows on screen are the only ones asked whether they answer, each at its own address.
function watch() {
  if (document.visibilityState !== 'visible' || !current) return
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
  if (!paired) return Promise.resolve()
  clearTimeout(again)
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
        saving = saving.then(() => save('snapshot', { value: verified.snapshot, checkedAt }))
        current?.()
      })
      watch()
      const { answered, trust, revoked } = await round
      await saving
      if (mine !== turn) return
      freshness = answered ? 'fresh' : 'offline'
      blocked = revoked
        ? {
            title: 'This phone was removed',
            text: 'Its access was ended from your computer. To use it again, connect it again.'
          }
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
        misses = freshness === 'fresh' ? 0 : misses + 1
        current?.()
        lookAgain()
      }
    }
  })())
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
  const reachable = network.reachable(row)
  const lines = [
    `Last seen ${seen[observed.value]}, ${ago(observed.at)}`,
    reachable === undefined
      ? 'Checking the connection…'
      : reachable
        ? 'Online'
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
  else if (reachable === false)
    reason =
      capabilities.wake && network.canStart()
        ? undefined
        : observed.value === 'paused' || observed.value === 'running'
          ? 'If it is paused, resume it from your computer.'
          : undefined
  return { lines, reachable, reason }
}
const providers = { docker: 'Docker', ssh: 'SSH', luxor: 'Luxor' }
const describe = (row: Row) => `${providers[row.provider]} · ${row.workspace.slice(-4)}`

function list() {
  screen((signal) => {
    const render = () => {
      const { rows } = directory.view
      const old = freshness === 'offline'
      show(
        bar('Workspaces', undefined, button('Settings', settings, 'quiet')),
        h(
          'main',
          { class: 'page list' },
          blocked &&
            h(
              'section',
              { class: 'banner', attrs: { role: 'alert' } },
              h('h2', {}, blocked.title),
              h('p', {}, blocked.text),
              button('Connect again', () => welcome(), 'primary')
            ),
          !blocked &&
            expired() &&
            h(
              'section',
              { class: 'banner', attrs: { role: 'alert' } },
              h('h2', {}, 'Access has ended'),
              h(
                'p',
                {},
                `It ended on ${day(directory.view.until)}, because your computer has not renewed it. Use Nodia on your computer, then refresh.`
              )
            ),
          h(
            'div',
            { class: 'freshness', attrs: { 'aria-live': 'polite' } },
            h(
              'span',
              {},
              freshness === 'checking'
                ? 'Checking for changes…'
                : old
                  ? `Nothing answered. This list is from ${day(directory.checkedAt)}.`
                  : `Up to date, ${ago(directory.checkedAt)}`
            ),
            button('Refresh', startOver, 'quiet', { disabled: freshness === 'checking' })
          ),
          rows.length
            ? h('ul', { class: 'rows' }, ...rows.map(item))
            : h(
                'p',
                { class: 'empty' },
                'No workspaces yet. When you create one on your computer, it appears here by itself.'
              ),
          update &&
            h(
              'div',
              { class: 'freshness' },
              h('span', {}, 'A new version of this app is ready.'),
              button('Update', () => update?.postMessage('activate'), 'quiet')
            )
        )
      )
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
    signal.addEventListener('abort', () => clearTimeout(settle))
    current()
    lookAgain()
  })
}
function item(row: Row) {
  const { lines, reachable, reason } = facts(row)
  const mayOpen = canAttach() && row.capabilities.attach && !blocked && !expired()
  const mayWake =
    reachable === false &&
    row.capabilities.wake &&
    network.canStart() &&
    directory.view.scopes.includes('wake') &&
    !blocked &&
    !expired()
  return h(
    'li',
    { class: 'row', attrs: { 'data-workspace': row.workspace } },
    h(
      'div',
      { class: 'what' },
      h('h2', {}, row.label),
      h('span', { class: 'small' }, describe(row))
    ),
    h('p', { class: reachable ? 'state on' : 'state' }, lines[1]),
    h('p', { class: 'small' }, lines[0]),
    row.note && h('p', { class: 'small' }, row.note),
    reason && h('p', { class: 'small' }, reason),
    h(
      'div',
      { class: 'actions' },
      mayOpen &&
        button('Open', () => workspace(row), reachable ? 'primary' : '', {
          'aria-label': `Open ${row.label}`,
          disabled: reachable === false
        }),
      mayWake &&
        button('Start…', () => void waking(row), 'primary', { 'aria-label': `Start ${row.label}` })
    )
  )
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
      const stale = error instanceof AccessFault && error.code === 'stale_target'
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
            : button('Try again', () => workspace(row), 'primary')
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
      await save('wake', wake)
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
      await save('wake', { ...((await load('wake')) ?? {}), [key]: operation })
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
  if (document.visibilityState !== 'visible') return clearTimeout(again)
  if (!paired) return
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
  const [known, stored] = await Promise.all([
    loadPaired().catch(() => unreadable),
    load('snapshot')
  ])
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
