import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { deliver, install } from '../../src/access/enroll'
import { LocalPeer } from '../../src/access/local/peer'
import { hex, random } from '../../src/access/protocol/bytes'
import type { ChatAnswer } from '../../src/access/protocol/chat'
import { AccessFault, type Member } from '../../src/access/protocol/schema'
import { verifySnapshot } from '../../src/access/protocol/snapshot'
import { startRelay } from '../../src/access/relay/server'
import type { ChatPlan, FromAdapter, Request, Settled } from '../../src/access/runtime/chat/seam'
import { bundle, daemonPid, eventually, localGuest, Phone, reached, scratch, sweep } from './guest'
import { actor, network, targetOf, type Actor } from './network'

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof AccessFault, String(error))
  assert.equal(error.code, expected, error.message)
  return true
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const id = () => hex(random(8))
type At = { terminal: string; life: string }
type Device = Actor & { scopes?: Member['scopes'] }

// The real runtime in a home of its own, and phones that reach it through a relay. A terminal is
// hosted as the workspace hosts one, around a program that only waits. What the agent in it would
// report is said by the test, over the terminal's own socket.
async function world(t: TestContext) {
  bundle()
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const net = await network([url])
  const home = scratch()
  t.after(() => sweep(home))
  const guest = localGuest(home)
  const target = targetOf(1)
  const { node, seal } = await install(guest, { network: net.id, owner: net.owner.me.key, target })
  const dir = join(home, '.nodia-runtime', target.workspace)
  const nodes = [{ me: { key: node }, seal, target }] as unknown as (Actor & {
    target: typeof target
  })[]
  const publish = async (revision: number, devices: Device[], revoked: string[] = []) =>
    deliver(guest, target, await net.snapshot(revision, { devices, revoked, nodes }))
  const phones: Phone[] = []
  t.after(() => phones.forEach((p) => p.close()))
  async function phone(who: Actor) {
    const p = new Phone(who)
    phones.push(p)
    const ticket = await net.ticket(who.me.key, 'device')
    return reached(() => p.connect({ url, ticket }, node))
  }
  // The full path of a terminal's socket is longer than the system allows. Its name never is.
  const beside = <T>(task: () => T) => {
    const here = process.cwd()
    process.chdir(join(dir, 't'))
    try {
      return task()
    } finally {
      process.chdir(here)
    }
  }
  const hosts = new Map<string, ChildProcess>()
  async function terminal(chat?: ChatPlan, env: Record<string, string> = {}): Promise<At> {
    const at = { terminal: 'tm-' + id(), life: 'lf-' + id() }
    const spec = { ...at, kind: 'claude', title: 'Claude', argv: ['/bin/cat'], cwd: home, chat }
    const host = spawn(process.execPath, [join(dir, 'runtime.cjs'), 'host', dir], {
      env: { ...guest.env, ...env },
      stdio: ['pipe', 'ignore', 'inherit']
    })
    host.stdin!.end(JSON.stringify({ ...spec, cols: 80, rows: 24 }))
    hosts.set(at.terminal, host)
    await eventually(() => existsSync(join(dir, 't', at.terminal.slice(3) + '.sock')))
    return at
  }
  // An adapter of the agent, or the hook of one request. Each is a connection of its own.
  function speaker(at: At) {
    const peer = new LocalPeer(beside(() => createConnection(at.terminal.slice(3) + '.sock')))
    t.after(() => peer.socket.destroy())
    const heard: Record<string, unknown>[] = []
    peer.onmessage = (message) => heard.push(message)
    return {
      peer,
      heard,
      // Answered by the host when it has taken the message, or refused it.
      says: (message: FromAdapter) => peer.ask<{ error?: string }>(message),
      asks: (wanted: Omit<Request, 'do'>) =>
        peer.ask<Settled>({ do: 'chat.ask', ...wanted } satisfies Request, 20_000),
      hears: (what: string) => eventually(() => heard.find((m) => m.chat === what)),
      all: (what: string) => heard.filter((m) => m.chat === what)
    }
  }
  const activity = async (): Promise<{ inputAt?: number }> =>
    JSON.parse(await guest.run(`node "${dir}/runtime.cjs" activity ${target.workspace}`))
  return { net, home, dir, target, publish, phone, terminal, speaker, beside, hosts, activity }
}

const read = (p: Phone, at: At, more: { chat?: string; after?: number; before?: number } = {}) =>
  p.channel.call('chat.read', { terminal: at.terminal, life: at.life, v: 1, ...more })
// Every hint that this phone is given, by the terminal it is about.
function hinted(p: Phone) {
  const hints: string[] = []
  p.channel.onevent = (event) => {
    if (event.event === 'chat.changed') hints.push(event.terminal)
  }
  return hints
}
// One phone, one terminal whose agent has just begun a conversation, and the adapter that says so.
async function talking(t: TestContext, env?: Record<string, string>) {
  const w = await world(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const at = await w.terminal({}, env)
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  const { chat } = await read(p, at)
  const send = (text: string, send = id()) =>
    p.channel.call('chat.send', { ...at, chat: chat!, send, text })
  return { w, who, p, at, agent, chat: chat!, send }
}

test('a message from a phone becomes a turn of the agent, and the phone reads all of it', async (t) => {
  const w = await world(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const at = await w.terminal({})
  const hints = hinted(p)
  const waiting = await read(p, at)
  assert.deepEqual(
    [waiting.status, waiting.chat, waiting.revision, waiting.entries],
    ['starting', undefined, 0, []]
  )
  assert.ok(waiting.leaseUntil > Date.now())
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  await eventually(() => hints.includes(at.terminal))
  const empty = await read(p, at)
  assert.deepEqual([empty.status, empty.revision, empty.entries], ['idle', 0, []])
  const chat = empty.chat!
  assert.match(chat, /^ch-[a-f0-9]{16}$/)

  const typedAt = Date.now()
  const message = { ...at, chat, send: id(), text: 'Why does the login fail?\nAfter an hour.' }
  const sending = p.channel.call('chat.send', message)
  assert.deepEqual(await agent.hears('submit'), {
    chat: 'submit',
    send: message.send,
    text: message.text
  })
  // Its reply was lost, as far as the phone knows, so it asks again. That starts nothing.
  const again = p.channel.call('chat.send', message)
  await agent.says({ do: 'chat.sent', send: message.send, how: 'started' })
  assert.deepEqual(await sending, { state: 'started', duplicate: false })
  assert.deepEqual(await again, { state: 'started', duplicate: true })
  assert.equal((await read(p, at)).status, 'working')

  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  await agent.says({ do: 'chat.entry', key: 'u1', kind: 'person', text: message.text })
  await agent.says({
    do: 'chat.entry',
    key: 'a1',
    kind: 'agent',
    text: 'I will \u001b[31mlook\u001b[0m at\u202e it.'
  })
  const call = { do: 'chat.entry', key: 'c1', kind: 'tool' } as const
  await agent.says({
    ...call,
    name: 'Bash',
    title: 'Run the\nsession tests',
    state: 'running',
    input: 'pnpm test'
  })
  const during = await read(p, at, { chat, after: 0 })
  assert.deepEqual([during.status, during.turn], ['working', 't1'])
  assert.deepEqual(
    during.entries.map((e) => [e.entry, e.kind, e.text]),
    [
      [1, 'person', message.text],
      [2, 'agent', 'I will look at⟨U+202E⟩ it.'],
      [3, 'tool', '']
    ]
  )
  const running = during.entries[2]
  assert.deepEqual(
    [running.name, running.title, running.state, running.detail],
    ['Bash', 'Run the session tests', 'running', true]
  )

  // The tool ends, with more to say than is kept of one, and some of it unreadable.
  await agent.says({ ...call, state: 'done', output: '\u0000'.repeat(4_001) })
  await agent.says({ do: 'chat.entry', key: 'a2', kind: 'agent', text: 'It is the cookie.' })
  await agent.says({ do: 'chat.ended', turn: 't1', how: 'done' })
  await agent.says({ do: 'chat.state', status: 'idle' })
  const after = await read(p, at, { chat, after: during.revision })
  assert.deepEqual([after.status, after.turn, after.more], ['idle', undefined, undefined])
  assert.deepEqual(
    after.entries.map((e) => [e.entry, e.kind, e.state, e.name]),
    [
      [3, 'tool', 'done', 'Bash'],
      [4, 'agent', undefined, undefined]
    ]
  )
  assert.ok(after.entries[0].revision > during.revision)
  const detail = await p.channel.call('chat.detail', { ...at, chat, entry: 3 })
  assert.deepEqual(
    [detail.input, detail.output?.length, detail.output?.slice(0, 8), detail.cut],
    ['pnpm test', 32_000, '⟨U+0000⟩', true]
  )

  // Asking once more, long after, still starts nothing.
  assert.deepEqual(await p.channel.call('chat.send', message), {
    state: 'started',
    duplicate: true
  })
  assert.equal(agent.all('submit').length, 1)
  // The message counts as somebody typing. The list of terminals says nothing of any of this.
  assert.ok((await w.activity()).inputAt! >= typedAt)
  const [listed] = await p.channel.call('terminal.list', {})
  assert.deepEqual([listed.terminal, listed.state], [at.terminal, 'running'])
})

test('the workspace process is killed in the middle, and the phone comes back for what it has not seen', async (t) => {
  const { w, who, p, at, agent, chat } = await talking(t)
  const say = (n: number, text = 'entry ' + n) =>
    agent.says({ do: 'chat.entry', key: 'k' + n, kind: 'agent', text })
  for (const n of [1, 2, 3]) await say(n)
  const first = await read(p, at)
  assert.deepEqual([first.entries.length, first.earlier, first.lost], [3, false, false])
  const pid = daemonPid(w.home, w.target)
  process.kill(pid, 'SIGKILL')
  await p.channel.closed
  // Sixty changes while nobody serves: fifty-nine entries more, and the first one once again.
  for (let n = 4; n <= 62; n++) await say(n)
  await say(1, 'entry 1, changed')
  const back = await w.phone(who)
  assert.notEqual(daemonPid(w.home, w.target), pid)

  const one = await read(back, at, { chat, after: first.revision })
  assert.deepEqual(
    [one.chat, one.entries.length, one.more, one.revision],
    [chat, 50, true, first.revision + 50]
  )
  const two = await read(back, at, { chat, after: one.revision })
  assert.deepEqual([two.entries.length, two.more, two.revision], [10, undefined, one.revision + 10])
  assert.deepEqual(two.entries[0], { ...first.entries[0], text: 'entry 1, changed', revision: 63 })
  const numbers = [...one.entries, ...two.entries].map((e) => e.entry)
  assert.deepEqual(numbers, [
    ...Array.from({ length: 50 }, (_, i) => i + 4),
    1,
    ...Array.from({ length: 9 }, (_, i) => i + 54)
  ])
  assert.deepEqual((await read(back, at, { chat, after: two.revision })).entries, [])

  // A first load is the newest page, and what is older is asked for by its number.
  const newest = await read(back, at)
  assert.deepEqual(
    [newest.entries.length, newest.entries[0].entry, newest.earlier, newest.revision],
    [50, 13, true, two.revision]
  )
  const older = await read(back, at, { chat, before: 13 })
  assert.deepEqual(
    [older.entries.length, older.entries.at(-1)!.entry, older.earlier],
    [12, 12, false]
  )

  // A page is also no larger than a phone should have to take at once.
  for (let n = 63; n <= 70; n++) await say(n, 'x'.repeat(16_000))
  const heavy = await read(back, at)
  assert.ok(heavy.entries.length < 8 && heavy.earlier)
  assert.ok(JSON.stringify(heavy.entries).length <= 96 * 1024)
})

test('a conversation is kept only as far as the workspace has room for it', async (t) => {
  const { p, at, agent, chat } = await talking(t)
  const say = (n: number, more: Partial<FromAdapter & { do: 'chat.entry' }>) =>
    agent.says({ do: 'chat.entry', key: 'k' + n, kind: 'tool', ...more })
  // What tools said goes first, oldest first. Their entries stay, with nothing more to open.
  for (let n = 1; n <= 40; n++) await say(n, { name: 'Read', output: 'x'.repeat(32_000) })
  const calls = await read(p, at)
  assert.deepEqual(
    [calls.entries.length, calls.entries[0].detail, calls.entries[39].detail, calls.lost],
    [40, undefined, true, false]
  )
  // A phone that has the entry already learns of it as of any other change.
  assert.ok(calls.entries[0].revision > 1)
  assert.deepEqual(await p.channel.call('chat.detail', { ...at, chat, entry: 1 }), {})
  const kept = calls.entries.filter((e) => e.detail).length
  assert.ok(kept >= 30 && kept * 32_000 <= 1024 * 1024, `${kept} outputs kept`)
  // Then whole entries: when their words are too many, and when they are.
  for (let n = 41; n <= 110; n++) void say(n, { kind: 'agent', text: 'x'.repeat(16_000) })
  await say(111, { kind: 'agent', text: 'The last of the long ones.' })
  const wordy = await read(p, at, { chat, before: 48 })
  assert.deepEqual(
    [wordy.lost, wordy.earlier, wordy.entries.map((e) => e.entry)],
    [true, false, [46, 47]]
  )
  for (let n = 112; n <= 700; n++) void say(n, { kind: 'agent', text: 'Short.' })
  await say(701, { kind: 'agent', text: 'The end.' })
  const many = await read(p, at, { chat, before: 310 })
  assert.deepEqual(
    [many.entries.map((e) => e.entry), many.earlier, many.lost],
    [[302, 303, 304, 305, 306, 307, 308, 309], false, true]
  )
  assert.equal((await read(p, at)).entries.at(-1)!.text, 'The end.')
})

test('a burst of changes reaches a phone as a few hints, and the last change is not lost', async (t) => {
  const { p, at, agent, chat } = await talking(t)
  // As the app does: every hint is followed by a read of what changed.
  const hints: number[] = []
  let known = 0
  p.channel.onevent = (event) => {
    if (event.event !== 'chat.changed') return
    hints.push(Date.now())
    void read(p, at, { chat, after: known }).then((page) => (known = page.revision))
  }
  const began = Date.now()
  for (let n = 1; n <= 40; n++) {
    await agent.says({ do: 'chat.entry', key: 'k', kind: 'agent', text: 'word '.repeat(n) })
    await pause(20)
  }
  await eventually(() => known === 40)
  const most = Math.ceil((Date.now() - began) / 250) + 1
  assert.ok(hints.length >= 2 && hints.length <= most, `${hints.length} hints, at most ${most}`)
  for (let i = 1; i < hints.length; i++)
    assert.ok(hints[i] - hints[i - 1] >= 150, `${hints[i] - hints[i - 1]} ms apart`)
  // A phone that has left the chat is told nothing more.
  await p.channel.call('chat.leave', at)
  const told = hints.length
  await agent.says({ do: 'chat.entry', key: 'k', kind: 'agent', text: 'more' })
  await pause(600)
  assert.equal(hints.length, told)
})

test('a request is answered once, by the first phone, and only when it is shown whole', async (t) => {
  const { w, who, p, at, agent, chat } = await talking(t)
  const other = await actor()
  await w.publish(2, [who, other])
  const second = await w.phone(other)
  const open = (phone = p) =>
    eventually(async () => {
      const page = await read(phone, at)
      return page.ask && { ...page, ask: page.ask }
    })
  const answer = (phone: Phone, ask: string, answer: ChatAnswer) =>
    phone.channel.call('chat.answer', { ...at, chat, ask, answer })
  const bash = { kind: 'permission', tool: 'Bash' } as const

  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  const typedAt = Date.now()
  const removing = w.speaker(at).asks({ ...bash, title: 'Remove dist', body: 'rm -rf dist\u202e' })
  await agent.says({ do: 'chat.state', status: 'waiting' })
  const shown = await open()
  assert.deepEqual(
    [shown.status, shown.ask.kind, shown.ask.body, shown.ask.answerable],
    ['waiting', 'permission', 'rm -rf dist⟨U+202E⟩', true]
  )
  assert.equal((await open(second)).ask.ask, shown.ask.ask)
  // Options can only be chosen where a question offers them.
  await assert.rejects(answer(p, shown.ask.ask, { is: 'choose', choices: [[0]] }), code('invalid'))
  assert.deepEqual(await answer(p, shown.ask.ask, { is: 'deny', note: 'Not now' }), {})
  assert.deepEqual((await removing).answer, { is: 'deny', note: 'Not now' })
  await assert.rejects(answer(second, shown.ask.ask, { is: 'allow' }), code('conflict'))
  assert.ok((await w.activity()).inputAt! >= typedAt)
  // The agent still waits, for something that was not brought here: a helper's request, for one.
  const left = await read(second, at)
  assert.deepEqual([left.status, left.ask], ['waiting', undefined])

  // The end of this command is missing, so nobody could know what they allow.
  const long = w
    .speaker(at)
    .asks({ ...bash, title: 'echo', body: 'echo '.repeat(3_000), cut: true })
  const cut = await open()
  assert.deepEqual([cut.ask.answerable, cut.ask.reason, cut.ask.cut], [false, 'too_long', true])
  for (const is of ['allow', 'deny'] as const)
    await assert.rejects(answer(p, cut.ask.ask, { is }), code('invalid'))
  // It is answered at the computer. The agent goes on, and the hook is let go without an opinion.
  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  assert.deepEqual((await long).answer, { is: 'none' })

  // A question, and behind it a plan that waits its turn.
  const choosing = w.speaker(at).asks({
    kind: 'question',
    tool: 'AskUserQuestion',
    title: 'Which database?',
    body: '',
    questions: [
      {
        text: 'Which database?',
        multi: false,
        options: [{ label: 'SQLite' }, { label: 'Postgres' }]
      },
      {
        text: 'Which checks?',
        multi: true,
        options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }]
      }
    ]
  })
  const question = await open()
  const planning = w
    .speaker(at)
    .asks({ kind: 'plan', tool: 'ExitPlanMode', title: 'Plan', body: '1.' })
  await agent.says({ do: 'chat.state', status: 'waiting' })
  assert.deepEqual([question.ask.kind, question.ask.questions?.length], ['question', 2])
  for (const choices of [[[0]], [[0, 1], [0]], [[2], [0]], [[0], [1, 1]], [[0], [3]]])
    await assert.rejects(
      answer(second, question.ask.ask, { is: 'choose', choices }),
      code('invalid')
    )
  await assert.rejects(answer(second, question.ask.ask, { is: 'allow' }), code('invalid'))
  await answer(second, question.ask.ask, { is: 'choose', choices: [[1], [0, 2]] })
  assert.deepEqual((await choosing).answer, { is: 'choose', choices: [[1], [0, 2]] })
  const plan = await eventually(async () => {
    const { ask } = await read(p, at)
    return ask?.kind === 'plan' && ask
  })
  assert.notEqual(plan.ask, question.ask.ask)
  // The turn ends before anybody has decided. Nothing is left to decide.
  await agent.says({ do: 'chat.ended', turn: 't1', how: 'aborted' })
  assert.deepEqual((await planning).answer, { is: 'none' })
  await assert.rejects(answer(p, plan.ask, { is: 'allow' }), code('conflict'))

  // A hook that gives up takes its request with it.
  const gone = w.speaker(at)
  void gone.asks({ ...bash, title: 'ls', body: 'ls' }).catch(() => {})
  await open()
  gone.peer.socket.destroy()
  await eventually(async () => !(await read(p, at)).ask)
  // One request is open and eight wait behind it. One more is left to the computer at once.
  const waits = (n: number) => w.speaker(at).asks({ ...bash, title: 'ls', body: 'ls ' + n })
  for (let n = 0; n < 9; n++) void waits(n).catch(() => {})
  await eventually(async () => (await read(p, at)).ask)
  await pause(200)
  assert.deepEqual(await Promise.race([waits(9), pause(3_000)]), { answer: { is: 'none' }, re: 1 })
})

test('a message that waits goes out when the agent is idle, and not at all after a stop', async (t) => {
  const { p, at, agent, chat, send } = await talking(t)
  const working = (turn: string) => agent.says({ do: 'chat.state', status: 'working', turn })
  const idle = () => agent.says({ do: 'chat.state', status: 'idle' })
  const stop = (turn: string) => p.channel.call('chat.stop', { ...at, chat, turn })
  const unsend = (send: string) => p.channel.call('chat.unsend', { ...at, chat, send })

  await working('t1')
  const [first, second, third] = [id(), id(), id()]
  assert.deepEqual(await send('And add a test.', first), { state: 'waiting', duplicate: false })
  assert.deepEqual(await send('And add a test.', first), { state: 'waiting', duplicate: true })
  const queued = await read(p, at)
  assert.deepEqual([queued.waiting?.send, queued.waiting?.text], [first, 'And add a test.'])
  await assert.rejects(send('One more.'), code('limit'))
  // A turn that is not the one that runs is not stopped.
  assert.deepEqual(await stop('t0'), {})
  assert.equal((await read(p, at)).waiting?.send, first)
  // Whoever stops the agent gets the waiting message back, and it never goes out.
  assert.deepEqual(await stop('t1'), { text: 'And add a test.' })
  assert.deepEqual(await agent.hears('abort'), { chat: 'abort', turn: 't1' })
  await agent.says({ do: 'chat.ended', turn: 't1', how: 'aborted' })
  await idle()
  const stopped = await read(p, at)
  assert.deepEqual(
    [stopped.status, stopped.waiting, stopped.halted],
    ['idle', undefined, undefined]
  )

  await working('t2')
  await send('Then run them.', second)
  assert.deepEqual(await unsend(second), { text: 'Then run them.' })
  await assert.rejects(unsend(second), code('not_found'))
  assert.deepEqual(await send('Then run it.', third), { state: 'waiting', duplicate: false })
  assert.deepEqual(agent.all('submit'), [])
  // The turn fails. That is said in the conversation, and the message goes out all the same.
  await agent.says({
    do: 'chat.ended',
    turn: 't2',
    how: 'failed',
    text: 'The model gave no answer.'
  })
  await idle()
  assert.deepEqual(agent.all('submit'), [{ chat: 'submit', send: third, text: 'Then run it.' }])
  assert.deepEqual(
    (await read(p, at)).entries.map((e) => [e.kind, e.text]),
    [['note', 'The model gave no answer.']]
  )
  await agent.says({ do: 'chat.sent', send: third, how: 'started' })
  const sent = await read(p, at)
  assert.deepEqual([sent.status, sent.waiting], ['working', undefined])

  // Somebody stops it at the computer. It takes nothing from a phone until it works again.
  await working('t3')
  await agent.says({ do: 'chat.ended', turn: 't3', how: 'aborted' })
  await idle()
  assert.equal((await read(p, at)).halted, true)
  await assert.rejects(send('Hello?'), code('conflict'))
  await working('t4')
  assert.equal((await read(p, at)).halted, undefined)
  // Or the agent says so itself, about a message that it was given.
  await idle()
  const refused = send('And now?')
  const given = await eventually(() => agent.all('submit')[1])
  await agent.says({ do: 'chat.sent', send: given.send as string, how: 'halted' })
  await assert.rejects(refused, code('conflict'))
  assert.equal((await read(p, at)).halted, true)
  // Or it will not have the message at all.
  await working('t5')
  await idle()
  const unwanted = send('And this?')
  const offered = await eventually(() => agent.all('submit')[2])
  await agent.says({ do: 'chat.sent', send: offered.send as string, how: 'refused' })
  await assert.rejects(unwanted, code('invalid'))
  assert.deepEqual([(await read(p, at)).halted, agent.all('submit').length], [undefined, 3])
})

test('after the conversation is cleared the one before is refused, and an adapter that was replaced is not heard', async (t) => {
  const { w, p, at, agent, chat, send } = await talking(t)
  await agent.says({ do: 'chat.entry', key: 'k1', kind: 'person', text: 'Before.' })
  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  await send('For the old one.')
  const before = await read(p, at)
  assert.deepEqual([before.entries.length, before.waiting?.text], [1, 'For the old one.'])

  // `/clear`: the same adapter, on the same connection, names another conversation.
  await agent.says({ do: 'chat.join', session: 's1.2' })
  const cleared = await read(p, at, { chat, after: before.revision })
  assert.notEqual(cleared.chat, chat)
  assert.deepEqual(
    [cleared.status, cleared.revision, cleared.entries, cleared.waiting, cleared.turn],
    ['idle', 0, [], undefined, undefined]
  )
  const old = { ...at, chat }
  for (const attempt of [
    () => send('Are you there?'),
    () => p.channel.call('chat.unsend', { ...old, send: id() }),
    () => p.channel.call('chat.stop', { ...old, turn: 't1' }),
    () => p.channel.call('chat.detail', { ...old, entry: 1 }),
    () => p.channel.call('chat.answer', { ...old, ask: 'as-' + id(), answer: { is: 'allow' } })
  ])
    await assert.rejects(attempt(), code('stale_target'))
  assert.deepEqual(agent.all('submit'), [])

  // Another adapter comes for the same conversation. It goes on, and the one before is told to leave.
  const newer = w.speaker(at)
  await newer.says({ do: 'chat.join', session: 's1.2' })
  await agent.hears('leave')
  assert.equal(
    (await agent.says({ do: 'chat.entry', key: 'k2', kind: 'agent', text: 'Late.' })).error,
    'invalid'
  )
  await newer.says({ do: 'chat.entry', key: 'k3', kind: 'agent', text: 'After.' })
  const after = await read(p, at)
  assert.equal(after.chat, cleared.chat)
  assert.deepEqual(
    after.entries.map((e) => [e.entry, e.text]),
    [[1, 'After.']]
  )
  // Whoever keeps talking out of turn is hung up on.
  for (let i = 0; i < 4; i++) void agent.says({ do: 'chat.state', status: 'idle' }).catch(() => {})
  await eventually(() => agent.peer.socket.destroyed)
  assert.equal((await read(p, at)).why, undefined)
})

test('where there is no chat the reply says why, and the terminals are as they were', async (t) => {
  const w = await world(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const hints = hinted(p)
  const reason = async (at: At) => {
    const page = await read(p, at)
    return [page.status, page.why, page.chat, page.entries.length]
  }
  // A shell is no agent that has one.
  const shell = await p.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
  assert.deepEqual(await reason(shell), ['none', 'agent', undefined, 0])
  // What was found before the agent was started is said at once, whoever claims to speak for it.
  const old = await w.terminal({ why: 'old' })
  assert.deepEqual(await reason(old), ['none', 'old', undefined, 0])
  assert.equal((await w.speaker(old).says({ do: 'chat.join', session: 's1' })).error, 'invalid')
  assert.deepEqual(await reason(old), ['none', 'old', undefined, 0])
  // An agent that says nothing for too long may be asking whether to trust its folder. When that is
  // answered, the chat is there.
  const quiet = await w.terminal({}, { NODIA_TEST_CHAT_MS: '300' })
  assert.deepEqual(await reason(quiet), ['starting', undefined, undefined, 0])
  await eventually(() => hints.includes(quiet.terminal))
  assert.deepEqual(await reason(quiet), ['none', 'trust', undefined, 0])
  await w.speaker(quiet).says({ do: 'chat.join', session: 's1' })
  assert.deepEqual((await reason(quiet)).slice(0, 2), ['idle', undefined])

  // The host of a terminal from before the chat: it knows its terminal and refuses the rest.
  const before = { terminal: 'tm-' + id(), life: 'lf-' + id() }
  const lasting = { ...before, kind: 'claude', title: 'Claude', cols: 80, rows: 24, createdAt: 1 }
  writeFileSync(
    join(w.dir, 't', before.terminal.slice(3) + '.json'),
    JSON.stringify({ version: 1, ...lasting, exited: false })
  )
  const sockets = new Set<Socket>()
  const older = createServer((socket) => {
    sockets.add(socket)
    const peer = new LocalPeer(socket)
    peer.onmessage = ({ do: what, id }) =>
      peer.send(
        what === 'info'
          ? { info: { ...lasting, state: 'running', activity: 'unknown' }, re: id }
          : { error: 'invalid', reason: 'invalid', re: id }
      )
  })
  w.beside(() => older.listen(before.terminal.slice(3) + '.sock'))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    older.close()
  })
  assert.deepEqual(await reason(before), ['none', 'before_update', undefined, 0])
  const listed = await p.channel.call('terminal.list', {})
  assert.deepEqual(
    listed.map((info) => info.terminal).sort(),
    [shell, old, quiet, before].map((at) => at.terminal).sort()
  )

  // A terminal whose host is gone is answered for from what was written down about it.
  w.hosts.get(old.terminal)!.kill('SIGKILL')
  await eventually(async () => (await reason(old))[0] === 'ended')
  assert.deepEqual(await reason(old), ['ended', undefined, undefined, 0])
  await assert.rejects(read(p, { ...old, life: 'lf-' + id() }), code('not_found'))
})

test('what is not confirmed in time is not waited for, and an agent that no longer reports is said to have stopped', async (t) => {
  const { w, p, at, agent, chat, send } = await talking(t, { NODIA_TEST_CHAT_MS: '400' })
  const hints = hinted(p)
  // Reads only when the phone was given a hint, until the page is as it should become.
  const told = (is: (page: Awaited<ReturnType<typeof read>>) => boolean) =>
    eventually(async () => {
      if (!hints.splice(0).length) return
      const page = await read(p, at)
      return is(page) && page
    })
  // A request that nobody answers from a phone is left to the computer.
  const began = Date.now()
  const asking = w.speaker(at).asks({ kind: 'permission', tool: 'Bash', title: 'ls', body: 'ls' })
  assert.deepEqual((await asking).answer, { is: 'none' })
  assert.ok(Date.now() - began >= 350, `${Date.now() - began} ms`)
  assert.equal((await read(p, at)).ask, undefined)

  // The agent never says what became of a message. It may have arrived, and is not sent again.
  const lost = id()
  await assert.rejects(send('Are you there?', lost), code('unavailable'))
  await assert.rejects(send('Are you there?', lost), code('unavailable'))
  assert.equal(agent.all('submit').length, 1)
  // It had arrived, and the agent says so late.
  await agent.says({ do: 'chat.sent', send: lost, how: 'started' })
  assert.deepEqual(await send('Are you there?', lost), { state: 'started', duplicate: true })
  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  await agent.says({ do: 'chat.entry', key: 'k1', kind: 'agent', text: 'Here.' })
  // The same for a message that waited: it goes out once, and can be taken back afterwards.
  const waited = id()
  await send('And then?', waited)
  await agent.says({ do: 'chat.state', status: 'idle' })
  await pause(800)
  await agent.says({ do: 'chat.state', status: 'working', turn: 't2' })
  await agent.says({ do: 'chat.state', status: 'idle' })
  assert.deepEqual(
    agent.all('submit').map((m) => m.send),
    [lost, waited]
  )
  assert.deepEqual(await p.channel.call('chat.unsend', { ...at, chat, send: waited }), {
    text: 'And then?'
  })

  // The adapter goes away while the program runs. What was said stays, and nothing can be sent.
  agent.peer.socket.destroy()
  const stopped = await told((page) => page.why === 'stopped')
  assert.deepEqual(
    [stopped.status, stopped.why, stopped.chat, stopped.entries.map((e) => e.text)],
    ['idle', 'stopped', chat, ['Here.']]
  )
  await assert.rejects(send('Hello?'), code('unavailable'))
  await assert.rejects(
    p.channel.call('chat.stop', { ...at, chat, turn: 't2' }),
    code('unavailable')
  )
  // It comes back for the same conversation, which goes on.
  await w.speaker(at).says({ do: 'chat.join', session: 's1' })
  const again = await read(p, at)
  assert.deepEqual([again.why, again.chat, again.entries.length], [undefined, chat, 1])

  // The program ends. The conversation can still be read, and that is all.
  w.speaker(at).peer.send({ do: 'stop' })
  const ended = await told((page) => page.status === 'ended')
  assert.deepEqual(
    [ended.status, ended.why, ended.chat, ended.entries.length],
    ['ended', undefined, chat, 1]
  )
  await assert.rejects(send('Hello?'), code('unavailable'))
  assert.equal((await p.channel.call('chat.detail', { ...at, chat, entry: 1 })).input, undefined)
})

test('a phone that may only list sees nothing of a chat, and one that loses its access is told nothing more', async (t) => {
  const w = await world(t)
  const [steady, demoted, revoked, lister] = await Promise.all([actor(), actor(), actor(), actor()])
  const listing = { ...lister, scopes: ['inventory' as const] }
  await w.publish(1, [steady, demoted, revoked, listing])
  const at = await w.terminal({})
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  let said = 0
  const change = () =>
    agent.says({ do: 'chat.entry', key: 'k' + ++said, kind: 'agent', text: 'A secret.' })
  await change()
  const [a, b, c, l] = await Promise.all([steady, demoted, revoked, lister].map(w.phone))
  const hints = [a, b, c, l].map(hinted)
  const { chat } = await read(a, at)
  const about = { ...at, chat: chat! }
  for (const attempt of [
    () => read(l, at),
    () => l.channel.call('chat.detail', { ...about, entry: 1 }),
    () => l.channel.call('chat.send', { ...about, send: id(), text: 'Hello' }),
    () => l.channel.call('chat.unsend', { ...about, send: id() }),
    () => l.channel.call('chat.answer', { ...about, ask: 'as-' + id(), answer: { is: 'allow' } }),
    () => l.channel.call('chat.stop', { ...about, turn: 't1' }),
    () => l.channel.call('chat.leave', at),
    // Refused before anything of a request is looked at, so not even nonsense is told apart.
    () => l.channel.call('chat.read', { ...at, v: 2 } as never),
    () => l.channel.call('chat.answer', about as never)
  ])
    await assert.rejects(attempt(), code('unauthorized'))

  // Three phones follow the chat, and each has read all there is when its access changes.
  const follow = () => Promise.all([a, b, c].map((phone) => read(phone, at)))
  await follow()
  await change()
  await eventually(() => hints.slice(0, 3).every((given) => given.length === 1))
  await follow()
  // One is demoted, one is revoked, and the time of one more runs out a moment later.
  const brief = await actor()
  const until = Date.now() + 3_000
  const rest = [steady, listing, { ...brief, until }]
  await w.publish(2, [...rest, { ...demoted, scopes: ['inventory' as const] }], [revoked.me.key])
  await c.channel.closed
  await assert.rejects(read(b, at), code('unauthorized'))
  const e = await w.phone(brief)
  hints.push(hinted(e))
  await read(e, at)
  // Access that comes back does not bring the chat back: to follow it again is to read it again.
  await w.publish(3, [...rest, demoted], [revoked.me.key])
  await pause(until - Date.now())
  await change()
  await eventually(() => hints[0].length === 2)
  await pause(600)
  assert.deepEqual(
    hints.map((given) => given.length),
    [2, 1, 1, 0, 0]
  )
  assert.equal((await read(b, at)).entries.length, 3)
})

test('a phone that loses its access while a terminal is asked about its chat learns nothing', async () => {
  const { Session } = await import('../../src/access/runtime/session')
  const [owner, phone] = [await actor(), await actor()]
  const net = await network([])
  const saved = { owner: owner.me.key, network: net.id, target: targetOf(1) }
  const verified = async (scopes: Member['scopes']) =>
    verifySnapshot(
      await net.snapshot(1, { devices: [{ ...phone, scopes }] }),
      net.owner.me.key,
      phone.me.key
    )
  const about = {
    terminal: 'tm-0123456789abcdef',
    life: 'lf-0123456789abcdef',
    chat: 'ch-0123456789abcdef'
  }
  type Handlers = ReturnType<InstanceType<typeof Session>['accept']>['handlers']
  const asks: ((handlers: Handlers) => unknown)[] = [
    (h) => h['chat.read']!({ terminal: about.terminal, life: about.life, v: 1 }),
    (h) => h['chat.send']!({ ...about, send: '0123456789abcdef', text: 'Hello' }),
    (h) => h['chat.answer']!({ ...about, ask: 'as-0123456789abcdef', answer: { is: 'allow' } })
  ]
  // The access goes while the host is being reached, or while it answers. Its answer is a secret.
  for (const during of ['reaching', 'answering'] as const)
    for (const ask of asks) {
      const replica = {
        saved,
        current: await verified(['inventory', 'attach']),
        clock: { now: () => Date.now() },
        retired: false
      }
      const [opening, answering] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      const asked: unknown[] = []
      const host = {
        close: () => {},
        ask: async (message: unknown) => {
          asked.push(message)
          await answering.promise
          return { secret: 'A secret.' }
        }
      }
      const terminals = { open: () => opening.promise.then(() => host) }
      const session = new Session(
        replica as never,
        terminals as never,
        phone.me.key,
        () => {},
        () => {}
      )
      session.channel = { open: true } as never
      const { handlers } = session.accept({
        protocol: 1,
        surface: 'runtime',
        audience: owner.me.key
      })
      const reply = Promise.resolve(ask(handlers))
      reply.catch(() => {})
      if (during === 'answering') {
        opening.resolve()
        await eventually(() => asked.length === 1)
      }
      // It may only see the list from now on.
      replica.current = await verified(['inventory'])
      session.recheck()
      opening.resolve()
      answering.resolve()
      await assert.rejects(reply, code('unauthorized'))
      assert.equal(asked.length, during === 'reaching' ? 0 : 1)
    }
})
