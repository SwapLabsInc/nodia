import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { deliver } from '../../src/access/enroll'
import { LocalPeer } from '../../src/access/local/peer'
import { hex, random } from '../../src/access/protocol/bytes'
import { chatLimits, type ChatAnswer } from '../../src/access/protocol/chat'
import { AccessFault, type Member } from '../../src/access/protocol/schema'
import { Journal } from '../../src/access/runtime/chat/journal'
import type { ChatPlan, FromAdapter, Request, Settled } from '../../src/access/runtime/chat/seam'
import { daemonPid, eventually, world, type Phone } from './guest'
import { actor, type Actor } from './network'

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof AccessFault, String(error))
  assert.equal(error.code, expected, error.message)
  return true
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const id = () => hex(random(8))
const none = { answer: { is: 'none' }, re: 1 }
const calm = 350
type At = { terminal: string; life: string }
type Device = Actor & { scopes?: Member['scopes']; until?: number }

// One workspace with the real runtime. A terminal is hosted as the workspace hosts one, around a
// program that only waits to be told to end. What the agent in it would report is said by the
// test, over the terminal's own socket.
async function workspace(t: TestContext) {
  const w = await world(t)
  const [{ guest, home, target }] = w.nodes
  const dir = join(home, '.nodia-runtime', target.workspace)
  const publish = async (revision: number, devices: Device[], revoked: string[] = []) =>
    deliver(guest, target, await w.snapshot(revision, { devices, revoked }))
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
  const over = (at: At) => join(home, at.terminal + '.over')
  async function terminal(chat?: ChatPlan, env: Record<string, string> = {}): Promise<At> {
    const at = { terminal: 'tm-' + id(), life: 'lf-' + id() }
    const argv = ['/bin/sh', '-c', 'until [ -e "$0" ]; do sleep 0.2; done', over(at)]
    const spec = { ...at, kind: 'claude', title: 'Claude', argv, cwd: home, chat }
    const host = spawn(process.execPath, [join(dir, 'runtime.cjs'), 'host', dir], {
      env: { PATH: process.env.PATH, HOME: home, SHELL: '/bin/sh', ...env },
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
    const all = (what: string) => heard.filter((m) => m.chat === what)
    return {
      peer,
      all,
      // Answered by the host when it has taken the message, or refused it.
      says: (message: FromAdapter) => peer.ask<{ error?: string }>(message),
      asks: (wanted: Omit<Request, 'do'>) =>
        peer.ask<Settled>({ do: 'chat.ask', ...wanted } satisfies Request, 20_000),
      hears: (what: string, nth = 0) => eventually(() => all(what)[nth])
    }
  }
  const stop = (at: At, signal: 'SIGSTOP' | 'SIGCONT' | 'SIGKILL') =>
    hosts.get(at.terminal)!.kill(signal)
  const activity = async (): Promise<{ active: boolean; inputAt?: number }> =>
    JSON.parse(await guest.run(`node "${dir}/runtime.cjs" activity ${target.workspace}`))
  const end = (at: At) => writeFileSync(over(at), '')
  return { ...w, home, target, dir, publish, terminal, speaker, beside, stop, end, activity }
}

const read = (p: Phone, at: At, more: { chat?: string; after?: number; before?: number } = {}) =>
  p.channel.call('chat.read', { terminal: at.terminal, life: at.life, v: 1, ...more })
// What this phone is told without asking: that a chat changed, or that a terminal was taken from it.
function told(p: Phone) {
  const events: string[] = []
  p.channel.onevent = (event) => {
    if (event.event === 'chat.changed') events.push('changed')
    if (event.event === 'terminal.detached') events.push('detached, ' + event.reason)
  }
  return events
}
// One phone, one terminal whose agent has just begun a conversation, and the adapter that says so.
async function talking(t: TestContext, env?: Record<string, string>) {
  const w = await workspace(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const at = await w.terminal({}, env)
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  // An agent is given a message only when it has been idle for a moment.
  await pause(calm)
  const chat = (await read(p, at)).chat!
  const about = { ...at, chat }
  const state = (status: 'idle' | 'working' | 'waiting', turn?: string) =>
    agent.says({ do: 'chat.state', status, turn })
  const ended = (turn: string, how: 'done' | 'aborted' | 'failed' = 'done', text?: string) =>
    agent.says({ do: 'chat.ended', turn, how, text })
  const send = (text: string, send = id(), from = p) =>
    from.channel.call('chat.send', { ...about, send, text })
  const answer = (ask: string, answer: ChatAnswer, from = p) =>
    from.channel.call('chat.answer', { ...about, ask, answer })
  const asks = (body: string, more: Partial<Request> = {}) =>
    w.speaker(at).asks({ kind: 'permission', tool: 'Bash', title: 'A command', body, ...more })
  // The request that is open, once it is the one with that body.
  const open = (body: string, from = p) =>
    eventually(async () => {
      const { ask } = await read(from, at)
      return ask?.body === body && ask
    })
  return { w, who, p, at, agent, chat, about, state, ended, send, answer, asks, open }
}

test('a workspace is at work as long as any session of its agent is', async (t) => {
  const w = await workspace(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const at = await w.terminal({}, { NODIA_TEST_BEHIND_MS: '1500' })
  const { peer } = w.speaker(at)
  const hook = (state: 'active' | 'idle', session?: string, more = {}) =>
    peer.ask({ do: 'activity', state, session, ...more })
  const behind = { behind: true }
  const active = async () => (await w.activity()).active
  await hook('active', 'front')
  // One that finishes in the background says nothing about the one on the screen, nor the other way.
  await hook('active', 'fork', behind)
  await hook('idle', 'fork', behind)
  assert.equal(await active(), true)
  await hook('active', 'fork', behind)
  await hook('idle', 'front')
  assert.equal(await active(), true)
  await hook('idle', 'fork', behind)
  assert.equal(await active(), false)
  // The one on the screen was moved to the background in the middle of its work, and is done there.
  await hook('active', 'front')
  await hook('active', 'moved', { ...behind, from: 'front' })
  await hook('idle', 'moved', { ...behind, from: 'front' })
  assert.equal(await active(), false)
  // Somebody types into the first one again.
  await hook('active', 'front')
  await hook('idle', 'moved', { ...behind, from: 'front' })
  assert.equal(await active(), true)
  await hook('idle', 'front')
  // One that was ended from outside never says that it is done.
  await hook('active', 'killed', behind)
  assert.equal(await active(), true)
  await eventually(async () => !(await active()))
  // A hook from before sessions were told apart. And a turn that somebody stops: no hook says so.
  await hook('active')
  assert.equal(await active(), true)
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 'front' })
  await hook('active', 'front')
  await agent.says({ do: 'chat.state', status: 'working', turn: 'u1' })
  await agent.says({ do: 'chat.ended', how: 'aborted', turn: 'u1' })
  assert.equal(await active(), true)
  await agent.says({ do: 'chat.state', status: 'idle' })
  assert.equal(await active(), false)
  // The program on the screen ends, and a session in the background works on.
  await hook('active', 'fork', behind)
  w.end(at)
  await eventually(async () => (await p.channel.call('terminal.list', {}))[0].state === 'exited')
  await hook('active', 'fork', behind)
  assert.equal(await active(), true)
  await hook('idle', 'fork', behind)
  await hook('active', 'front')
  assert.equal(await active(), false)
})

test('a message from a phone becomes a turn of the agent, and the phone reads all of it', async (t) => {
  const w = await workspace(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const at = await w.terminal({})
  const events = told(p)
  const before = await read(p, at)
  assert.deepEqual([before.status, before.chat, before.entries], ['starting', undefined, []])
  assert.ok(before.leaseUntil > Date.now())
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  await eventually(() => events.includes('changed'))
  const empty = await read(p, at)
  assert.deepEqual([empty.status, empty.revision, empty.entries], ['idle', 0, []])
  const chat = empty.chat!
  await pause(calm)

  const typedAt = Date.now()
  const message = { ...at, chat, send: id(), text: 'Why does the login fail?\nAfter an hour.' }
  const sending = p.channel.call('chat.send', message)
  const { send, text } = message
  assert.deepEqual(await agent.hears('submit'), { chat: 'submit', send, text })
  // Its reply was lost, as far as the phone knows, so it asks again. That starts nothing.
  const again = p.channel.call('chat.send', message)
  await agent.says({ do: 'chat.sent', send, how: 'started' })
  assert.deepEqual(
    [await sending, await again].map((r) => r.duplicate),
    [false, true]
  )
  assert.deepEqual([(await sending).state, (await read(p, at)).status], ['started', 'working'])

  await agent.says({ do: 'chat.state', status: 'working', turn: 't1' })
  await agent.says({ do: 'chat.entry', key: 'u1', kind: 'person', text })
  const coloured = 'I will \u001b[31mlook\u001b[0m at\u202e it.'
  await agent.says({ do: 'chat.entry', key: 'a1', kind: 'agent', text: coloured })
  const call = { do: 'chat.entry', key: 'c1', kind: 'tool', name: 'Bash' } as const
  // What was run is shown with nothing left out: a shell reads on where a terminal sees an order.
  const input = 'true \u001b[8m; pnpm test'
  await agent.says({ ...call, title: 'Run the\ntests', state: 'running', input })
  const during = await read(p, at, { chat, after: 0 })
  assert.deepEqual([during.status, during.turn], ['working', 't1'])
  assert.deepEqual(
    during.entries.map((e) => [e.entry, e.kind, e.text, e.title, e.state, e.detail]),
    [
      [1, 'person', text, undefined, undefined, undefined],
      [2, 'agent', 'I will look at⟨U+202E⟩ it.', undefined, undefined, undefined],
      [3, 'tool', '', 'Run the tests', 'running', true]
    ]
  )

  // The tool ends, with more to say than is kept of one, and some of it unreadable.
  const output = '\u001b[32mok\u001b[0m' + '\u0000'.repeat(4_001)
  await agent.says({ ...call, state: 'done', output })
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
    [detail.input, detail.output?.length, detail.output?.slice(0, 10), detail.cut],
    ['true ⟨U+001B⟩[8m; pnpm test', 32_000, 'ok⟨U+0000⟩', true]
  )

  // An agent that confirms a message only when its turn is over does not look busy ever after.
  await pause(calm)
  const quick = p.channel.call('chat.send', { ...message, send: id(), text: 'Thanks.' })
  const given = await agent.hears('submit', 1)
  await agent.says({ do: 'chat.state', status: 'working', turn: 't2' })
  await agent.says({ do: 'chat.ended', turn: 't2', how: 'done' })
  await agent.says({ do: 'chat.state', status: 'idle' })
  await agent.says({ do: 'chat.sent', send: given.send as string, how: 'started' })
  assert.deepEqual(await quick, { state: 'started', duplicate: false })
  assert.deepEqual([(await read(p, at)).status, agent.all('submit').length], ['idle', 2])
  // The messages count as somebody typing. The list of terminals says nothing of any of this.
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
})

test('a conversation is read a page at a time, and kept only as far as there is room for it', () => {
  const chat = 'ch-0123456789abcdef'
  const numbers = (page: { entries: { entry: number }[] }) => page.entries.map((e) => e.entry)
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i)
  const journal = new Journal(chat)
  const say = (n: number, text = 'entry ' + n) =>
    journal.upsert({ key: 'k' + n, kind: 'agent', text }, n)
  for (let n = 1; n <= 62; n++) say(n)
  // A first load is the newest page, and what is older is asked for by its number.
  const newest = journal.read({})
  assert.deepEqual([numbers(newest), newest.earlier, newest.revision], [range(13, 62), true, 62])
  const older = journal.read({ chat, before: 13 })
  assert.deepEqual([numbers(older), older.earlier, older.lost], [range(1, 12), false, false])
  // What changed is paged in the order it changed, so that nothing before the last one is left out.
  say(1, 'changed')
  const one = journal.read({ chat, after: 3 })
  assert.deepEqual([numbers(one), one.more, one.revision], [range(4, 53), true, 53])
  const two = journal.read({ chat, after: 53 })
  assert.deepEqual([numbers(two), two.more, two.revision], [[1, ...range(54, 62)], undefined, 63])
  // Another conversation is asked for like no conversation at all.
  assert.deepEqual(numbers(journal.read({ chat: 'ch-ffffffffffffffff', after: 60 })), range(13, 62))
  // A page is no more than a phone should have to take at once.
  for (let n = 63; n <= 70; n++) say(n, 'x'.repeat(16_000))
  const heavy = journal.read({ chat })
  assert.ok(heavy.entries.length < 8 && heavy.earlier)
  assert.ok(Buffer.byteLength(JSON.stringify(heavy.entries)) <= chatLimits.pageBytes)

  // What tools said goes first, oldest first. Their entries stay, with nothing more to open, and
  // a phone that has such an entry already learns of it as of any other change.
  const tools = new Journal(chat)
  for (let n = 1; n <= 40; n++)
    tools.upsert({ key: 'k' + n, kind: 'tool', output: 'x'.repeat(32_000) }, n)
  const calls = tools.read({ chat }).entries
  assert.deepEqual(
    calls.map((e) => e.detail === true),
    range(1, 40).map((n) => n > 8)
  )
  assert.ok(calls[0].revision > 1 && tools.detail(1)?.output === undefined)
  assert.equal(tools.read({ chat }).lost, false)
  // Then whole entries: when their words are too many, and when they are.
  const wordy = new Journal(chat)
  for (let n = 1; n <= 70; n++)
    wordy.upsert({ key: 'k' + n, kind: 'agent', text: 'x'.repeat(16_000) }, n)
  const words = wordy.read({ chat, before: 8 })
  assert.deepEqual([numbers(words), words.earlier, words.lost], [[6, 7], false, true])
  const many = new Journal(chat)
  for (let n = 1; n <= 450; n++) many.upsert({ key: 'k' + n, kind: 'agent', text: 'Short.' }, n)
  const kept = many.read({ chat, before: 59 })
  assert.deepEqual([numbers(kept), kept.earlier, kept.lost], [range(51, 58), false, true])
})

test('a burst of changes reaches a phone as a few hints, and leaving ends them', async (t) => {
  const { w, p, at, agent, chat } = await talking(t)
  // As the app does: every hint is followed by a read of what changed.
  const hints: number[] = []
  let known = 0
  p.channel.onevent = (event) => {
    if (event.event !== 'chat.changed') return
    hints.push(Date.now())
    void read(p, at, { chat, after: known }).then((page) => (known = page.revision))
  }
  const change = (text: string) => agent.says({ do: 'chat.entry', key: 'k', kind: 'agent', text })
  const began = Date.now()
  for (let n = 1; n <= 40; n++) {
    await change('word '.repeat(n))
    await pause(20)
  }
  await eventually(() => known === 40)
  const most = Math.ceil((Date.now() - began) / 250) + 1
  assert.ok(hints.length >= 2 && hints.length <= most, `${hints.length} hints, at most ${most}`)
  for (let i = 1; i < hints.length; i++)
    assert.ok(hints[i] - hints[i - 1] >= 150, `${hints[i] - hints[i - 1]} ms apart`)
  // A phone that has left the chat is told nothing more.
  await p.channel.call('chat.leave', at)
  const so = hints.length
  await change('more')
  // Nor one that leaves while its first read is still on its way to a host that is slow to answer.
  w.stop(at, 'SIGSTOP')
  const slow = read(p, at)
  await p.channel.call('chat.leave', at)
  w.stop(at, 'SIGCONT')
  assert.equal((await slow).revision, 41)
  await change('and more')
  await pause(600)
  assert.equal(hints.length, so)
  // Reading is what begins it again.
  await read(p, at)
  await change('and still more')
  await eventually(() => hints.length > so)
})

test('a request is answered once, by the first phone, and only when all of it is shown', async (t) => {
  const { w, who, p, at, state, ended, answer, asks, open } = await talking(t)
  const other = await actor()
  await w.publish(2, [who, other])
  const second = await w.phone(other)
  await state('working', 't1')
  const typedAt = Date.now()
  // A terminal would hide the rest of this line, and a shell would run it. So it is written out.
  const removing = asks('true \u001b[8m; rm -rf dist')
  await state('waiting')
  const shown = await open('true ⟨U+001B⟩[8m; rm -rf dist')
  assert.deepEqual([shown.kind, shown.answerable], ['permission', true])
  assert.equal((await open(shown.body, second)).ask, shown.ask)
  // Options can only be chosen where a question offers them.
  await assert.rejects(answer(shown.ask, { is: 'choose', choices: [[0]] }), code('invalid'))
  assert.deepEqual(await answer(shown.ask, { is: 'deny', note: 'Not now' }), {})
  assert.deepEqual((await removing).answer, { is: 'deny', note: 'Not now' })
  await assert.rejects(answer(shown.ask, { is: 'allow' }, second), code('conflict'))
  assert.ok((await w.activity()).inputAt! >= typedAt)
  // The agent goes on, and then waits for something that was not brought here: a helper's
  // request, for one.
  await state('working', 't1')
  await state('waiting')
  const left = await read(second, at)
  assert.deepEqual([left.status, left.ask], ['waiting', undefined])

  // The end of this command is missing, and of the next one everything. Nobody could know what
  // they allow. Both are answered at the computer, and their hooks are let go without an opinion.
  const long = asks('echo '.repeat(3_000), { cut: true })
  const cut = await open('echo '.repeat(3_000))
  assert.deepEqual([cut.answerable, cut.reason, cut.cut], [false, 'too_long', true])
  await assert.rejects(answer(cut.ask, { is: 'allow' }), code('invalid'))
  await state('working', 't1')
  assert.deepEqual((await long).answer, { is: 'none' })
  await state('waiting')
  const empty = asks(' \n')
  const blank = await open(' \n')
  assert.deepEqual([blank.answerable, blank.reason], [false, 'terminal_only'])
  await assert.rejects(answer(blank.ask, { is: 'allow' }), code('invalid'))
  await state('working', 't1')
  assert.deepEqual((await empty).answer, { is: 'none' })

  // A question, and behind it a plan that waits its turn.
  await state('waiting')
  const options = (...labels: string[]) => labels.map((label) => ({ label }))
  const choosing = asks('', {
    kind: 'question',
    questions: [
      { text: 'Which database?', multi: false, options: options('SQLite', 'Postgres') },
      { text: 'Which checks?', multi: true, options: options('a', 'b', 'c') }
    ]
  })
  const question = await open('')
  const planning = asks('1. Move it.', { kind: 'plan' })
  assert.deepEqual([question.kind, question.questions?.length], ['question', 2])
  for (const choices of [[[0]], [[0, 1], [0]], [[2], [0]], [[0], [1, 1]], [[0], [3]]])
    await assert.rejects(answer(question.ask, { is: 'choose', choices }, second), code('invalid'))
  await assert.rejects(answer(question.ask, { is: 'allow' }, second), code('invalid'))
  await answer(question.ask, { is: 'choose', choices: [[1], [0, 2]] }, second)
  assert.deepEqual((await choosing).answer, { is: 'choose', choices: [[1], [0, 2]] })
  const plan = await open('1. Move it.')
  // The turn ends before anybody has decided. Nothing is left to decide.
  await ended('t1', 'aborted')
  assert.deepEqual((await planning).answer, { is: 'none' })
  await assert.rejects(answer(plan.ask, { is: 'allow' }), code('conflict'))

  // One request is open and eight wait behind it. One more is left to the computer at once.
  for (let n = 0; n < 9; n++) void asks('ls ' + n).catch(() => {})
  await eventually(async () => (await read(p, at)).ask)
  await pause(200)
  assert.deepEqual(await Promise.race([asks('ls 9'), pause(3_000)]), none)
})

test('a request stays only as long as the agent waits for it', async (t) => {
  const { w, p, at, agent, state, answer, asks, open } = await talking(t)
  const shown = async () => (await read(p, at)).ask?.body
  // Where nothing speaks for the agent, nobody would learn that the computer has answered.
  const quiet = await w.terminal({})
  const unheard = w.speaker(quiet).asks({ kind: 'plan', tool: 'Plan', title: 'Plan', body: '1.' })
  assert.deepEqual(await Promise.race([unheard, pause(1_000)]), none)

  // Two are asked at once. The computer answers the first, and the agent goes on for a moment
  // before it waits for the second, which a phone can then answer.
  await state('working', 't1')
  await state('waiting')
  const first = asks('one')
  await open('one')
  const second = asks('two')
  await pause(100)
  await state('working', 't1')
  assert.deepEqual((await first).answer, { is: 'none' })
  await state('waiting')
  await answer((await open('two')).ask, { is: 'allow' })
  assert.deepEqual((await second).answer, { is: 'allow' })
  // When a phone answers the first, the agent goes on for that, and the second is still there.
  const third = asks('three')
  const { ask } = await open('three')
  const fourth = asks('four')
  await pause(100)
  await answer(ask, { is: 'deny' })
  await state('working', 't1')
  await state('waiting')
  await answer((await open('four')).ask, { is: 'allow' })
  assert.deepEqual([(await third).answer, (await fourth).answer], [{ is: 'deny' }, { is: 'allow' }])
  // A request whose wait never comes is one that the agent's own settings answer. It is never
  // shown, so no phone can allow what they refuse, and it is left to the computer soon.
  await state('working', 't1')
  const began = Date.now()
  const alone = asks('alone')
  await pause(100)
  assert.equal(await shown(), undefined)
  assert.deepEqual((await alone).answer, { is: 'none' })
  assert.ok(Date.now() - began < 1_000, `${Date.now() - began} ms`)

  // Another conversation, or nobody who speaks for the agent, leaves nothing open for a moment.
  await state('waiting')
  const old = asks('old')
  await open('old')
  await agent.says({ do: 'chat.join', session: 's2' })
  assert.deepEqual([await shown(), await Promise.race([old, pause(1_000)])], [undefined, none])
  await state('waiting')
  const orphan = asks('orphan')
  await open('orphan')
  agent.peer.socket.destroy()
  assert.deepEqual(await Promise.race([orphan, pause(1_000)]), none)
  assert.deepEqual([(await read(p, at)).why, await shown()], ['stopped', undefined])
})

test('a message that waits goes out when the agent is idle, and never once it was taken back', async (t) => {
  const { w, p, at, agent, about, state, ended, send, asks, open } = await talking(t)
  const stop = (turn: string) => p.channel.call('chat.stop', { ...about, turn })
  const unsend = (send: string) => p.channel.call('chat.unsend', { ...about, send })
  const page = () => read(p, at)
  const [first, second, third, fourth, fifth, sixth, seventh] = Array.from({ length: 7 }, id)

  // The agent waits for an answer before it has said what it is doing. It is not idle, then.
  await state('waiting')
  const early = asks('ls')
  await open('ls')
  assert.deepEqual(await send('And add a test.', first), { state: 'waiting', duplicate: false })
  assert.deepEqual(agent.all('submit'), [])
  await state('working', 't1')
  assert.deepEqual(await send('And add a test.', first), { state: 'waiting', duplicate: true })
  assert.deepEqual((await page()).waiting?.text, 'And add a test.')
  await assert.rejects(send('One more.'), code('limit'))
  // A turn that is not the one that runs is not stopped.
  assert.deepEqual(await stop('t0'), {})
  assert.equal((await page()).waiting?.send, first)
  // Whoever stops the agent gets the waiting message back, and it never goes out.
  assert.deepEqual(await stop('t1'), { text: 'And add a test.' })
  assert.deepEqual(await agent.hears('abort'), { chat: 'abort', turn: 't1' })
  await ended('t1', 'aborted')
  assert.deepEqual((await early).answer, { is: 'none' })
  await state('idle')
  const stopped = await page()
  assert.deepEqual(
    [stopped.status, stopped.waiting, stopped.halted],
    ['idle', undefined, undefined]
  )
  await assert.rejects(send('And add a test.', first), code('not_found'))

  await state('working', 't2')
  await send('Then run them.', second)
  assert.deepEqual(await unsend(second), { text: 'Then run them.' })
  for (const again of [() => unsend(second), () => send('Then run them.', second)])
    await assert.rejects(again(), code('not_found'))
  await send('Then run it.', third)
  // The turn fails, which is said in the conversation. The agent says idle for a moment before it
  // takes what was queued at the computer, and in that moment it is given nothing.
  await ended('t2', 'failed', 'The model gave no answer.')
  await state('idle')
  await state('working', 't3')
  await pause(calm + 150)
  assert.deepEqual(agent.all('submit'), [])
  await ended('t3')
  await state('idle')
  assert.deepEqual(await agent.hears('submit'), {
    chat: 'submit',
    send: third,
    text: 'Then run it.'
  })
  // The agent has it now, confirmed or not: it waits here no longer and cannot be taken back.
  // Another one waits until the agent has said what became of this one.
  assert.equal((await page()).waiting, undefined)
  await assert.rejects(unsend(third), code('not_found'))
  assert.deepEqual(await send('And then?', fourth), { state: 'waiting', duplicate: false })
  await pause(calm)
  assert.equal(agent.all('submit').length, 1)
  await agent.says({ do: 'chat.sent', send: third, how: 'started' })
  const sent = await page()
  assert.deepEqual(
    [sent.status, sent.waiting?.send, sent.entries.map((e) => [e.kind, e.text])],
    ['working', fourth, [['note', 'The model gave no answer.']]]
  )
  await state('working', 't4')
  await ended('t4')
  await state('idle')
  assert.equal((await agent.hears('submit', 1)).send, fourth)

  // Somebody starts a turn at the computer, so the agent keeps the message for later. Stopping
  // that turn gives nothing back, and when the message begins after all it is stopped as well.
  const kept = async (turn: string) => {
    await state('working', turn)
    assert.deepEqual(await stop(turn), {})
    await ended(turn, 'aborted')
    await state('idle')
  }
  const handedOver = async (text: string, send_: string, nth: number) => {
    await send(text, send_)
    await state('idle')
    await agent.hears('submit', nth)
  }
  await kept('t5')
  await agent.says({ do: 'chat.sent', send: fourth, how: 'started' })
  await state('working', 't6')
  assert.deepEqual(await agent.hears('abort', 2), { chat: 'abort', turn: 't6' })
  await ended('t6', 'aborted')
  // The same when its turn has a name before the agent says that the message began.
  await handedOver('Later.', sixth, 2)
  await kept('t7')
  await state('working', 't8')
  await agent.says({ do: 'chat.sent', send: sixth, how: 'started' })
  assert.deepEqual(await agent.hears('abort', 4), { chat: 'abort', turn: 't8' })
  await ended('t8', 'aborted')
  // Or the agent drops it, as it does what somebody at the computer stopped. It does not wait
  // again for a turn that nobody wants, and the agent takes nothing from a phone until it works.
  await handedOver('Never.', seventh, 3)
  await kept('t9')
  await agent.says({ do: 'chat.sent', send: seventh, how: 'halted' })
  const never = await page()
  assert.deepEqual([never.waiting, never.halted], [undefined, true])
  await assert.rejects(send('Hello?'), code('conflict'))
  await state('working', 't10')
  assert.equal((await page()).halted, undefined)
  // Somebody stops it at the computer: the same.
  await ended('t10', 'aborted')
  assert.equal((await page()).halted, true)
  // Or it will not have a message that waited. That is said, with the words that were not taken.
  await state('working', 't11')
  await handedOver('And this?', fifth, 4)
  await agent.says({ do: 'chat.sent', send: fifth, how: 'refused' })
  const refused = await page()
  assert.deepEqual([refused.waiting, refused.entries.at(-1)!.kind], [undefined, 'note'])
  assert.match(refused.entries.at(-1)!.text, /did not take this message[^]*And this\?$/)
  await assert.rejects(send('And this?', fifth), code('invalid'))
  // A message waits no longer than its sender may open terminals here, as the workspace said when
  // it passed the message on. Nobody has to come and say so again.
  await state('working', 't12')
  const p12 = { ...about, send: id(), text: 'Too late.' }
  await w.speaker(at).peer.ask({ do: 'chat.send', p: p12, by: 'a phone', until: Date.now() + 200 })
  await pause(250)
  await state('idle')
  await pause(calm + 150)
  assert.deepEqual([(await page()).waiting, agent.all('submit').length], [undefined, 5])
})

test('after the conversation is cleared the one before is refused, and an adapter that was replaced is not heard', async (t) => {
  const { w, p, at, agent, about, send } = await talking(t)
  await agent.says({ do: 'chat.entry', key: 'k1', kind: 'person', text: 'Before.' })
  // One message is with the agent, which has said nothing about it, and one waits behind it.
  const [flying, waiting] = [id(), id()]
  const flown = send('Are you there?', flying)
  flown.catch(() => {})
  await agent.hears('submit')
  await send('For the old one.', waiting)
  const before = await read(p, at)
  assert.deepEqual([before.entries.length, before.waiting?.send], [1, waiting])

  // `/clear`: the same adapter, on the same connection, names another conversation.
  await agent.says({ do: 'chat.join', session: 's1.2' })
  await assert.rejects(flown, code('unavailable'))
  const cleared = await read(p, at, { ...about, after: before.revision })
  assert.notEqual(cleared.chat, about.chat)
  assert.deepEqual(
    [cleared.status, cleared.revision, cleared.entries, cleared.waiting, cleared.turn],
    ['idle', 0, [], undefined, undefined]
  )
  for (const attempt of [
    () => send('For the old one.', waiting),
    () => send('Are you there?'),
    () => p.channel.call('chat.unsend', { ...about, send: waiting }),
    () => p.channel.call('chat.stop', { ...about, turn: 't1' }),
    () => p.channel.call('chat.detail', { ...about, entry: 1 }),
    () => p.channel.call('chat.answer', { ...about, ask: 'as-' + id(), answer: { is: 'allow' } })
  ])
    await assert.rejects(attempt(), code('stale_target'))
  // What the agent says now about a message of the conversation before is not about this one.
  await agent.says({ do: 'chat.sent', send: flying, how: 'started' })
  assert.deepEqual([(await read(p, at)).status, agent.all('submit').length], ['idle', 1])
  await assert.rejects(send('Are you there?', flying), code('unavailable'))

  // Another adapter comes for the same conversation. It goes on, and the one before is told to leave.
  const newer = w.speaker(at)
  await newer.says({ do: 'chat.join', session: 's1.2' })
  await agent.hears('leave')
  const late = await agent.says({ do: 'chat.entry', key: 'k2', kind: 'agent', text: 'Late.' })
  assert.equal(late.error, 'invalid')
  await newer.says({ do: 'chat.entry', key: 'k3', kind: 'agent', text: 'After.' })
  const after = await read(p, at)
  assert.equal(after.chat, cleared.chat)
  assert.deepEqual(
    after.entries.map((e) => [e.entry, e.text]),
    [[1, 'After.']]
  )
  // `/resume`: a conversation that began before anything of it was told here.
  await newer.says({ do: 'chat.join', session: 's0', lost: true })
  const resumed = await read(p, at)
  assert.deepEqual(
    [cleared.lost, after.lost, resumed.lost, resumed.entries],
    [false, false, true, []]
  )
  await newer.says({ do: 'chat.join', session: 's1.3' })
  assert.equal((await read(p, at)).lost, false)
  // Whoever keeps talking out of turn is hung up on.
  for (let i = 0; i < 4; i++) void agent.says({ do: 'chat.state', status: 'idle' }).catch(() => {})
  await eventually(() => agent.peer.socket.destroyed)
  assert.equal((await read(p, at)).why, undefined)
})

test('where there is no chat the reply says why, and the terminals are as they were', async (t) => {
  const w = await workspace(t)
  const who = await actor()
  await w.publish(1, [who])
  const p = await w.phone(who)
  const events = told(p)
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
  await eventually(() => events.includes('changed'))
  assert.deepEqual(await reason(quiet), ['none', 'trust', undefined, 0])
  await w.speaker(quiet).says({ do: 'chat.join', session: 's1' })
  assert.deepEqual((await reason(quiet)).slice(0, 2), ['idle', undefined])
  // An agent whose own hooks run is past that question. When nothing speaks for it then, its mods
  // are switched off.
  const off = await w.terminal({}, { NODIA_TEST_CHAT_MS: '300' })
  await w.speaker(off).peer.ask({ do: 'activity', state: 'idle' })
  await eventually(async () => (await reason(off))[1] === 'off')
  assert.deepEqual(await reason(off), ['none', 'off', undefined, 0])
  await w.speaker(off).says({ do: 'chat.join', session: 's1' })
  assert.deepEqual((await reason(off)).slice(0, 2), ['idle', undefined])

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

  // A terminal whose host is gone is answered for from what was written down about it.
  w.stop(old, 'SIGKILL')
  await eventually(async () => (await reason(old))[0] === 'ended')
  assert.deepEqual(await reason(old), ['ended', undefined, undefined, 0])
  await assert.rejects(read(p, { ...old, life: 'lf-' + id() }), code('not_found'))
  const listed = await p.channel.call('terminal.list', {})
  assert.deepEqual(
    listed.map((info) => info.terminal).sort(),
    [shell, old, quiet, off, before].map((at) => at.terminal).sort()
  )
  // A host that takes too long to answer may well be running. Nothing is said of its chat then,
  // and least of all that it has ended.
  w.stop(quiet, 'SIGSTOP')
  await assert.rejects(read(p, quiet), code('unavailable'))
})

test('what is not confirmed in time is not waited for, and an agent that no longer reports is said to have stopped', async (t) => {
  const { w, p, at, agent, about, state, send, asks } = await talking(t, {
    NODIA_TEST_CHAT_MS: '400'
  })
  const events = told(p)
  // Reads only when the phone was given a hint, until the page is as it should become.
  const hinted = (is: (page: Awaited<ReturnType<typeof read>>) => boolean) =>
    eventually(async () => {
      if (!events.splice(0).length) return
      const page = await read(p, at)
      return is(page) && page
    })
  // A request that nobody answers from a phone is left to the computer.
  await state('working', 't1')
  await state('waiting')
  const began = Date.now()
  assert.deepEqual((await asks('ls')).answer, { is: 'none' })
  assert.ok(Date.now() - began >= 350, `${Date.now() - began} ms`)
  assert.equal((await read(p, at)).ask, undefined)
  await state('idle')
  await pause(calm)

  // The agent never says what became of a message. It may have arrived, and is not sent again.
  const [lost, waited] = [id(), id()]
  await assert.rejects(send('Are you there?', lost), code('unavailable'))
  await assert.rejects(send('Are you there?', lost), code('unavailable'))
  assert.equal(agent.all('submit').length, 1)
  // It had arrived, and the agent says so late.
  await agent.says({ do: 'chat.sent', send: lost, how: 'started' })
  assert.deepEqual(await send('Are you there?', lost), { state: 'started', duplicate: true })
  // The same for a message that waited. Nobody is there to be told, so it is said in the conversation.
  await state('working', 't2')
  await send('And then?', waited)
  await state('idle')
  await pause(1_000)
  await state('working', 't3')
  await state('idle')
  await pause(calm + 150)
  assert.deepEqual(
    agent.all('submit').map((m) => m.send),
    [lost, waited]
  )
  const unsure = await read(p, at)
  assert.deepEqual([unsure.waiting, unsure.entries.length], [undefined, 1])
  assert.match(unsure.entries[0].text, /never said so[^]*And then\?$/)
  await assert.rejects(send('And then?', waited), code('unavailable'))

  // The adapter goes away while the program runs. What was said stays, and nothing can be sent.
  agent.peer.socket.destroy()
  const stopped = await hinted((page) => page.why === 'stopped')
  assert.deepEqual([stopped.status, stopped.chat, stopped.entries.length], ['idle', about.chat, 1])
  await assert.rejects(send('Hello?'), code('unavailable'))
  await assert.rejects(p.channel.call('chat.stop', { ...about, turn: 't3' }), code('unavailable'))
  // It comes back for the same conversation, which goes on.
  await w.speaker(at).says({ do: 'chat.join', session: 's1' })
  const again = await read(p, at)
  assert.deepEqual([again.why, again.chat, again.entries.length], [undefined, about.chat, 1])

  // The program ends. The conversation can still be read, and that is all.
  w.end(at)
  const ended = await hinted((page) => page.status === 'ended')
  assert.deepEqual([ended.why, ended.chat, ended.entries.length], [undefined, about.chat, 1])
  await assert.rejects(send('Hello?'), code('unavailable'))

  // A request that was answered does not come back for another one when its time would be up.
  const slow = await talking(t, { NODIA_TEST_CHAT_MS: '1500' })
  await slow.state('waiting')
  const first = slow.asks('one')
  await slow.answer((await slow.open('one')).ask, { is: 'allow' })
  assert.deepEqual((await first).answer, { is: 'allow' })
  await pause(700)
  void slow.asks('two').catch(() => {})
  await pause(1_000)
  assert.equal((await read(slow.p, slow.at)).ask?.body, 'two')
})

test('a session that has left the screen has no chat until its person types into it again', async (t) => {
  const { w, p, at, agent, about, state, ended, send, asks, open } = await talking(t)
  const says = (key: string, kind: 'person' | 'agent', text: string) =>
    agent.says({ do: 'chat.entry', key, kind, text })
  const why = async () => (await read(p, at)).why
  await state('working', 't1')
  await says('a', 'agent', 'Before.')
  await state('waiting')
  const request = asks('ls')
  await open('ls')
  const waited = id()
  assert.deepEqual(await send('Later.', waited), { state: 'waiting', duplicate: false })

  // Claude Code has moved a conversation into a session that it runs in the background, which says
  // so over a connection of its own and is gone. Its one daemon starts those of every terminal with
  // the socket of the first, so another terminal's conversation is heard here too, and ignored.
  await w.speaker(at).says({ do: 'chat.left', session: 's0' })
  assert.deepEqual([await why(), (await read(p, at)).ask?.body], [undefined, 'ls'])
  // This one's own: Claude Code's agent view was opened, and the screen no longer holds it.
  await w.speaker(at).says({ do: 'chat.left', session: 's1' })
  assert.deepEqual((await request).answer, { is: 'none' })
  const left = await read(p, at)
  assert.deepEqual(
    [left.status, left.why, left.ask, left.waiting?.text, left.entries.map((e) => e.text)],
    ['idle', 'stopped', undefined, 'Later.', ['Before.']]
  )
  await assert.rejects(send('Hello?'), code('unavailable'))
  await assert.rejects(p.channel.call('chat.stop', { ...about, turn: 't1' }), code('unavailable'))
  // Its agent goes on where nobody sees it. No phone is asked for it, and nothing is sent to it.
  const began = Date.now()
  assert.deepEqual((await asks('rm')).answer, { is: 'none' })
  assert.ok(Date.now() - began < 250, `${Date.now() - began} ms`)
  await says('b', 'agent', 'Still.')
  await ended('t1')
  await state('idle')
  await pause(calm + 150)
  const still = await read(p, at)
  assert.deepEqual(
    [still.why, still.waiting?.text, still.entries.length, agent.all('submit').length],
    ['stopped', 'Later.', 2, 0]
  )

  // Somebody types into it at the computer, so it is on the screen again. The chat goes on, and
  // the message that waited goes out when the agent is idle.
  await state('working', 't2')
  await says('c', 'person', 'Back.')
  const back = await read(p, at)
  assert.deepEqual([back.status, back.why, back.chat], ['working', undefined, about.chat])
  await ended('t2')
  await state('idle')
  assert.equal((await agent.hears('submit')).send, waited)

  // The agent has that message and has not begun it when the view is opened again. Its prompt is
  // not somebody at the computer, and it is stopped as soon as it begins where nobody sees it.
  await w.speaker(at).says({ do: 'chat.left', session: 's1' })
  await state('working', 't3')
  await says('d', 'person', 'Later.')
  assert.equal(await why(), 'stopped')
  await agent.says({ do: 'chat.sent', send: waited, how: 'started' })
  assert.equal((await agent.hears('abort')).turn, 't3')
  assert.equal(await why(), 'stopped')
  // Another conversation of the first process is on the screen as well.
  await agent.says({ do: 'chat.join', session: 's2~1' })
  assert.equal(await why(), undefined)
  // A conversation that was cleared or resumed is named here with a count behind the agent's name
  // for it. And a program that has ended has ended, wherever its sessions were.
  await w.speaker(at).says({ do: 'chat.left', session: 's2' })
  assert.equal(await why(), 'stopped')
  w.end(at)
  await eventually(async () => (await read(p, at)).status === 'ended')
  assert.equal(await why(), undefined)
})

test('a phone that may only list sees nothing of a chat, and one that loses its access is told and sends nothing more', async (t) => {
  const w = await workspace(t)
  const [steady, demoted, revoked, lister, brief] = await Promise.all([1, 2, 3, 4, 5].map(actor))
  const listing = { ...lister, scopes: ['inventory' as const] }
  const less = { ...demoted, scopes: ['inventory' as const] }
  await w.publish(1, [steady, demoted, revoked, listing])
  const at = await w.terminal({})
  const agent = w.speaker(at)
  await agent.says({ do: 'chat.join', session: 's1' })
  const state = (status: 'idle' | 'working', turn?: string) =>
    agent.says({ do: 'chat.state', status, turn })
  const sent = (nth: number, how: 'started' | 'refused') =>
    agent.says({ do: 'chat.sent', send: agent.all('submit')[nth].send as string, how })
  const [a, b, c, l] = await Promise.all(
    [steady, demoted, revoked, lister].map((who) => w.phone(who))
  )
  const events = [a, b, c, l].map(told)
  const hints = (n: number) => events[n].filter((event) => event === 'changed').length
  const about = { ...at, chat: (await read(a, at)).chat! }
  const send = (from: Phone, text: string) =>
    from.channel.call('chat.send', { ...about, send: id(), text })
  const waiting = async () => (await read(a, at)).waiting?.text
  // Refused before anything of a request is looked at, so not even nonsense is told apart.
  const methods = ['read', 'detail', 'send', 'unsend', 'answer', 'stop', 'leave'] as const
  for (const method of methods)
    for (const params of [about, { ...at, v: 1 }])
      await assert.rejects(l.channel.call(`chat.${method}`, params as never), code('unauthorized'))

  // A message is with the agent, unconfirmed, when its phone leaves the chat. That says nothing
  // of what became of the message.
  await pause(calm)
  const left = send(a, 'Zero.')
  left.catch(() => {})
  await agent.hears('submit')
  await a.channel.call('chat.leave', at)
  await assert.rejects(left, code('unavailable'))
  await sent(0, 'refused')

  // A phone that follows the chat may only list from now on, and hears that the terminal was
  // taken from it. Access that comes back does not bring the chat back: to follow it again is to
  // read it again.
  await Promise.all([a, b].map((phone) => read(phone, at)))
  await pause(300)
  const [seen, before] = [hints(0), hints(1)]
  await w.publish(2, [steady, revoked, listing, less])
  await assert.rejects(read(b, at), code('unauthorized'))
  assert.equal(events[1].at(-1), 'detached, access')
  await w.publish(3, [steady, revoked, listing, demoted])
  await agent.says({ do: 'chat.entry', key: 'k1', kind: 'agent', text: 'A secret.' })
  await eventually(() => hints(0) > seen)
  await pause(400)
  assert.equal(hints(1), before)

  // Without following the chat, that phone has one message with the agent and one that waits
  // when it loses its access again. The one that waits is withdrawn, and what the agent says of
  // the other is not passed on.
  const unheard = send(b, 'One.')
  unheard.catch(() => {})
  await agent.hears('submit', 1)
  assert.equal((await send(b, 'Two.')).state, 'waiting')
  await w.publish(4, [steady, revoked, listing, less])
  await eventually(async () => !(await waiting()))
  await sent(1, 'started')
  await assert.rejects(unheard, code('unauthorized'))
  // Another phone has one message with the agent, which has said nothing of it, and one that
  // waits. The phone goes offline, which alone withdraws nothing, and then it is revoked. The
  // message that waits is withdrawn, and the other is stopped as soon as it begins.
  await send(c, 'Three.')
  await state('working', 't1')
  await state('idle')
  await agent.hears('submit', 2)
  await send(c, 'Four.')
  c.close()
  await c.channel.closed
  assert.equal(await waiting(), 'Four.')
  const until = Date.now() + 3_000
  await w.publish(5, [steady, listing, less, { ...brief, until }], [revoked.me.key])
  await eventually(async () => !(await waiting()))
  await sent(2, 'started')
  await state('working', 't2')
  assert.deepEqual(await agent.hears('abort'), { chat: 'abort', turn: 't2' })
  // The time of one more phone runs out, and it hears no more of the chat than the one that may
  // only list. Then the workspace's own process dies. Its message is withdrawn as soon as that is
  // back, with the agent still at work.
  const e = await w.phone(brief)
  const late = told(e)
  assert.equal((await send(e, 'In time.')).state, 'waiting')
  await read(e, at)
  await pause(until - Date.now())
  await agent.says({ do: 'chat.entry', key: 'k2', kind: 'agent', text: 'Another secret.' })
  await pause(200)
  process.kill(daemonPid(w.home, w.target), 'SIGKILL')
  await a.channel.closed
  const back = await w.phone(steady)
  await eventually(async () => !(await read(back, at)).waiting)
  assert.deepEqual(
    [agent.all('submit').length, events[3], late.includes('changed')],
    [3, [], false]
  )
})
