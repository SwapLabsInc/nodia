import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createServer as serve } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { LocalPeer } from '../../src/access/local/peer'
import { told } from '../../src/access/runtime/chat/bridge'
import { claudeStart } from '../../src/access/runtime/chat/launch'
import {
  fromAdapter,
  request,
  type FromAdapter,
  type Request,
  type ToAdapter
} from '../../src/access/runtime/chat/seam'
import { claudeArgv } from '../../src/access/runtime/terminals'
import { fakeClaude, modsIn, scripts, type Fake } from './fake-claude'
import { eventually, sweep } from './guest'

// One course of events for the stand-in `claude` of the other tests and for a real Claude Code, so
// that the stand-in cannot drift from it. The real one runs when NODIA_TEST_CLAUDE names its
// program: with an empty home, a made-up key, a model on loopback and nowhere else to go.
const real = process.env.NODIA_TEST_CLAUDE
const program = process.env.NODIA_TEST_RUNTIME!
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"
const id = (n: number) => String(n).padStart(16, '0')

// Claude Code's model, for a real one. It answers the words that the stand-in has scripts for.
async function model(t: TestContext) {
  let calls = 0
  const server = serve((req, res) => {
    let body = ''
    req.on('data', (data) => (body += data))
    req.on('end', async () => {
      if (!req.url!.includes('/v1/messages')) return void res.writeHead(404).end('{}')
      if (req.url!.includes('count_tokens')) return void res.end('{"input_tokens":10}')
      const asked = JSON.parse(body)
      // The script of the prompt that began this turn, and how far the agent has come in it.
      const texts = ({ content }: any): string[] =>
        typeof content === 'string'
          ? [content]
          : content.flatMap((part: any) => (part.type === 'text' ? [part.text] : []))
      const machine = /^\[|<system-|while you were working/
      const mine = (m: any) => m.role === 'user' && texts(m).some((text) => !machine.test(text))
      const from = asked.messages.findLastIndex(mine)
      const said =
        from < 0 ? '' : texts(asked.messages[from]).findLast((text) => !machine.test(text))!
      const done = asked.messages.slice(from + 1).filter((m: any) => m.role === 'assistant').length
      const script = Object.entries(scripts).find(([word]) => said.includes(word))?.[1]
      const step = script?.filter((step) => !('wait' in step))[done]
      const wait = done
        ? undefined
        : script?.flatMap((step) => ('wait' in step ? [step.wait] : []))[0]
      const text = (text: string) => [{ type: 'text', text }]
      const use = ({ tool, input }: { tool: string; input: object }) => ({
        type: 'tool_use',
        id: 'toolu_' + ++calls,
        name: tool,
        input
      })
      const helper = { description: 'Help', prompt: 'do-bash', subagent_type: 'general-purpose' }
      const out: any[] = !asked.tools?.length
        ? text('{"title":"Test"}')
        : !script
          ? text('You said: ' + said.trim().split('\n').at(-1))
          : step && 'helper' in step
            ? [use({ tool: 'Agent', input: helper })]
            : step && 'all' in step
              ? step.all.map(use)
              : step && 'tool' in step
                ? [use(step)]
                : text(step && 'text' in step ? step.text : 'The command is finished.')
      const stop_reason = out[0].type === 'tool_use' ? 'tool_use' : 'end_turn'
      const usage = { input_tokens: 10, output_tokens: 5 }
      const { model } = asked
      const message = { id: 'msg_' + ++calls, type: 'message', role: 'assistant', model }
      if (!asked.stream)
        return void res.end(JSON.stringify({ ...message, content: out, stop_reason, usage }))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, more: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`)
      send('message_start', { message: { ...message, content: [], stop_reason: null, usage } })
      await sleep(wait ?? 100, undefined, { ref: false })
      for (const [index, block] of out.entries()) {
        const plain = block.type === 'text'
        const content_block = plain ? { type: 'text', text: '' } : { ...block, input: {} }
        send('content_block_start', { index, content_block })
        const delta = plain
          ? { type: 'text_delta', text: block.text }
          : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        send('content_block_delta', { index, delta })
        send('content_block_stop', { index })
      }
      send('message_delta', { delta: { stop_reason }, usage })
      send('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.closeAllConnections())
  t.after(() => server.close())
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
// What a real Claude Code needs so that it asks nothing at its start, knows nobody and reaches
// nothing.
async function sealed(t: TestContext, home: string, work: string, fake: Fake) {
  const config = join(home, '.claude')
  mkdirSync(config)
  const known = {
    hasCompletedOnboarding: true,
    hasResetAutoModeOptInForDefaultOffer: true,
    hasSeenAutoDefaultNudge: true,
    customApiKeyResponses: { approved: ['0'.repeat(20)], rejected: [] },
    projects: { [work]: { hasTrustDialogAccepted: fake.trusted !== false } }
  }
  writeFileSync(join(config, '.claude.json'), JSON.stringify(known))
  writeFileSync(join(config, 'settings.json'), '{"permissions":{"defaultMode":"default"}}')
  return {
    ...fakeClaude(home, { program: real, wrapped: fake.wrapped }),
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: await model(t),
    ANTHROPIC_API_KEY: 'sk-ant-api03-' + '0'.repeat(40),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1',
    ...(fake.mods === false ? { CLAUDE_CODE_SAFE_MODE: '1' } : {})
  }
}

const brief = (said: FromAdapter) =>
  said.do === 'chat.entry'
    ? `${said.kind} ${said.name ? said.name + ' ' : ''}${said.state ?? said.text}`
    : said.do === 'chat.state'
      ? said.status
      : said.do === 'chat.join' || said.do === 'chat.left'
        ? said.do.slice(5)
        : `${said.do.slice(5)} ${said.how}`
type Ask = { request: Request; gone: boolean; answer: (answer: object) => void }
// Of what was told, only what is read in a chat.
const spoken = (told: string[]) =>
  String(told.filter((said) => /^(person|agent|tool|note)/.test(said)))
const finished = 'agent The command is finished.'

// Claude Code in a terminal of its own, started as `terminals.ts` starts it, and a stand-in for
// that terminal's host: it takes what the bridge tells and what the hook asks, as the real host
// would.
// `inside`: in one more terminal of its own, as under tmux or `script`.
async function open(
  t: TestContext,
  fake: Fake = {},
  more: Record<string, string> = {},
  inside = false
) {
  // Not beneath a home: a real Claude Code reads the instructions of every folder above its own.
  const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
  t.after(() => sweep(home))
  const work = join(home, 'work')
  mkdirSync(work)
  const told: FromAdapter[] = []
  const asks: Ask[] = []
  const acts: { state?: unknown; session?: unknown; behind?: unknown; from?: unknown }[] = []
  let adapter: LocalPeer | undefined
  let taken = 0
  let mark = 0
  const server = createServer((socket) => {
    const peer = new LocalPeer(socket)
    peer.onmessage = ({ id, ...message }) => {
      if (id === undefined) {
        if (message.do === 'chat.join') adapter = peer
        return void told.push(fromAdapter.parse(message))
      }
      // The hooks that say whether the agent works have always come here too.
      if (message.do === 'activity') return void (acts.push(message), peer.send({ re: id }))
      const ask: Ask = {
        request: request.parse(message),
        gone: false,
        answer: (answer) => peer.send({ answer, re: id })
      }
      peer.onclose = () => (ask.gone = true)
      asks.push(ask)
    }
  })
  await new Promise<void>((done) => server.listen(join(home, 'h.sock'), done))
  t.after(() => server.close())
  // Claude Code's agent view leaves processes of its own. What was started for this terminal ends
  // with it.
  t.after(() => {
    for (const pid of readdirSync('/proc'))
      try {
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8')
        if (env.includes(`NODIA_TERMINAL=${home}/h.sock\0`)) process.kill(Number(pid), 'SIGKILL')
      } catch {}
  })
  const placed = real ? await sealed(t, home, work, fake) : fakeClaude(home, fake)
  const env = { HOME: home, TERM: 'xterm-256color', LANG: 'C.UTF-8', ...placed, ...more }
  const start = await claudeStart(env.SHELL, program, join(home, 'runtime'), work, env)
  const argv = claudeArgv(env.SHELL, program, start)
  // The host writes down which terminal it made, beside its socket.
  const made = `tty > ${quote(join(home, 'h.tty'))} && stty rows 40 cols 100`
  const run = argv.map(quote).join(' ')
  const command = `${made} && exec ${inside ? `script -qfec ${quote(run)} /dev/null` : run}`
  const child = spawn('script', ['-qfec', command, '/dev/null'], {
    cwd: work,
    env: { ...env, NODIA_TERMINAL: join(home, 'h.sock') },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  let screen = ''
  child.stdout.on('data', (data) => (screen += data))
  const heard = () => told.map(brief)
  // A real Claude Code places its words one by one, so what it has drawn is compared without
  // spaces.
  const bare = (text: string) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]|\s/g, '')
  const until = <T>(task: () => T | undefined | false, ms?: number) =>
    eventually(task, ms).catch(() =>
      assert.fail(
        `Waited in vain after ${heard().slice(-12).join(', ')}:\n${bare(screen).slice(-900)}`
      )
    )
  const c = {
    work,
    acts,
    start,
    argv,
    told,
    asks,
    heard,
    shows: (text: string) => bare(screen).includes(bare(text)),
    type: (keys: string) => void child.stdin.write(keys),
    // Text and then Enter, as a person types them: together they would be a paste.
    async say(text: string) {
      child.stdin.write(text)
      await sleep(real ? 300 : 20)
      child.stdin.write('\r')
    },
    order: (order: ToAdapter) => adapter!.send(order),
    hangUp: () => adapter!.socket.destroy(),
    // Whether the bridge has gone by itself.
    left: () => adapter!.socket.destroyed,
    until,
    // A request is on the screen, and takes keys.
    async drawn() {
      await until(() => heard().at(-1) === 'waiting')
      await sleep(real ? 700 : 0)
    },
    // The next request that the hook brings.
    asked: () => until(() => asks[taken] && asks[taken++]),
    // Everything that was told since the last time, once a turn has ended and nothing runs.
    async turned() {
      await until(
        () => told.slice(mark).some((m) => m.do === 'chat.ended') && heard().at(-1) === 'idle'
      )
      const part = heard().slice(mark)
      mark = told.length
      return part
    },
    turn: () =>
      until(() => told.findLast((m) => m.do === 'chat.state' && m.turn) as { turn: string }).then(
        (state) => state.turn
      ),
    tool: () => told.findLast((m) => m.do === 'chat.entry' && m.kind === 'tool' && m.output) as any
  }
  if (inside) await until(() => c.shows('Claude Code v'), 30_000)
  else if (fake.mods !== false && fake.trusted !== false && start.mod)
    await until(() => heard().includes('idle') && c.shows('Claude Code v'), 30_000)
  if (real) await sleep(1500)
  return c
}

test('a turn is told as it happens, and nothing but the conversation', async (t) => {
  const c = await open(t)
  assert.deepEqual(c.start.chat, {})
  assert.deepEqual(c.heard(), ['join', 'idle'])
  await c.say('hello')
  const told = 'join,idle,working,person hello,working,agent You said: hello,ended done,idle'
  assert.equal(String(await c.turned()), told)
  const turns = c.told.flatMap((said) => ('turn' in said ? [said.turn] : []))
  assert.equal(new Set(turns).size, 1)
  assert.equal(turns.length, 2)
})

test('a message from a phone is the prompt of its person, whole and as plain text', async (t) => {
  const c = await open(t)
  c.type('a draft')
  c.order({ chat: 'submit', send: id(1), text: 'two\nlines' })
  const first = await c.turned()
  // Its prompt is told before it is said to have begun. By that the host knows it from one that
  // somebody typed at the computer.
  const begun = first.indexOf('sent started')
  assert.ok(first.indexOf('person two\nlines') < begun && begun > 0, String(first))
  assert.equal(spoken(first), 'person two\nlines,agent You said: lines')
  assert.ok(c.shows('Prompt from the nodia plugin'))
  // It would run a command as the person. Claude Code refuses that, and the mod has to live with
  // it.
  c.order({ chat: 'submit', send: id(2), text: '/clear' })
  await c.until(() => c.heard().includes('sent refused'))
  // Nothing is run and nothing is read for these.
  for (const [n, text] of ['!touch made', '@made'].entries()) {
    c.order({ chat: 'submit', send: id(3 + n), text })
    assert.ok((await c.turned()).includes('agent You said: ' + text))
  }
  assert.ok(!existsSync(join(c.work, 'made')))
  assert.equal(c.heard().filter((said) => said === 'join').length, 1)
  // What its person was typing at the computer is still theirs.
  c.type('\r')
  assert.ok((await c.turned()).includes('person a draft'))
})

test('a phone allows or refuses what the agent asks for, and so does the computer', async (t) => {
  const c = await open(t)
  const made = join(c.work, 'made')
  await c.say('do-bash')
  const ask = await c.asked()
  assert.deepEqual(ask.request, {
    do: 'chat.ask',
    kind: 'permission',
    tool: 'Bash',
    title: 'Make a file',
    body: 'touch made'
  })
  await c.until(() => c.heard().at(-1) === 'waiting')
  assert.ok(c.heard().includes('tool Bash running'))
  await c.until(() => c.shows('Do you want to proceed?'))
  ask.answer({ is: 'allow' })
  assert.equal(String((await c.turned()).slice(-5, -1)), `working,tool done,${finished},ended done`)
  assert.ok(existsSync(made))
  assert.ok(c.shows('Allowed by PermissionRequest hook'))
  rmSync(made)

  await c.say('do-bash again')
  ;(await c.asked()).answer({ is: 'deny', note: 'Not now' })
  assert.ok((await c.turned()).includes('tool refused'))
  assert.equal(c.tool().output, 'Refused on the phone: Not now')
  assert.ok(!existsSync(made))

  // Answered at the computer, it goes on at once. Nobody ends the hook: its host has to let it go.
  await c.say('do-bash once more')
  const third = await c.asked()
  await c.drawn()
  c.type('\r')
  assert.ok((await c.turned()).includes('tool done'))
  assert.ok(existsSync(made))
  assert.equal(third.gone, false)
  third.answer({ is: 'none' })
  await c.until(() => third.gone)
  rmSync(made)

  // Refused there, the turn ends as an answered one, and Claude Code ends the hook itself.
  await c.say('do-bash a last time')
  const last = await c.asked()
  await c.drawn()
  c.type('\u001b')
  assert.equal(String((await c.turned()).slice(-4)), 'tool refused,working,ended done,idle')
  await c.until(() => last.gone)
  assert.ok(!existsSync(made))
})

test('a phone answers a question', async (t) => {
  const c = await open(t)
  await c.say('do-ask')
  const ask = await c.asked()
  assert.equal(
    `${ask.request.kind} ${ask.request.tool} ${ask.request.cut}`,
    'question AskUserQuestion undefined'
  )
  const asked = ask.request.questions?.map((q) => [
    q.text,
    q.multi,
    ...q.options.map((o) => o.label)
  ])
  assert.equal(String(asked), 'Which colour?,false,Red,Blue,Which sizes?,true,Small,Large')
  ask.answer({ is: 'choose', choices: [[1], [0, 1]] })
  assert.ok((await c.turned()).includes('tool done'))
  assert.match(c.tool().output, /"Which colour\?"="Blue", "Which sizes\?"="Small, Large"/)
})

test('a phone approves a plan', { skip: !!real }, async (t) => {
  const c = await open(t)
  await c.say('do-plan')
  const ask = await c.asked()
  assert.equal(`${ask.request.kind} ${ask.request.title} ${ask.request.cut}`, 'plan Plan undefined')
  assert.match(ask.request.body, /^1\. Move the renewal\n2\. Add a test\n+\{\n  "planFilePath"/)
  ask.answer({ is: 'allow' })
  assert.ok((await c.turned()).includes('tool done'))
})

test('a stop gets through while a message waits for its turn', async (t) => {
  const c = await open(t)
  await c.say('do-slow')
  const turn = await c.turn()
  // Claude Code takes this message only when its own turn starts. The stop behind it cannot wait.
  c.order({ chat: 'submit', send: id(1), text: 'after the stop' })
  c.order({ chat: 'abort', turn })
  await c.until(() => c.heard().includes('ended aborted'), 5000)
  // The message that waited runs then, which is why a host keeps its own until nothing runs.
  await c.until(() => c.heard().includes('agent You said: after the stop'))
  assert.ok((await c.turned()).includes('sent started'))
  // A stop of a turn that is over does nothing, and a phone that stopped may send again.
  c.order({ chat: 'abort', turn })
  c.order({ chat: 'submit', send: id(2), text: 'once more' })
  assert.ok((await c.turned()).includes('sent started'))

  // Stopped at the computer, Claude Code takes nothing from a mod until somebody types there.
  await c.say('do-slow again')
  await c.until(() => c.heard().at(-1) === 'working' && c.turn())
  await sleep(real ? 1000 : 50)
  c.type('\u001b')
  assert.ok((await c.turned()).includes('ended aborted'))
  c.order({ chat: 'submit', send: id(3), text: 'from the phone' })
  await c.until(() => c.heard().includes('sent halted'))
  // A real Claude Code puts the prompt that was stopped back into its box.
  c.type('\u0015')
  await c.say('here again')
  await c.turned()
  c.order({ chat: 'submit', send: id(4), text: 'from the phone' })
  assert.ok((await c.turned()).includes('sent started'))
})

test('requests come one at a time, and the agent works between them', async (t) => {
  const c = await open(t)
  const asked = 'tool Bash running,waiting,working,tool done'
  // Two calls in two messages, then two in one: the second is asked for when the first has run.
  for (const [word, told] of [
    ['do-twice', `${asked},${asked}`],
    ['do-both', `tool Bash running,${asked},waiting,working,tool done`]
  ]) {
    await c.say(word)
    for (const command of ['touch made', 'touch more']) {
      const ask = await c.asked()
      await c.drawn()
      assert.equal(ask.request.body, command)
      assert.equal(c.asks.filter((other) => !other.gone).length, 1)
      ask.answer({ is: 'allow' })
    }
    const said = String(await c.turned())
    assert.ok(said.includes(told), said)
  }
})

test('nothing runs between a turn and a prompt that waited for it at the computer', async (t) => {
  const c = await open(t)
  await c.say('do-wait')
  await c.turn()
  await sleep(real ? 300 : 50)
  await c.say('second')
  const ends = () => c.heard().filter((said) => said === 'ended done').length
  await c.until(() => ends() === 2 && c.heard().at(-1) === 'idle')
  // Idle is told in between, and the prompt is there before the agent is said to work on it.
  const after =
    'ended done,idle,person second,working,working,agent You said: second,ended done,idle'
  assert.equal(String(c.heard().slice(-8)), after)
})

test('what is typed while a tool runs is in the chat where the agent is handed it', async (t) => {
  const c = await open(t)
  await c.say('do-long')
  await c.until(() => c.heard().includes('tool Bash running'))
  await sleep(real ? 800 : 100)
  // Claude Code queues it, and hands it to the agent with the tool's result, in the same turn.
  await c.say('and the tests?')
  const said = spoken(await c.turned())
  assert.equal(said, `person do-long,tool Bash running,tool done,person and the tests?,${finished}`)
})

test('a session in the background has no part in the chat, and says whose conversation it took', async (t) => {
  const c = await open(t)
  await c.say('first')
  await c.turned()
  const hooks = c.acts.length
  // Claude Code's agent view. From here on it runs sessions in the background: each another process
  // on another terminal, started with this terminal's settings, its mod and its socket. The
  // conversation that was on the screen is moved into one of them.
  c.type('\u001b[D')
  await c.until(() => c.heard().includes('left'), 30_000)
  // A task for a session of its own. Its hooks say that it works, and then it has to be allowed.
  // No phone is asked for that.
  await sleep(real ? 2500 : 100)
  await c.say('do-bash')
  const worked = () => c.acts.slice(hooks).filter(({ state }) => state === 'active').length >= 2
  await c.until(worked, 30_000)
  // Back from the view the screen holds such a session too, and not the one that has the chat.
  c.type('\u001b')
  await sleep(real ? 1500 : 50)
  await c.say('still here')
  await c.until(() => c.shows('You said: still here'), 30_000)
  await sleep(real ? 3000 : 500)
  // Nothing of that is told, and the first bridge is not sent away.
  const since = c.heard().slice(c.heard().indexOf('left'))
  assert.deepEqual([[...new Set(since)], c.asks, c.left()], [['left'], [], false])
  // Only the one that has the conversation says so, by the name under which the chat knows it.
  const joined = c.told.flatMap((m) => (m.do === 'chat.join' ? [m.session] : []))
  const moved = c.told.flatMap((m) => (m.do === 'chat.left' ? [m.session] : []))
  assert.deepEqual(moved, joined)
  // Its hooks tell the sessions apart too: which one it is, and that it is not the one on the screen.
  assert.equal(c.acts[0].session, joined[0])
  for (const { session, behind } of c.acts)
    assert.equal(behind, session === joined[0] ? undefined : true)
})

test('a fork runs in the background, and the conversation on the screen goes on', async (t) => {
  const c = await open(t)
  await c.say('first')
  await c.turned()
  await c.say('/fork')
  await c.until(() => c.shows('waiting for a prompt'), 30_000)
  await sleep(real ? 4000 : 500)
  await c.say('second')
  assert.equal(spoken(await c.turned()), 'person second,agent You said: second')
  assert.ok(!c.heard().includes('left'), String(c.heard()))
})

test('in a terminal of its own inside this one Claude Code has no chat, and takes none away', async (t) => {
  // Under tmux or `script` it is not on the terminal that the host made, and has no job either.
  const c = await open(t, {}, {}, true)
  await c.say('do-bash')
  const worked = () => c.acts.filter(({ state }) => state === 'active').length >= 2
  await c.until(worked, 30_000)
  await sleep(real ? 3000 : 500)
  // Its own hooks have spoken, so the host says that the chat is off, and the app opens the
  // terminal. Nothing else was said, and no phone is asked what the screen asks.
  assert.deepEqual([c.told, c.asks], [[], []])
})

test('behind a wrapper that gives every new conversation a session, the chat is planned as ever', async (t) => {
  // It takes `--plugin-dir mod plugin list` for a conversation, and Claude Code then ends at a flag
  // that its commands do not know.
  const c = await open(t, { wrapped: true })
  assert.deepEqual([c.start.chat, typeof c.start.mod], [{}, 'string'])
  await c.say('hello')
  assert.equal(spoken(await c.turned()), 'person hello,agent You said: hello')
})

test('a claude that a tool of the session starts has no part in the chat', async (t) => {
  const c = await open(t)
  await c.say('do-nested')
  ;(await c.asked()).answer({ is: 'allow' })
  await c.turned()
  // It ran, with this terminal's socket in its environment, and without the mod and the hooks.
  assert.match(readFileSync(join(c.work, 'nested'), 'utf8'), /You said: hello/)
  const others = c.heard().filter((said) => said === 'join' || said === 'left')
  assert.deepEqual([others, c.asks.length], [['join'], 1])
})

test('a stop during a request ends the request with it', async (t) => {
  const c = await open(t)
  await c.say('do-bash')
  const ask = await c.asked()
  await c.until(() => c.heard().at(-1) === 'waiting')
  c.order({ chat: 'abort', turn: await c.turn() })
  assert.equal(String((await c.turned()).slice(-4)), 'tool failed,working,ended aborted,idle')
  assert.match(c.tool().output, /did not complete/)
  await c.until(() => ask.gone)
  assert.ok(!existsSync(join(c.work, 'made')))
  c.order({ chat: 'submit', send: id(1), text: 'and on' })
  assert.ok((await c.turned()).includes('agent You said: and on'))
})

test('a helper agent asks at the computer only, and what it says is its own', async (t) => {
  const c = await open(t)
  await c.say('do-helper')
  // It works on beside the main agent, whose turn is over when the helper needs to be allowed.
  await c.until(() => c.heard().includes('ended done'))
  // Claude Code draws this request only when the hook has returned, and nobody answers from a
  // phone.
  await c.until(() => c.shows('Do you want to proceed?'))
  await c.drawn()
  assert.deepEqual(c.asks, [])
  // And its hooks have not called the terminal idle since the prompt: the helper is at work.
  const states = c.acts.map(({ state }) => state)
  assert.ok(!states.slice(states.indexOf('active')).includes('idle'), String(states))
  // No turn of the main agent is running that a phone could stop.
  assert.deepEqual(c.told.at(-1), { do: 'chat.state', status: 'waiting' })
  c.type('\r')
  // When it is done the main agent is told, and answers in a turn that nobody asked for.
  const ended = () => c.heard().filter((said) => said === 'ended done').length
  await c.until(() => ended() === 2 && c.heard().at(-1) === 'idle')
  // Of the helper there is its call and no more: not its task, not its command, not its words.
  const said = spoken(c.heard()).split(',')
  assert.equal(
    String(said.slice(0, 4)),
    `person do-helper,tool Agent running,tool done,${finished}`
  )
  assert.match(String(said.slice(4)), /^agent [^,]*$/)
  await c.until(() => c.acts.at(-1)?.state === 'idle')
  assert.ok(existsSync(join(c.work, 'made')))
  assert.deepEqual(c.asks, [])
})

test('another conversation in the same terminal is another chat', async (t) => {
  const c = await open(t)
  const joins = () => c.told.flatMap((said) => (said.do === 'chat.join' ? [said.session] : []))
  await c.say('first')
  await c.turned()
  await c.say('/clear')
  await c.until(() => joins().length === 2)
  await c.say('second')
  const second = await c.turned()
  assert.deepEqual(second.slice(0, 3), ['working', 'join', 'idle'])
  await c.say('/resume')
  if (real) {
    await c.until(() => c.shows('Resume'))
    await sleep(1000)
    c.type('\r')
  }
  await c.until(() => joins().length === 3)
  assert.equal(new Set(joins()).size, 3)
  // Only the one that was resumed has a beginning that was never told.
  const lost = c.told.flatMap((said) => (said.do === 'chat.join' ? [said.lost] : []))
  assert.deepEqual(lost, [undefined, undefined, true])
  await c.say('third')
  assert.equal(spoken(await c.turned()), 'person third,agent You said: third')
})

test('with mods switched off Claude Code runs as ever, and no chat is told', async (t) => {
  const c = await open(t, { mods: false })
  await c.until(() => c.shows('Claude Code v'))
  if (real) await sleep(1500)
  await c.say('hello')
  await c.until(() => c.shows('You said: hello'))
  assert.deepEqual(c.told, [])
})

test('nothing is loaded or told in a folder before it is trusted', async (t) => {
  const c = await open(t, { trusted: false })
  await c.until(() => c.shows('trust'))
  await sleep(1000)
  assert.deepEqual(c.told, [])
  // The real one offers to leave first.
  if (real) c.type('\u001b[B')
  await sleep(real ? 500 : 0)
  c.type('\r')
  await c.until(() => c.heard().includes('idle'))
  if (real) await sleep(1500)
  await c.say('hello')
  assert.ok((await c.turned()).includes('agent You said: hello'))
})

test('a bridge that is gone is not started again, and Claude Code goes on', async (t) => {
  const c = await open(t)
  c.hangUp()
  await sleep(500)
  for (const text of ['one', 'two']) {
    await c.say(text)
    await c.until(() => c.shows('You said: ' + text))
  }
  assert.deepEqual(c.heard(), ['join', 'idle'])
  if (real) return
  // A bridge whose pipe takes no more is closed, so that the host hears that nothing follows.
  const deaf = await open(t, { deaf: 2 })
  await deaf.say('three')
  await deaf.until(() => deaf.shows('You said: three'))
  await deaf.until(() => deaf.left())
  assert.equal(String(deaf.heard().slice(0, 2)), 'join,idle')
})

test('what the agent says in a way nobody knows is a note', { skip: !!real }, async (t) => {
  const long = { 'do-long': [{ text: 'x'.repeat(70_000) }] }
  const c = await open(t, { scripts: long })
  await c.say('do-odd')
  assert.equal(
    spoken(await c.turned()),
    `person do-odd,note Something this version cannot show.,${finished}`
  )
  // Cut where it is made, long before it could fill a pipe.
  await c.say('do-long')
  await c.turned()
  const entry = c.told.findLast((m) => m.do === 'chat.entry') as { text: string; cut?: boolean }
  assert.deepEqual([entry.text.length, entry.cut], [16_000, true])
  await c.say('do-fail')
  assert.ok((await c.turned()).includes('ended failed'))
})

// As it was before there was a chat. The settings come in a variable, which every login shell
// knows.
const hooksBefore = 'SessionStart,UserPromptSubmit,PreToolUse,Stop,StopFailure,SessionEnd'
const hooksOf = (argv: string[]) => JSON.parse(argv[1].replace('NODIA_CLAUDE_SETTINGS=', '')).hooks
const before = ({ argv }: { argv: string[] }) => {
  assert.deepEqual(argv.slice(3), ['-lc', 'exec claude --settings "$NODIA_CLAUDE_SETTINGS"'])
  assert.equal(String(Object.keys(hooksOf(argv))), hooksBefore)
}

test(
  'a claude that cannot have the mod is started exactly as before',
  { skip: !!real },
  async (t) => {
    // Older than the first that knows the flag, one whose version nobody can read, and one whose
    // organisation allows no mod from a folder: each would stop at the flag, or might.
    for (const [fake, why] of [
      [{ version: '2.1.338' }, 'old'],
      [{ version: 'nonsense' }, 'off'],
      [{ sideload: false }, 'off']
    ] as const) {
      const c = await open(t, fake)
      assert.deepEqual(c.start, { chat: { why } })
      before(c)
      await c.until(() => c.shows('Claude Code v'))
      await c.say('hello')
      await c.until(() => c.shows('You said: hello'))
      assert.deepEqual(c.told, [])
    }
    // A wrapper that never answers is ended when the time is up, with all that it started.
    const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
    t.after(() => sweep(home))
    const env = { HOME: home, ...fakeClaude(home) }
    const [dir, claude] = [join(home, 'runtime'), join(home, 'bin', 'claude')]
    const nap = `sleep 60.${process.pid}`
    t.after(() => spawnSync('pkill', ['-f', nap]))
    const naps = () => spawnSync('pgrep', ['-f', nap], { encoding: 'utf8' }).stdout.trim()
    const start = (ms?: number) => claudeStart(env.SHELL, program, dir, home, env, ms)
    writeFileSync(claude, `#!/bin/sh\necho '2.1.358 (Claude Code)'\n${nap}\n`)
    let began = Date.now()
    assert.deepEqual(await start(700), { chat: { why: 'off' } })
    assert.ok(Date.now() - began >= 650, `${Date.now() - began} ms`)
    assert.equal(naps(), '')
    // An older one is known as soon as it has said its version. What it still does is not waited
    // for and keeps nothing alive here, and it is ended all the same when the time is up.
    writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && echo 2.1.100 || exec ${nap}\n`)
    const held = () =>
      process
        .getActiveResourcesInfo()
        .filter((kind) => /^(Timeout|ProcessWrap|PipeWrap)$/.test(kind))
    // Once the one before is quite gone.
    await sleep(300)
    const idle = held()
    began = Date.now()
    assert.deepEqual(await start(700), { chat: { why: 'old' } })
    assert.deepEqual(held(), idle)
    assert.ok(Date.now() - began < 500, `${Date.now() - began} ms`)
    await eventually(() => naps() !== '')
    await eventually(() => naps() === '')
    assert.ok(Date.now() - began >= 650, `${Date.now() - began} ms`)
    // A wrapper may take longer than Claude Code itself, a second and more each time it is asked.
    const slow = `#!/bin/sh\nsleep 1.2\n[ "$1" = --version ] && echo '2.1.358 (Claude Code)'\ntrue\n`
    writeFileSync(claude, slow)
    assert.deepEqual((await start()).chat, {})
  }
)

test('the chat is planned from the version, and no hook asks where nobody is asked', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
  t.after(() => sweep(home))
  const started = (version: string, more: object = {}) =>
    claudeStart(fakeClaude(home, { version }).SHELL, program, join(home, 'runtime'), home, {
      HOME: home,
      ...fakeClaude(home, { version }),
      ...more
    })
  for (const version of ['2.1.338', '2.0.999', '1.9.400', '2.1.9'])
    assert.deepEqual(await started(version), { chat: { why: 'old' } }, version)
  for (const version of ['2.1.339', '2.1.1000', '2.2.0', '3.0.1'])
    assert.deepEqual((await started(version)).chat, {}, version)
  const shell = join(home, 'bin', 'sh')
  const asking = await started('2.1.358')
  const argv = claudeArgv(shell, program, asking)
  const flags = '--settings "$NODIA_CLAUDE_SETTINGS" --plugin-dir "$NODIA_CLAUDE_MOD"'
  const rest = ['NODIA_CLAUDE_MOD=' + asking.mod, shell, '-lc', 'exec claude ' + flags]
  assert.deepEqual(argv.slice(2), rest)
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(program)} ask`
  const asks = [{ hooks: [{ type: 'command', command, timeout: 630 }] }]
  assert.deepEqual(hooksOf(argv).PermissionRequest, asks)
  // Claude Code would ask again where its person had said that it must not.
  const skipped = 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS'
  const unasked = await started('2.1.358', { [skipped]: '1' })
  assert.deepEqual(unasked, { chat: {}, mod: asking.mod, asks: false })
  assert.equal(String(Object.keys(hooksOf(claudeArgv(shell, program, unasked)))), hooksBefore)
  // Set to nothing, it is not set.
  assert.equal((await started('2.1.358', { [skipped]: '' })).asks, true)

  // A profile that prints half a line, ends at the first command that fails, and has a function of
  // that name, which `exec claude` does not start either.
  const own = join(home, 'bin', 'own')
  const profile = "printf title\nset -e\nclaude() { return 1; }\n"
  writeFileSync(own, `#!/bin/sh\n${profile}eval "$2"\n`, { mode: 0o755 })
  const usual = { HOME: home, ...fakeClaude(home) }
  assert.deepEqual((await claudeStart(own, program, join(home, 'runtime'), home, usual)).chat, {})

  // Asked in the project's folder, where a version manager may choose another one. And answered
  // when the answer is there: a login profile may leave something running. That is not ours to
  // end, and a shell that is started later would not start it again.
  const project = join(home, 'project')
  mkdirSync(project)
  writeFileSync(join(project, 'pinned'), '')
  const nap = `sleep 61.${process.pid}`
  t.after(() => spawnSync('pkill', ['-f', nap]))
  const env = { HOME: home, ...fakeClaude(home) }
  const pinned = `#!/bin/sh\n${nap} &\n[ -e pinned ] && echo 2.1.100 || echo 2.1.358\n`
  writeFileSync(join(home, 'bin', 'claude'), pinned)
  const began = Date.now()
  const dir = join(home, 'runtime')
  assert.deepEqual(await claudeStart(shell, program, dir, project, env), { chat: { why: 'old' } })
  assert.deepEqual((await claudeStart(shell, program, dir, home, env)).chat, {})
  assert.ok(Date.now() - began < 1500, `${Date.now() - began} ms`)
  // One for each time that `claude` was asked, twice in each start, and all of them still there.
  await sleep(400)
  const left = spawnSync('pgrep', ['-f', nap], { encoding: 'utf8' }).stdout.trim().split('\n')
  assert.equal(left.length, 4, String(left))
})

test('the mod is written once, whole and private, and never where the code is', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
  t.after(() => sweep(home))
  const env = { HOME: home, ...fakeClaude(home) }
  const dir = join(home, 'runtime')
  const { mod } = await claudeStart(env.SHELL, program, dir, home, env)
  assert.match(mod!, new RegExp(`^${dir}/mods/[0-9a-f]{16}$`))
  const files = readdirSync(mod!, { recursive: true, withFileTypes: true })
  const modes = files.map(
    (file) =>
      `${file.name} ${(statSync(join(file.parentPath, file.name)).mode & 0o777).toString(8)}`
  )
  const whole =
    '.claude-plugin 700,bridge.js 600,hooks 700,hooks.json 600,plugin.json 600,register.js 600'
  assert.equal(String(modes.sort()), whole)
  const source = join(process.env.NODIA_ROOT!, 'src/access/runtime/chat/claude-mod')
  for (const file of ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.js'])
    assert.equal(readFileSync(join(mod!, file), 'utf8'), readFileSync(join(source, file), 'utf8'))
  // A session may be running on it, and Claude Code loads a mod again whenever a file of it
  // changes.
  const types = join(mod!, '.claude-plugin', 'types')
  mkdirSync(types)
  const stamp = () =>
    files.map((file) => statSync(join(file.parentPath, file.name), { bigint: true }).mtimeNs)
  const written = stamp()
  await sleep(20)
  assert.equal((await claudeStart(env.SHELL, program, dir, home, env)).mod, mod)
  assert.deepEqual(stamp(), written)
  assert.ok(existsSync(types))
  assert.deepEqual(readdirSync(join(dir, 'mods')), [basename(mod!)])
  // Another runtime is another mod, beside the one that is in use.
  assert.notEqual((await claudeStart(env.SHELL, program + '.next', dir, home, env)).mod, mod)
  assert.deepEqual(readdirSync(join(source, 'hooks')).sort(), ['hooks.json', 'register.js'])

  // A disk that is full before the last file: no folder of that name, nothing left, and no chat.
  const write = fs.writeFileSync
  const mended = () => ((fs.writeFileSync = write), syncBuiltinESMExports())
  fs.writeFileSync = ((file, ...rest) => {
    if (String(file).endsWith('register.js')) throw new Error('ENOSPC')
    return write(file, ...rest)
  }) as typeof write
  syncBuiltinESMExports()
  t.after(mended)
  const full = join(home, 'full')
  assert.deepEqual(await claudeStart(env.SHELL, program, full, home, env), { chat: { why: 'off' } })
  assert.deepEqual(readdirSync(join(full, 'mods')), [])
  // An older Claude Code is still said to be one.
  const older = { HOME: home, ...fakeClaude(join(home, 'older'), { version: '2.1.100' }) }
  assert.deepEqual(await claudeStart(older.SHELL, program, full, home, older), {
    chat: { why: 'old' }
  })
  mended()
  const then = await claudeStart(env.SHELL, program, full, home, env)
  assert.equal(then.mod, join(full, 'mods', basename(mod!)))
})

test('a row that is too large still says whose it is and which call it ends', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
  t.after(() => sweep(home))
  const env = { HOME: home, ...fakeClaude(home) }
  const { mod } = await claudeStart(env.SHELL, program, join(home, 'runtime'), home, env)
  const raise = await modsIn([mod!])
  const sent: string[] = []
  const $ = {
    session: { id: async () => 's' },
    process: {
      open: async () => ({ token: 't' }),
      send: async ({ text }: { text: string }) => void sent.push(text),
      read: () => new Promise<never>(() => {})
    }
  }
  await raise('session.start', $, {}, (e) => e)
  await sleep(10)
  const much = Array.from({ length: 40 }, () => 'x'.repeat(60_000))
  const large = async (door: string, content: object[], more: object = {}) => {
    const message = { type: 'user', content }
    const origin = { kind: 'composer' }
    await raise('session.append', $, { door, message, origin, uuid: 'u1', ...more }, (e) => e)
    const line = sent.at(-1)!
    return told(JSON.parse(line), { swaps: 0, queued: [] }).map(({ do: _do, ...rest }) => rest)
  }
  const result = { type: 'tool_result', tool_use_id: 't1', content: much, is_error: true }
  const failed = { key: 't1', kind: 'tool', state: 'failed', output: '', cut: true }
  assert.deepEqual(await large('tool-result', [result]), [failed])
  assert.ok(sent.at(-1)!.length < 1000)
  const texts = much.map((text) => ({ type: 'text', text }))
  const notes = await large('prompt', texts)
  assert.equal(notes.length, 40)
  assert.partialDeepStrictEqual(notes[0], { key: 'u1:0', kind: 'note' })
  // A helper's, and a machine's.
  assert.deepEqual(await large('response', texts, { agentId: 'a1' }), [])
  assert.deepEqual(await large('prompt', texts, { origin: { kind: 'task-notification' } }), [])
})

test('the mod passes every event on at once and unchanged, whatever its bridge does', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'nodia-claude-'))
  t.after(() => sweep(home))
  const env = { HOME: home, ...fakeClaude(home) }
  const never = new Promise<never>(() => {})
  const soon = <T>(task: Promise<T>) =>
    Promise.race([task, sleep(2000).then(() => assert.fail('The mod made Claude Code wait'))])
  // A bridge that takes nothing and says nothing: whatever is written to it never arrives.
  const { mod } = await claudeStart(env.SHELL, program + '.slow', join(home, 'runtime'), home, env)
  const raise = await modsIn([mod!])
  const sent: string[] = []
  let opened = 0
  const $ = {
    session: { id: async () => 's' },
    process: {
      open: async () => ({ token: String(++opened) }),
      send: ({ text }: { text: string }) => (sent.push(text), never),
      read: () => never
    }
  }
  const said = { type: 'assistant', content: [{ type: 'text', text: 'Hello' }] }
  const events: [string, object][] = [
    ['session.start', { cwd: '/', surface: 'terminal' }],
    ['session.append', { message: said, door: 'response', origin: {}, uuid: 'u1' }],
    ['session.state', { status: 'busy' }],
    ['turn.start', { text: 'Hi', turnId: 't1' }],
    ['turn.complete', { turnId: 't1', reason: 'answer' }],
    ['session.load', { messages: [] }],
    ['session.start', { cwd: '/', surface: 'terminal' }]
  ]
  for (const [event, e] of events) {
    const passed = await soon(raise(event, $, e, (got) => ({ id: 's', got })))
    assert.deepEqual(passed, { id: 's', got: e })
  }
  assert.equal(opened, 1)
  assert.deepEqual(
    sent.map((line) => JSON.parse(line).is),
    ['start', 'row', 'state', 'turn', 'ended', 'load']
  )
})
