import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { fromBase64, hex, random, type Bytes } from '../protocol/bytes'
import { chatLimits, chatMethods, type Ask, type ChatStatus, type ChatWhy } from '../protocol/chat'
import { AccessFault, activity, label, terminalInfo, type TerminalInfo } from '../protocol/schema'
import { LocalPeer } from '../local/peer'
import { durable } from '../local/files'
import { asked, fits, Journal } from './chat/journal'
import { chatPlan, fromAdapter, request, type Settled, type ToAdapter } from './chat/seam'

// One process per terminal. It owns the PTY, so the network side can crash or be upgraded freely.
export const launch = z.strictObject({
  terminal: terminalInfo.shape.terminal,
  life: terminalInfo.shape.life,
  kind: terminalInfo.shape.kind,
  title: label,
  argv: z.array(z.string()).min(1).max(256),
  cwd: z.string().min(1),
  cols: terminalInfo.shape.cols,
  rows: terminalInfo.shape.rows,
  // Whether this terminal's agent can have a chat, as it was found before it was started.
  chat: chatPlan.optional()
})
export type Launch = z.infer<typeof launch>
export const record = z.strictObject({
  version: z.literal(1),
  // Not the chat: this file is read by whatever version comes next or before.
  ...launch.omit({ argv: true, cwd: true, chat: true }).shape,
  createdAt: z.number().int().positive(),
  exitCode: z.number().int().optional(),
  exited: z.boolean()
})
export type HostRecord = z.infer<typeof record>
// Local view of a terminal. `writer` is resolved for each viewer before anything leaves the machine.
export type HostInfo = Omit<TerminalInfo, 'writer' | 'state'> & {
  state: 'running' | 'exited'
  writer?: string
  // The last accepted input from a person, for the activity report.
  inputAt?: number
  // When the agent in it last said that it works. An agent that was interrupted says nothing more.
  workedAt?: number
}

const scrollback = 1024 * 1024
const windowBytes = 256 * 1024
const chunkBytes = 32 * 1024
const keepExitedMs = 60 * 60_000
// How long the last word of a session in the background counts. One that is ended from outside, or that
// waits for an answer nobody sees, never says that it is done.
const behindMs = Number(process.env.NODIA_TEST_BEHIND_MS ?? 60 * 60_000)
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"

type Viewer = {
  peer: LocalPeer
  name?: string
  sent: number
  acked: number
  attached: boolean
  // What it is to the chat: the agent's adapter, a request that waits, or a phone that follows.
  chat?: 'adapter' | 'ask' | 'reader'
  // How many messages in a row did not fit, and whether it was told of a change it has not read.
  strikes: number
  told: boolean
}
type Message = Record<string, unknown>
type Sent = { state: 'started' | 'waiting' }
type How = 'started' | 'halted' | 'refused' | 'lost'
type Pending = { viewer: Viewer; id: unknown; ask: Ask; timer: NodeJS.Timeout }
// Whose message it is, and until when that phone may open terminals here as far as is known.
const sender = z.object({ by: z.string(), until: z.number() })
type Sender = z.infer<typeof sender>
// A message that the agent was given. `waited` when it had to wait for that first.
type Handed = { text: string; waited?: Sender; doomed?: boolean }

const startingMs = 30_000
// Things that belong together may come this far apart: the agent's own hooks and whatever speaks
// for it, a message that begins and the turn that it begins.
const togetherMs = 2_000
// A request belongs to an agent that waits. The agent says that it waits before it asks, so a
// request without a wait is one that its own settings answer, and is held up no longer than this.
const soonMs = 300
// The agent says idle for a moment between a turn and a prompt that was queued at the computer.
// It is given a message only when it has been idle for this long.
const calmMs = 300
const mostStrikes = 5
// One request is open and eight wait behind it.
const mostAsks = 9
const keptSends = 256
const keptHanded = 16
const adapterSays = new Set<unknown>(fromAdapter.options.map((option) => option.shape.do.value))
// A test cannot wait as long as a person may.
const within = (ms: number) => Math.min(ms, Number(process.env.NODIA_TEST_CHAT_MS ?? ms))
const unsent = (how: Exclude<How, 'started'>) =>
  how === 'halted'
    ? new AccessFault('conflict', 'It was stopped at the computer and waits for input there')
    : how === 'refused'
      ? new AccessFault('invalid', 'This cannot be sent from here')
      : new AccessFault('unavailable', 'This may not have arrived')
const takenBack = () => new AccessFault('not_found', 'This message was taken back')
const notTaken = 'The agent did not take this message from a phone:'
const notConfirmed =
  'The agent was given this message from a phone and never said so. It may not have run:'

// The conversation of the agent in one terminal: what its adapter reports is kept here, and phones
// read it, send into it and answer its requests through the daemon. `typed` counts as a person's input,
// and `rested` is the agent saying that neither it nor a helper works: its hooks say nothing when
// somebody stopped a turn.
function chatOf(spec: Launch, typed: () => void, rested: () => void) {
  const planned = spec.chat !== undefined && spec.chat.why === undefined
  let journal = new Journal()
  let adapter: Viewer | undefined
  let session: string | undefined
  let status: ChatStatus = planned ? 'starting' : 'none'
  let why: ChatWhy | undefined = spec.chat ? spec.chat.why : 'agent'
  let turn: string | undefined
  // The turn that was told to stop from here. Its end is then not somebody at the computer.
  let stopped: string | undefined
  let halted = false
  // Who sent the message that waits.
  let from: Sender | undefined
  // The one message that the adapter was just given, until it says what became of it or time is up.
  let out:
    | { send: string; timer: NodeJS.Timeout; stated: boolean; confirm: PromiseWithResolvers<Sent> }
    | undefined
  // Every message that the agent has and has said nothing about. It may still begin.
  const handed = new Map<string, Handed>()
  // A message that was stopped before it began has begun. Its turn ends as soon as it has a name.
  let abortBy = 0
  // Whether a phone has answered a request since the agent last went on.
  let answered = false
  let apart: NodeJS.Timeout | undefined
  // Since when the agent is idle, and the wait for that to have lasted.
  let idleAt = 0
  let calming: NodeJS.Timeout | undefined
  // The agent's own hooks have run: it is past asking whether to trust its folder.
  let hooked = false
  // The conversation began before anything of it was told here.
  let late = false
  // The agent has moved this conversation into a session that it runs in the background, which has
  // no chat. Here it is then as if nothing spoke for it, whatever still does.
  let away = false
  const readers = new Set<Viewer>()
  const asks: Pending[] = []
  // What became of each message, for whoever sends it again after a lost reply.
  const sends = new Map<string, Promise<Sent>>()

  // The request that is shown. None while the agent does not wait: then nobody is asked, whatever
  // its hook asks here, and a phone must not allow what the agent's settings are about to refuse.
  const open = () => (status === 'waiting' ? asks[0] : undefined)
  // Says only that there is something to read, and not again before it was read.
  function changed() {
    journal.ask = open()?.ask
    for (const reader of readers) {
      if (reader.told) continue
      reader.told = true
      reader.peer.send({ chat: 'changed' })
    }
  }
  // Nothing has spoken for the agent. It may still be asking whether to trust its folder. Once its
  // own hooks have run that is not it: then its mods are switched off.
  function silent() {
    if (session !== undefined || status === 'ended') return
    ;[status, why] = ['none', hooked ? 'off' : 'trust']
    changed()
  }
  if (planned) setTimeout(silent, within(startingMs))

  function settle(pending: Pending, answer: Settled['answer'] = { is: 'none' }) {
    clearTimeout(pending.timer)
    asks.splice(asks.indexOf(pending), 1)
    pending.viewer.peer.send({ answer, re: pending.id })
    pending.viewer.peer.close()
  }
  const settleAll = () => [...asks].forEach((pending) => settle(pending))
  // A request without an agent that waits is given a moment, and so is the rest of them when the
  // agent goes on: two were asked at once, or the agent's settings answer it and it never waits.
  function pair() {
    if (status !== 'waiting' && asks.length)
      apart ??= setTimeout(() => {
        apart = undefined
        settleAll()
        flush()
        changed()
      }, within(soonMs))
    else apart = void clearTimeout(apart)
  }

  function remember(send: string, reply: Promise<Sent>) {
    // Whoever asked has its own copy of a refusal. This one only waits for a repetition.
    reply.catch(() => {})
    sends.set(send, reply)
    if (sends.size > keptSends) sends.delete(sends.keys().next().value!)
  }
  const refused = (send: string, fault: AccessFault) => remember(send, Promise.reject(fault))
  // The message that waits leaves its place, and whoever sends it again hears why.
  function take(fault: AccessFault) {
    const waiting = journal.waiting
    journal.waiting = from = undefined
    if (waiting) refused(waiting.send, fault)
    return waiting
  }
  const note = (about: string, text: string) =>
    journal.upsert({ kind: 'note', text: `${about}\n\n${text}` }, Date.now())
  function abort(ending: string) {
    stopped = ending
    adapter?.peer.send({ chat: 'abort', turn: ending } satisfies ToAdapter)
  }
  function submit(send: string, text: string, waited?: Sender) {
    const confirm = Promise.withResolvers<Sent>()
    const timer = setTimeout(() => sent(send, 'lost'), within(chatLimits.confirmMs))
    remember(send, confirm.promise)
    handed.set(send, { text, waited })
    if (handed.size > keptHanded) handed.delete(handed.keys().next().value!)
    out = { send, timer, confirm, stated: false }
    adapter!.peer.send({ chat: 'submit', send, text } satisfies ToAdapter)
    return confirm.promise
  }
  // The agent would run a message that it queued itself right after a stop. So a message goes out
  // only to an agent that is idle, asks nothing, and has said what became of the one before.
  const free = () =>
    status === 'idle' && !halted && !out && !asks.length && adapter !== undefined && !away
  const calm = () => idleAt + within(calmMs) - Date.now()
  function flush() {
    const waiting = journal.waiting
    if (!waiting || !free()) return
    if (calm() > 0) {
      calming ??= setTimeout(() => {
        calming = undefined
        flush()
        changed()
      }, calm())
      return
    }
    const by = from
    if (!by || by.until <= Date.now()) return void take(takenBack())
    journal.waiting = from = undefined
    void submit(waiting.send, waiting.text, by)
  }
  // What the agent says became of a message, or `lost` when it has said nothing in time.
  function sent(send: string, how: How) {
    const given = handed.get(send)
    if (!given) return
    const mine = out?.send === send ? out : undefined
    if (mine) {
      clearTimeout(mine.timer)
      out = undefined
    }
    let fate: Sent | AccessFault = how === 'started' ? { state: 'started' } : unsent(how)
    if (how !== 'lost') handed.delete(send)
    if (how === 'started') {
      if (mine) halted = false
      // Its turn has begun, unless the agent has said so itself since it was given the message.
      if (mine && !mine.stated && status === 'idle') status = 'working'
      // It was stopped before it began. Unless the turn that was stopped still runs, it has begun
      // one of its own, which is known by now or will be in a moment.
      if (given.doomed && turn !== undefined && turn !== stopped) abort(turn)
      else if (given.doomed && turn === undefined) abortBy = Date.now() + within(togetherMs)
    } else if (how === 'halted' && given.waited && !given.doomed && !journal.waiting) {
      // The agent has dropped it. It waits again, until the agent has worked, unless it was stopped.
      journal.waiting = { send, text: given.text, at: Date.now() }
      from = given.waited
      fate = { state: 'waiting' }
    } else if (given.waited) note(how === 'lost' ? notConfirmed : notTaken, given.text)
    if (how === 'halted') halted = true
    const reply = fate instanceof AccessFault ? Promise.reject<Sent>(fate) : Promise.resolve(fate)
    remember(send, reply)
    mine?.confirm.resolve(reply)
    flush()
    changed()
  }
  // Nothing more will be heard about the message that was just given.
  const giveUp = () => out && sent(out.send, 'lost')

  function hears(viewer: Viewer, { id: _id, ...message }: Message) {
    const parsed = fromAdapter.safeParse(message)
    const said = planned && status !== 'ended' && parsed.success ? parsed.data : undefined
    const anybody = said?.do === 'chat.join' || said?.do === 'chat.left'
    if (!said || (!anybody && viewer !== adapter)) {
      // Whoever keeps saying what does not fit is not the adapter of this terminal's agent.
      if (++viewer.strikes >= mostStrikes) viewer.peer.socket.destroy()
      throw new AccessFault('invalid')
    }
    viewer.strikes = 0
    // It is on the screen again when somebody types into it there, or when it begins another
    // conversation. A prompt from a phone that it still had is no sign of that.
    const here = said.do === 'chat.entry' && said.kind === 'person' && !handed.size
    if (here || (said.do === 'chat.join' && said.session !== session)) away = false
    if (said.do === 'chat.left') {
      // Only this chat's own conversation: the agent's one daemon starts the background sessions
      // of every terminal with the socket of the first.
      if (said.session !== session?.replace(/~\d+$/, '')) return {}
      away = true
      // A message that the agent still has would begin where nobody sees it.
      for (const given of handed.values()) given.doomed = true
      settleAll()
      giveUp()
    } else if (said.do === 'chat.join') {
      if (viewer !== adapter) adapter?.peer.send({ chat: 'leave' } satisfies ToAdapter)
      adapter = viewer
      viewer.chat = 'adapter'
      why = undefined
      if (said.session !== session) {
        // Another conversation. Nothing that was meant for the one before reaches it, and what the
        // agent says later about a message of the one before is not about this one.
        session = said.session
        take(new AccessFault('stale_target', 'This conversation is over'))
        giveUp()
        handed.clear()
        settleAll()
        journal = new Journal('ch-' + hex(random(8)))
        late = said.lost === true
        ;[status, turn, stopped, halted] = ['idle', undefined, undefined, false]
        ;[abortBy, answered, idleAt] = [0, false, Date.now()]
      }
    } else if (said.do === 'chat.entry') journal.upsert(said, Date.now())
    else if (said.do === 'chat.state') {
      // Its own turn, as far as can be told: idle says nothing about a message that was just given.
      if (out && said.status !== 'idle') out.stated = true
      if (status === 'waiting' && said.status !== 'waiting') {
        // It goes on because a phone answered, or else what it asked first has been answered where
        // it runs.
        if (!answered && asks.length) settle(asks[0])
        answered = false
      }
      if (said.status === 'idle' && status !== 'idle') idleAt = Date.now()
      status = said.status
      if (status === 'idle') rested()
      turn = status === 'idle' ? undefined : (said.turn ?? turn)
      if (said.turn !== undefined && said.turn !== stopped) stopped = undefined
      if (status !== 'idle') halted = false
      if (turn !== undefined && turn === said.turn && Date.now() < abortBy) abort(turn)
      if (said.turn !== undefined) abortBy = 0
      flush()
    } else if (said.do === 'chat.ended') {
      settleAll()
      const ordered = stopped !== undefined && (said.turn ?? stopped) === stopped
      if (ordered) stopped = undefined
      else if (said.how === 'aborted') halted = true
      if (said.turn === undefined || said.turn === turn) turn = undefined
      if (said.text) journal.upsert({ kind: 'note', text: said.text }, Date.now())
    } else sent(said.send, said.how)
    pair()
    changed()
    return {}
  }

  // From the hook that waits. It is answered once, now or when the request is settled.
  function wants(viewer: Viewer, { id, ...message }: Message) {
    const parsed = request.safeParse(message)
    // Without an adapter nobody here would learn that the computer has answered.
    const nobody = !adapter || away || status === 'ended'
    if (!parsed.success || viewer.chat || nobody || asks.length >= mostAsks)
      return void viewer.peer.send({ answer: { is: 'none' }, re: id } satisfies Settled & Message)
    viewer.chat = 'ask'
    const pending: Pending = {
      viewer,
      id,
      ask: asked('as-' + hex(random(8)), parsed.data, Date.now()),
      timer: setTimeout(() => {
        settle(pending)
        pair()
        flush()
        changed()
      }, within(chatLimits.askMs))
    }
    asks.push(pending)
    pair()
    changed()
  }

  const params = <M extends keyof typeof chatMethods>(method: M, message: Message) => {
    const p = chatMethods[method].params.parse(message.p) as z.infer<
      (typeof chatMethods)[M]['params']
    >
    if (p.life !== spec.life) throw new AccessFault('stale_target', 'This terminal was restarted')
    return p
  }
  // Only the conversation that is there now can be spoken to.
  const current = <P extends { chat: string }>(p: P) => {
    if (p.chat !== journal.chat) throw new AccessFault('stale_target', 'This conversation is over')
    return p
  }
  function serves(viewer: Viewer, message: Message): object | Promise<object> {
    switch (message.do) {
      case 'chat.read': {
        const p = params('chat.read', message)
        viewer.chat = 'reader'
        viewer.told = false
        readers.add(viewer)
        const page = journal.read(p)
        const lost = page.lost || late
        if (away) return { v: 1, ...page, lost, status: 'idle', why: 'stopped' }
        return { v: 1, ...page, lost, status, why, turn, halted: halted || undefined }
      }
      case 'chat.detail': {
        const detail = journal.detail(current(params('chat.detail', message)).entry)
        if (!detail) throw new AccessFault('not_found', 'This is no longer kept')
        return detail
      }
      case 'chat.send': {
        const p = params('chat.send', message)
        const before = sends.get(p.send)
        if (before) return before.then((was) => ({ ...was, duplicate: true }))
        current(p)
        const by = sender.parse(message)
        if (!adapter || status === 'ended' || away)
          throw new AccessFault('unavailable', 'Nothing follows this conversation now')
        if (halted) throw unsent('halted')
        let reply: Promise<Sent>
        if (free() && calm() <= 0 && !journal.waiting) reply = submit(p.send, p.text)
        else {
          if (journal.waiting) throw new AccessFault('limit', 'One message is waiting already')
          journal.waiting = { send: p.send, text: p.text, at: Date.now() }
          from = by
          remember(p.send, (reply = Promise.resolve({ state: 'waiting' })))
          flush()
        }
        typed()
        changed()
        return reply.then((now) => ({ ...now, duplicate: false }))
      }
      case 'chat.unsend': {
        const p = current(params('chat.unsend', message))
        // Only while it waits here. Whoever gets a text back sends it again.
        if (journal.waiting?.send !== p.send)
          throw new AccessFault('not_found', 'This message has gone out')
        const { text } = take(takenBack())!
        changed()
        return { text }
      }
      case 'chat.answer': {
        const p = current(params('chat.answer', message))
        const shown = open()
        if (shown?.ask.ask !== p.ask) throw new AccessFault('conflict', 'Already answered')
        if (!shown.ask.answerable || !fits(shown.ask, p.answer))
          throw new AccessFault('invalid', 'This cannot be answered from here')
        settle(shown, p.answer)
        answered = true
        typed()
        pair()
        changed()
        return {}
      }
      case 'chat.stop': {
        const p = current(params('chat.stop', message))
        if (!adapter || away)
          throw new AccessFault('unavailable', 'Nothing follows this conversation now')
        // A turn that is over needs no stopping, and no later one was meant.
        if (p.turn !== turn) return {}
        // Whoever stops the agent does not mean to start it again: not with the message that
        // waits, and not with one that the agent has already and may still begin.
        const waiting = take(takenBack())
        for (const given of handed.values()) given.doomed = true
        abort(p.turn)
        changed()
        return { text: waiting?.text }
      }
      // From the daemon, when the directory changes and as time passes: until when each key may
      // open terminals here. A message waits no longer than its sender may, and one that the agent
      // has already is stopped if it still begins.
      case 'chat.access': {
        const may = z.record(z.string(), z.number()).parse(message.may)
        for (const given of handed.values())
          if (given.waited && (may[given.waited.by] ?? 0) <= Date.now()) given.doomed = true
        if (!from) return {}
        from.until = may[from.by] ?? 0
        if (from.until > Date.now()) return {}
        take(takenBack())
        changed()
        return {}
      }
    }
    throw new AccessFault('invalid')
  }

  return {
    says(viewer: Viewer, message: Message) {
      if (message.do === 'chat.ask') return wants(viewer, message)
      return adapterSays.has(message.do) ? hears(viewer, message) : serves(viewer, message)
    },
    // One of the hooks that the agent was started with has spoken.
    alive() {
      if (hooked || !planned) return
      hooked = true
      setTimeout(silent, within(togetherMs))
    },
    gone(viewer: Viewer) {
      readers.delete(viewer)
      const pending = asks.find((p) => p.viewer === viewer)
      if (pending) {
        clearTimeout(pending.timer)
        asks.splice(asks.indexOf(pending), 1)
      }
      if (viewer === adapter) {
        adapter = undefined
        if (status === 'ended') return
        // What reported the agent is gone, so nothing more is known of it.
        status = 'idle'
        why = 'stopped'
        turn = undefined
        settleAll()
        giveUp()
      } else if (!pending) return
      pair()
      flush()
      changed()
    },
    end() {
      ;[status, why, turn, halted, away] = ['ended', undefined, undefined, false, false]
      take(takenBack())
      settleAll()
      giveUp()
      pair()
      changed()
    }
  }
}

export async function hostTerminal(dir: string, spec: Launch) {
  process.chdir(dir)
  const base = join('t', spec.terminal.slice(3))
  const ttyFile = base + '.tty'
  const createdAt = Date.now()
  const chunks: Bytes[] = []
  let first = 0
  let end = 0
  // How far anybody's terminal has drawn it.
  let shown = 0
  let exitCode: number | undefined
  let exited = false
  let writer: string | undefined
  // Who typed and went away. It types again when it returns, unless somebody typed meanwhile.
  let left: string | undefined
  let inputAt: number | undefined
  let workedAt: number | undefined
  let { cols, rows } = spec
  // A supervised task is busy until it exits. An agent says so itself, and until its first word nothing
  // is known about it. A shell is never assumed busy.
  let state: z.infer<typeof activity> = spec.kind === 'task' ? 'active' : 'unknown'
  // The session that said so, and those at work in the background of this terminal.
  let front: string | undefined
  const behind = new Map<string, NodeJS.Timeout>()
  const heard = new Set<string>()
  const viewers = new Set<Viewer>()
  const writes = new Map<string, string[]>()
  const chat = chatOf(spec, typed, () => {
    state = 'idle'
    announce()
  })

  const save = () =>
    durable(
      base + '.json',
      JSON.stringify(
        record.parse({
          version: 1,
          terminal: spec.terminal,
          life: spec.life,
          kind: spec.kind,
          title: spec.title,
          cols,
          rows,
          createdAt,
          exitCode,
          exited
        })
      )
    )
  const info = (): HostInfo => ({
    terminal: spec.terminal,
    life: spec.life,
    kind: spec.kind,
    title: spec.title,
    state: exited ? 'exited' : 'running',
    exitCode,
    createdAt,
    cols,
    rows,
    writer,
    // The agent goes on in the background when the program on the screen has ended.
    activity: behind.size ? 'active' : exited ? 'idle' : state,
    inputAt,
    workedAt
  })
  // Those that speak for the agent or follow its chat hear of the chat alone.
  const announce = () => {
    for (const viewer of viewers) if (!viewer.chat) viewer.peer.send({ info: info() })
  }
  // A person typed, in the terminal or into the chat. Whoever only watches for that is told.
  function typed() {
    inputAt = Date.now()
    for (const other of viewers)
      if (!other.attached && !other.chat) other.peer.send({ info: info() })
  }

  // `script` from util-linux allocates the PTY. Nothing native has to be shipped or compiled.
  const command = [
    `stty rows ${rows} cols ${cols}`,
    `tty > ${quote(join(dir, ttyFile))}`,
    `cd ${quote(spec.cwd)}`,
    'exec ' + spec.argv.map(quote).join(' ')
  ].join(' && ')
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  env.LANG ??= 'C.UTF-8'
  const child = spawn('/usr/bin/env', ['SHELL=/bin/sh', 'script', '-qfec', command, '/dev/null'], {
    cwd: dir,
    env: { ...env, NODIA_USER_SHELL: env.SHELL ?? '', NODIA_TERMINAL: join(dir, base + '.sock') },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  child.stdin.on('error', () => {})

  function pump(viewer: Viewer) {
    if (!viewer.attached) return
    while (viewer.sent < end && viewer.sent - viewer.acked < windowBytes) {
      // A viewer that fell behind the scrollback jumps forward. The cursor shows the gap.
      if (viewer.sent < first) viewer.sent = viewer.acked = first
      let at = first
      for (const chunk of chunks) {
        if (viewer.sent < at + chunk.length) {
          const piece = chunk.subarray(viewer.sent - at)
          viewer.peer.data(viewer.sent, piece)
          viewer.sent += piece.length
          break
        }
        at += chunk.length
      }
    }
  }
  child.stdout.on('data', (data: Buffer) => {
    for (let i = 0; i < data.length; i += chunkBytes)
      chunks.push(new Uint8Array(data.subarray(i, i + chunkBytes)))
    end += data.length
    while (end - first > scrollback && chunks.length > 1) first += chunks.shift()!.length
    for (const viewer of viewers) pump(viewer)
  })
  let finish: () => void
  const finished = new Promise<void>((resolve) => (finish = resolve))
  // Nobody is to come back to it once it was told to stop.
  let stopping = false
  child.on('close', (code) => {
    exited = true
    exitCode = code ?? undefined
    try {
      save()
    } catch {
      // A full disk. Whoever asks this process still hears how the program ended.
    }
    announce()
    chat.end()
    // Whatever works in the background says so here, and nowhere else.
    const end = () => void (behind.size ? setTimeout(end, 60_000) : finish())
    setTimeout(stopping ? finish : end, stopping ? 0 : keepExitedMs)
  })

  function resize(next: { cols: number; rows: number }) {
    if ((next.cols === cols && next.rows === rows) || exited) return
    ;({ cols, rows } = next)
    if (!existsSync(ttyFile)) return
    const tty = readFileSync(ttyFile, 'utf8').trim()
    if (/^\/dev\/pts\/\d+$/.test(tty))
      execFile('stty', ['-F', tty, 'rows', String(rows), 'cols', String(cols)], () => {})
    announce()
  }
  const dimensions = z.object({ cols: launch.shape.cols, rows: launch.shape.rows })
  const present = (name?: string) =>
    name !== undefined && [...viewers].some((v) => v.attached && v.name === name)

  function answer(viewer: Viewer, message: Message): object | Promise<object> | undefined {
    if (typeof message.name === 'string') viewer.name = message.name
    if (typeof message.do === 'string' && message.do.startsWith('chat.'))
      return chat.says(viewer, message)
    switch (message.do) {
      case 'info':
        return { info: info() }
      case 'attach': {
        const size = dimensions.parse(message)
        const wanted = typeof message.cursor === 'number' ? message.cursor : first
        // A cursor from the future belongs to another run of this terminal.
        const cursor = wanted < first || wanted > end ? first : wanted
        viewer.attached = true
        viewer.sent = viewer.acked = cursor
        // Take over quietly only when whoever was typing is no longer here.
        if (!present(writer) || writer === viewer.name || left === viewer.name) {
          writer = viewer.name
          left = undefined
          resize(size)
        }
        queueMicrotask(() => pump(viewer))
        queueMicrotask(announce)
        return { cursor, gap: wanted !== cursor, shown, info: info() }
      }
      case 'ack':
        viewer.acked = Math.min(viewer.sent, Math.max(viewer.acked, Number(message.cursor)))
        shown = Math.max(shown, viewer.acked)
        pump(viewer)
        return
      case 'claim':
        writer = viewer.name
        left = undefined
        queueMicrotask(announce)
        return { info: info() }
      case 'write': {
        if (exited) throw new AccessFault('stale_target', 'This program has ended')
        if (viewer.name === undefined || writer !== viewer.name) throw new AccessFault('not_writer')
        const seen = writes.get(viewer.name) ?? []
        const id = String(message.write)
        if (seen.includes(id)) return { duplicate: true }
        left = undefined
        writes.set(viewer.name, [...seen.slice(-255), id])
        child.stdin.write(fromBase64(String(message.data)))
        typed()
        return { duplicate: false }
      }
      case 'resize':
        if (writer === viewer.name) resize(dimensions.parse(message))
        return {}
      case 'activity':
        // Sent by the hooks that this process gave the agent it started.
        if (spec.kind === 'claude') {
          const next = activity.parse(message.state)
          const session = typeof message.session === 'string' ? message.session : undefined
          const hidden = session !== undefined && message.behind === true
          if (exited && !hidden) return {}
          if (hidden) {
            // At its first word: the one on the screen was moved there, and says nothing more here.
            if (front && message.from === front && !heard.has(session)) state = 'idle'
            heard.add(session)
            clearTimeout(behind.get(session))
            behind.delete(session)
            const over = () => {
              behind.delete(session)
              announce()
            }
            if (next === 'active') behind.set(session, setTimeout(over, behindMs).unref())
          } else {
            state = next
            front = session
          }
          if (!exited) chat.alive()
          if (next === 'active') workedAt = Date.now()
          announce()
        }
        return {}
      case 'stop':
        stopping = true
        if (exited) finish()
        child.kill('SIGHUP')
        setTimeout(() => child.kill('SIGKILL'), 3000).unref()
        return {}
    }
    throw new AccessFault('invalid')
  }

  const server = createServer((socket) => {
    const viewer: Viewer = {
      peer: new LocalPeer(socket),
      sent: 0,
      acked: 0,
      attached: false,
      strikes: 0,
      told: false
    }
    viewers.add(viewer)
    viewer.peer.onclose = () => {
      viewers.delete(viewer)
      chat.gone(viewer)
      // Whoever typed has gone. A device that is left alone with the terminal need not ask for it.
      const here = new Set([...viewers].flatMap((v) => (v.attached && v.name ? [v.name] : [])))
      if (present(writer) || here.size !== 1) return
      left ??= writer
      ;[writer] = here
      announce()
    }
    viewer.peer.onmessage = (message) => {
      const { id } = message
      const done = (reply?: object) => {
        if (reply && id !== undefined) viewer.peer.send({ ...reply, re: id })
      }
      const refuse = (error: unknown) => {
        const code = error instanceof AccessFault ? error.code : 'invalid'
        const reason = error instanceof AccessFault ? error.message : 'invalid'
        if (id !== undefined) viewer.peer.send({ error: code, reason, re: id })
      }
      try {
        const reply = answer(viewer, message)
        // A message into the chat is answered when the agent has taken it.
        if (reply instanceof Promise) reply.then(done, refuse)
        else done(reply)
      } catch (error) {
        refuse(error)
      }
    }
  })
  rmSync(base + '.sock', { force: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(base + '.sock', resolve)
  })
  chmodSync(base + '.sock', 0o600)
  save()
  await finished
  server.close()
  for (const viewer of viewers) viewer.peer.close()
  rmSync(base + '.sock', { force: true })
  rmSync(ttyFile, { force: true })
}
