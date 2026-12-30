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

const startingMs = 30_000
const mostStrikes = 5
// One request is open and eight wait behind it.
const mostAsks = 9
const keptSends = 256
const adapterSays = new Set<unknown>(fromAdapter.options.map((option) => option.shape.do.value))
// A test cannot wait as long as a person may.
const within = (ms: number) => Math.min(ms, Number(process.env.NODIA_TEST_CHAT_MS ?? ms))
const unsent = (how: How) =>
  how === 'halted'
    ? new AccessFault('conflict', 'It was stopped at the computer and waits for input there')
    : how === 'refused'
      ? new AccessFault('invalid', 'This cannot be sent from here')
      : new AccessFault('unavailable', 'This may not have arrived')

// The conversation of the agent in one terminal: what its adapter reports is kept here, and phones
// read it, send into it and answer its requests through the daemon. `typed` counts as a person's input.
function chatOf(spec: Launch, typed: () => void) {
  const planned = spec.chat !== undefined && spec.chat.why === undefined
  let journal = new Journal()
  let adapter: Viewer | undefined
  let session: string | undefined
  let status: ChatStatus = planned ? 'starting' : 'none'
  let why: ChatWhy | undefined = spec.chat ? spec.chat.why : 'agent'
  let turn: string | undefined
  // The turn that a phone told to stop. Its end is then not somebody at the computer.
  let stopped: string | undefined
  let halted = false
  // The one message that the adapter has and has not confirmed.
  let out: { send: string; timer: NodeJS.Timeout; done: (how: How) => void } | undefined
  // The waiting message, once it went out. Unconfirmed, it is never sent a second time.
  let handed: string | undefined
  const readers = new Set<Viewer>()
  const asks: Pending[] = []
  const sends = new Map<string, Promise<Sent>>()

  // Says only that there is something to read, and not again before it was read.
  function changed() {
    journal.ask = asks[0]?.ask
    for (const reader of readers) {
      if (reader.told) continue
      reader.told = true
      reader.peer.send({ chat: 'changed' })
    }
  }
  if (planned)
    setTimeout(() => {
      // Nothing spoke for the agent. It may still be asking whether to trust its folder.
      if (status !== 'starting') return
      ;[status, why] = ['none', 'trust']
      changed()
    }, within(startingMs))

  function settle(pending: Pending, answer: Settled['answer'] = { is: 'none' }) {
    clearTimeout(pending.timer)
    asks.splice(asks.indexOf(pending), 1)
    pending.viewer.peer.send({ answer, re: pending.id })
    pending.viewer.peer.close()
  }
  const settleAll = () => [...asks].forEach((pending) => settle(pending))

  function remember(send: string, reply: Promise<Sent>) {
    // Whoever asked has its own copy of a refusal. This one only waits for a repetition.
    reply.catch(() => {})
    sends.set(send, reply)
    if (sends.size > keptSends) sends.delete(sends.keys().next().value!)
  }
  function submit(send: string, text: string, done: (how: How) => void = () => {}) {
    const timer = setTimeout(() => sent(send, 'lost'), within(chatLimits.confirmMs))
    out = { send, timer, done }
    adapter!.peer.send({ chat: 'submit', send, text } satisfies ToAdapter)
  }
  // The agent would run a message that it queued itself right after a stop. So the message waits
  // here, and goes out only to an agent that is idle and has confirmed everything before.
  function flush() {
    const waiting = journal.waiting
    if (!waiting || waiting.send === handed || out || halted || status !== 'idle' || !adapter)
      return
    handed = waiting.send
    submit(waiting.send, waiting.text)
  }
  function sent(send: string, how: How) {
    if (!sends.has(send)) return
    const mine = out?.send === send ? out : undefined
    if (mine) {
      clearTimeout(mine.timer)
      out = undefined
    }
    const waits = journal.waiting?.send === send
    if (how === 'started') {
      if (waits) journal.waiting = undefined
      // Its turn has begun, whether or not the agent has said so yet.
      if (status === 'idle') status = 'working'
      halted = false
      remember(send, Promise.resolve({ state: 'started' }))
    } else if (how === 'halted') {
      halted = true
      if (waits) handed = undefined
    } else if (how === 'refused' && waits) journal.waiting = undefined
    mine?.done(how)
    flush()
    changed()
  }

  function hears(viewer: Viewer, { id: _id, ...message }: Message) {
    const parsed = fromAdapter.safeParse(message)
    const said = planned && status !== 'ended' && parsed.success ? parsed.data : undefined
    if (!said || (said.do !== 'chat.join' && viewer !== adapter)) {
      // Whoever keeps saying what does not fit is not the adapter of this terminal's agent.
      if (++viewer.strikes >= mostStrikes) viewer.peer.socket.destroy()
      throw new AccessFault('invalid')
    }
    viewer.strikes = 0
    if (said.do === 'chat.join') {
      if (viewer !== adapter) adapter?.peer.send({ chat: 'leave' } satisfies ToAdapter)
      adapter = viewer
      viewer.chat = 'adapter'
      why = undefined
      if (said.session !== session) {
        // Another conversation. Nothing that was meant for the one before reaches it.
        const unconfirmed = out?.send
        session = said.session
        journal = new Journal('ch-' + hex(random(8)))
        ;[status, turn, stopped, handed, halted] = ['idle', undefined, undefined, undefined, false]
        settleAll()
        if (unconfirmed) sent(unconfirmed, 'lost')
      }
    } else if (said.do === 'chat.entry') journal.upsert(said, Date.now())
    else if (said.do === 'chat.state') {
      // Whatever it asked has been answered where it runs.
      if (status === 'waiting' && said.status !== 'waiting') settleAll()
      status = said.status
      turn = status === 'idle' ? undefined : (said.turn ?? turn)
      if (said.turn !== undefined && said.turn !== stopped) stopped = undefined
      if (status !== 'idle') halted = false
      flush()
    } else if (said.do === 'chat.ended') {
      settleAll()
      const ordered = stopped !== undefined && (said.turn ?? stopped) === stopped
      if (ordered) stopped = undefined
      else if (said.how === 'aborted') halted = true
      if (said.text) journal.upsert({ kind: 'note', text: said.text }, Date.now())
    } else sent(said.send, said.how)
    changed()
    return {}
  }

  // From the hook that waits. It is answered once, now or when the request is settled.
  function wants(viewer: Viewer, { id, ...message }: Message) {
    const parsed = request.safeParse(message)
    // Without an adapter nobody here would learn that the computer has answered.
    if (!parsed.success || viewer.chat || !adapter || status === 'ended' || asks.length >= mostAsks)
      return void viewer.peer.send({ answer: { is: 'none' }, re: id } satisfies Settled & Message)
    viewer.chat = 'ask'
    const pending: Pending = {
      viewer,
      id,
      ask: asked('as-' + hex(random(8)), parsed.data, Date.now()),
      timer: setTimeout(() => {
        settle(pending)
        changed()
      }, within(chatLimits.askMs))
    }
    asks.push(pending)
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
        return { v: 1, ...journal.read(p), status, why, turn, halted: halted || undefined }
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
        if (!adapter || status === 'ended')
          throw new AccessFault('unavailable', 'Nothing follows this conversation now')
        if (halted) throw unsent('halted')
        let reply: Promise<Sent>
        if (status === 'idle' && !out && !journal.waiting) {
          const sending = Promise.withResolvers<Sent>()
          reply = sending.promise
          submit(p.send, p.text, (how) =>
            how === 'started' ? sending.resolve({ state: 'started' }) : sending.reject(unsent(how))
          )
        } else {
          if (journal.waiting) throw new AccessFault('limit', 'One message is waiting already')
          journal.waiting = { send: p.send, text: p.text, at: Date.now() }
          reply = Promise.resolve({ state: 'waiting' })
        }
        remember(p.send, reply)
        typed()
        changed()
        return reply.then((now) => ({ ...now, duplicate: false }))
      }
      case 'chat.unsend': {
        const p = current(params('chat.unsend', message))
        const waiting = journal.waiting
        if (waiting?.send !== p.send || out?.send === p.send)
          throw new AccessFault('not_found', 'This message has gone out')
        journal.waiting = undefined
        changed()
        return { text: waiting.text }
      }
      case 'chat.answer': {
        const p = current(params('chat.answer', message))
        const [open] = asks
        if (open?.ask.ask !== p.ask) throw new AccessFault('conflict', 'Already answered')
        if (!open.ask.answerable || !fits(open.ask, p.answer))
          throw new AccessFault('invalid', 'This cannot be answered from here')
        settle(open, p.answer)
        typed()
        changed()
        return {}
      }
      case 'chat.stop': {
        const p = current(params('chat.stop', message))
        if (!adapter) throw new AccessFault('unavailable', 'Nothing follows this conversation now')
        // A turn that is over needs no stopping, and no later one was meant.
        if (p.turn !== turn) return {}
        const waiting = journal.waiting
        // Whoever stops the agent does not mean to start it again.
        journal.waiting = undefined
        stopped = turn
        adapter.peer.send({ chat: 'abort', turn } satisfies ToAdapter)
        changed()
        return { text: waiting?.text }
      }
    }
    throw new AccessFault('invalid')
  }

  return {
    says(viewer: Viewer, message: Message) {
      if (message.do === 'chat.ask') return wants(viewer, message)
      return adapterSays.has(message.do) ? hears(viewer, message) : serves(viewer, message)
    },
    gone(viewer: Viewer) {
      readers.delete(viewer)
      const pending = asks.find((p) => p.viewer === viewer)
      if (pending) {
        clearTimeout(pending.timer)
        asks.splice(asks.indexOf(pending), 1)
      }
      if (viewer !== adapter) return pending && changed()
      adapter = undefined
      if (status === 'ended') return
      // What reported the agent is gone, so nothing more is known of it.
      status = 'idle'
      why = 'stopped'
      turn = undefined
      settleAll()
      if (out) sent(out.send, 'lost')
      changed()
    },
    end() {
      ;[status, why, turn, halted] = ['ended', undefined, undefined, false]
      journal.waiting = undefined
      settleAll()
      if (out) sent(out.send, 'lost')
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
  let exitCode: number | undefined
  let exited = false
  let writer: string | undefined
  let inputAt: number | undefined
  let workedAt: number | undefined
  let { cols, rows } = spec
  // A supervised task is busy until it exits. An agent says so itself, and until its first word nothing
  // is known about it. A shell is never assumed busy.
  let state: z.infer<typeof activity> = spec.kind === 'task' ? 'active' : 'unknown'
  const viewers = new Set<Viewer>()
  const writes = new Map<string, string[]>()
  const chat = chatOf(spec, typed)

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
    activity: exited ? 'idle' : state,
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
    setTimeout(finish, stopping ? 0 : keepExitedMs)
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
        if (!present(writer) || writer === viewer.name) {
          writer = viewer.name
          resize(size)
        }
        queueMicrotask(() => pump(viewer))
        queueMicrotask(announce)
        return { cursor, gap: wanted !== cursor, info: info() }
      }
      case 'ack':
        viewer.acked = Math.min(viewer.sent, Math.max(viewer.acked, Number(message.cursor)))
        pump(viewer)
        return
      case 'claim':
        writer = viewer.name
        queueMicrotask(announce)
        return { info: info() }
      case 'write': {
        if (exited) throw new AccessFault('stale_target', 'This program has ended')
        if (viewer.name === undefined || writer !== viewer.name) throw new AccessFault('not_writer')
        const seen = writes.get(viewer.name) ?? []
        const id = String(message.write)
        if (seen.includes(id)) return { duplicate: true }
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
        if (spec.kind === 'claude' && !exited) {
          state = activity.parse(message.state)
          if (state === 'active') workedAt = Date.now()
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
