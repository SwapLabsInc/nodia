import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// A stand-in for Claude Code: a program named `claude` that reads `--settings` and `--plugin-dir`
// as the real one does, loads the real mod from that folder with a small `$`, lets it start the
// real bridge, runs the real hooks of the settings, and plays an agent from a script. What it does,
// and in which order, is what Claude Code 2.1.358 was seen to do: `claude-contract.test.ts` holds
// both to the same course of events.
//
// In its terminal: text and Enter is a prompt, Esc stops a turn or refuses a request, Enter allows
// a request, `/clear` and `/resume` swap the conversation, and ← on an empty prompt is the agent
// view, where text and Enter starts a session in the background. From then on such a session has
// the screen, also after Esc, and this process only passes the keys on. `/fork` starts a session in
// the background too, and stays.

// What the agent does in a turn, one after the other.
export type Step =
  | { text: string }
  // A block as it is: thinking, or one that nobody knows.
  | { block: object }
  // Asks for permission first, unless it is `free` as a command that changes nothing is.
  | { tool: string; input: any; free?: boolean }
  // Several calls in one message.
  | { all: { tool: string; input: any }[] }
  | { wait: number }
  // A helper agent that does these.
  | { helper: Step[] }
  | { fail: 'error' | 'refusal' }

export type Fake = {
  // What `--version` prints. Older than 2.1.339 knows no `--plugin-dir`.
  version?: string
  // False: mods are switched off, as an organisation can do.
  mods?: boolean
  // False: asks first whether the folder is trusted, and loads nothing before.
  trusted?: boolean
  // False: an organisation allows no `--plugin-dir`, and Claude Code ends where it is given one.
  sideload?: boolean
  // More scripts, or other ones under the same word.
  scripts?: Record<string, Step[]>
  // A real Claude Code that is started in place of all this.
  program?: string
  // The bridge's pipe takes this many lines and then no more.
  deaf?: number
  // What a session in the background is started with.
  task?: string
  // `claude` is a wrapper, as on our own machines, and the stand-in is behind it.
  wrapped?: boolean
}

const pick = (...labels: string[]) => labels.map((label) => ({ label, description: label + '.' }))
const questions = [
  { question: 'Which colour?', header: 'Colour', multiSelect: false, options: pick('Red', 'Blue') },
  { question: 'Which sizes?', header: 'Size', multiSelect: true, options: pick('Small', 'Large') }
]
const touch: Step = { tool: 'Bash', input: { command: 'touch made', description: 'Make a file' } }
const more = { tool: 'Bash', input: { command: 'touch more', description: 'Make another' } }
const plan = { plan: '1. Move the renewal\n2. Add a test\n', planFilePath: '/plans/renewal.md' }
const finished: Step = { text: 'The command is finished.' }
// A prompt that holds one of these words gets that script. Any other prompt is said back.
export const scripts: Record<string, Step[]> = {
  'do-bash': [touch, finished],
  // Another Claude Code, started by a tool: it has this one's environment, and none of its flags.
  'do-nested': [
    {
      tool: 'Bash',
      input: { command: 'claude -p hello < /dev/null > nested', description: 'Ask' }
    },
    finished
  ],
  'do-ask': [{ tool: 'AskUserQuestion', input: { questions } }, finished],
  'do-plan': [{ tool: 'ExitPlanMode', input: plan }, finished],
  'do-slow': [{ wait: 30_000 }, finished],
  'do-wait': [{ wait: 1500 }, finished],
  'do-long': [
    { tool: 'Bash', input: { command: 'sleep 2', description: 'Rest' }, free: true },
    finished
  ],
  'do-twice': [touch, more, finished],
  'do-both': [{ all: [touch as typeof more, more] }, finished],
  'do-helper': [{ helper: [touch, finished] }, finished],
  'do-odd': [
    { block: { type: 'thinking', thinking: 'Nobody reads this.', signature: 's' } },
    { block: { type: 'hologram', data: 'x' } },
    finished
  ],
  'do-fail': [{ fail: 'error' }]
}

// A shell that takes a command as fish does: nothing is `$0` or `$1` in it, and `\${…}` is an
// error.
const strict = `#!/bin/sh
[ "$1" = -lc ] || exec /bin/sh "$@"
case "$2" in *'$'[0-9@*{]*) echo 'This shell knows no such parameter' >&2; exit 2;; esac
exec /bin/sh -c "$2"
`

// A wrapper that gives each new conversation a session of its own. `--plugin-dir` may take several
// values in it, so a word after that flag is one of them and no command.
const wrapper = `#!/bin/sh
several=; value=; command=
for word; do
  case "$word" in
    --plugin-dir) several=1 ;;
    --settings|--session-id) several=; value=1 ;;
    -*) several=; value= ;;
    *) if [ "$several$value" ]; then value=; else command=$word; break; fi ;;
  esac
done
case "$command" in
  plugin|mcp|update|doctor) exec claude-direct "$@" ;;
  *) exec claude-direct "$@" --session-id "$(cat /proc/sys/kernel/random/uuid)" ;;
esac
`

// Puts a `claude` where a terminal finds it, and returns what the workspace's environment needs for
// that. The shell beside it is no login shell: the profile of the machine that runs the tests may
// put another `claude`, with a real account, first on PATH.
export function fakeClaude(home: string, fake: Fake = {}): { PATH: string; SHELL: string } {
  const bin = join(home, 'bin')
  mkdirSync(bin, { recursive: true })
  const quoted = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"
  const standIn = [process.execPath, process.env.NODIA_TEST_FAKE_CLAUDE!].map(quoted).join(' ')
  const run = fake.program
    ? quoted(fake.program)
    : `env FAKE_CLAUDE=${quoted(JSON.stringify(fake))} ${standIn}`
  const direct = fake.wrapped ? 'claude-direct' : 'claude'
  writeFileSync(join(bin, direct), `#!/bin/sh\nexec ${run} "$@"\n`, { mode: 0o755 })
  if (fake.wrapped) writeFileSync(join(bin, 'claude'), wrapper, { mode: 0o755 })
  writeFileSync(join(bin, 'sh'), strict, { mode: 0o755 })
  return { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, SHELL: join(bin, 'sh') }
}

type Hook = ($: unknown, e: any, next: (e: any) => Promise<any>) => unknown
// The build would turn a plain `import()` into `require()`.
const load = new Function('file', 'return import(file)') as (file: string) => Promise<any>

// The hooks of the mods in these folders, as Claude Code loads them for `--plugin-dir`. What comes
// back raises an event: every hook of it in turn, and beneath them the engine's own part.
export async function modsIn(folders: string[]) {
  const hooks: { event: string; doors?: string[]; hook: Hook }[] = []
  for (const folder of folders) {
    const { modules } = JSON.parse(readFileSync(join(folder, 'hooks', 'hooks.json'), 'utf8'))
    for (const file of modules as string[]) {
      const mod = await load(pathToFileURL(join(folder, 'hooks', file)).href)
      mod.register((event: string, matcher: any, hook?: Hook) =>
        hooks.push(hook ? { event, doors: [matcher.door].flat(), hook } : { event, hook: matcher })
      )
    }
  }
  return async function raise<E extends object, R>(
    event: string,
    $: unknown,
    e: E,
    core: (e: E) => R | Promise<R>
  ): Promise<R> {
    const door = (e as { door?: string }).door!
    const heard = hooks.filter((h) => h.event === event && (h.doors?.includes(door) ?? true))
    const from = async (index: number, e: E): Promise<R> => {
      if (index === heard.length) return core(e)
      // A hook that fails is skipped, and the event goes on without it.
      try {
        const frozen = Object.freeze({ ...e })
        return (await heard[index].hook($, frozen, (next) => from(index + 1, next))) as R
      } catch {
        return from(index + 1, e)
      }
    }
    return from(0, e)
  }
}

const refusal =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it " +
  'was a file edit, the new_string was NOT written to the file). STOP what you are doing and ' +
  'wait for the user to tell you how to proceed.'
const unfinished =
  '[Tool call did not complete: the turn was ended to deliver the message that follows. ' +
  'Nothing refused it; re-run it if still needed.]'
const halt = 'the session was stopped and nobody has sent input since'
// How the agent is handed what was typed while it worked.
const handed = (text: string) =>
  `<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\n` +
  'This is how Claude Code surfaces messages the user sends mid-turn.\n</system-reminder>'

async function main() {
  const fake: Fake = JSON.parse(process.env.FAKE_CLAUDE ?? '{}')
  const version = fake.version ?? '2.1.358'
  const args = process.argv.slice(2)
  if (args.includes('--version')) return void console.log(`${version} (Claude Code)`)
  const valued = (flag: string) =>
    args.flatMap((arg, i) =>
      arg === flag ? [args[i + 1]] : arg.startsWith(flag + '=') ? [arg.slice(flag.length + 1)] : []
    )
  const [major, minor, patch] = version.split('.').map(Number)
  const old = major * 1e6 + minor * 1e3 + patch < 2_001_339
  // Unknown to an older one, and refused where an organisation allows no mods from a folder.
  if ((old || fake.sideload === false) && valued('--plugin-dir').length) {
    console.error(old ? "error: unknown option '--plugin-dir'" : 'error: --plugin-dir is disabled')
    process.exit(1)
  }
  if (args.includes('plugin')) {
    // A command, and no conversation: it knows no session.
    if (args.includes('--session-id')) {
      console.error("error: unknown option '--session-id'")
      process.exit(1)
    }
    return void console.log('No plugins installed.')
  }
  const settings = JSON.parse(valued('--settings')[0] ?? '{}')
  const all = { ...scripts, ...fake.scripts }
  const say = (line: string) => process.stdout.write(line + '\r\n')
  const children = new Set<ChildProcess>()
  let session: string = randomUUID()
  let previous = session
  let status = 'idle'
  let running: { id: string; stop: AbortController } | undefined
  let halted = false
  let dialog: ((yes: boolean) => void) | undefined
  let draft = ''
  let tools = 0
  let helpers = 0
  let sends = 0
  let view = false
  type Verdict = { behavior: string; message?: string; updatedInput?: any; at?: string }
  type Prompt = { text: string; origin: object; typed?: boolean; started?: (sent: object) => void }
  const waiting: Prompt[] = []

  // A hook of the settings: its command gets the event on standard input and may print an answer.
  function hooked(event: string, input: object = {}) {
    const command = settings.hooks?.[event]?.[0]?.hooks[0]?.command
    if (!command) return
    const child = spawn('/bin/sh', ['-c', 'exec ' + command], { stdio: ['pipe', 'pipe', 'ignore'] })
    children.add(child)
    let out = ''
    child.stdout.on('data', (data) => (out += data))
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ session_id: session, hook_event_name: event, ...input }))
    const printed = new Promise<any>((done) =>
      child.on('close', () => {
        children.delete(child)
        try {
          done(JSON.parse(out).hookSpecificOutput.decision)
        } catch {
          done(undefined)
        }
      })
    )
    return { child, printed }
  }

  type Pipe = { child: ChildProcess; pieces: object[]; wake?: () => void }
  const pipes = new Map<string, Pipe>()
  const $ = {
    session: { id: async () => session },
    process: {
      async open({ argv }: { argv: string[] }) {
        // Without a terminal of its own, as Claude Code starts it.
        const child = spawn(argv[0], argv.slice(1), {
          detached: true,
          stdio: ['pipe', 'pipe', 'ignore']
        })
        const pipe: Pipe = { child, pieces: [] }
        const got = (piece: object) => (pipe.pieces.push(piece), pipe.wake?.())
        children.add(child)
        child.stdin.on('error', () => {})
        child.stdout.setEncoding('utf8').on('data', (text) => got({ stream: 'stdout', text }))
        child.on('error', () => got({ exit: {} })).on('close', (code) => got({ exit: { code } }))
        const token = randomUUID()
        pipes.set(token, pipe)
        return { token, pid: child.pid }
      },
      async send({ token, text }: { token: string; text: string }) {
        const pipe = pipes.get(token)
        if (!pipe?.child.stdin?.writable) throw new Error('the child is gone')
        if (fake.deaf !== undefined && ++sends > fake.deaf) throw new Error('the pipe is full')
        pipe.child.stdin.write(text)
      },
      async close({ token }: { token: string }) {
        pipes.get(token)?.child.kill()
      },
      async read({ token }: { token: string }) {
        const pipe = pipes.get(token)!
        while (!pipe.pieces.length) await new Promise<void>((wake) => (pipe.wake = wake))
        return pipe.pieces.shift()
      }
    },
    prompt: {
      submit({ text, asUser }: { text: string; asUser?: boolean }) {
        if (text.startsWith('/'))
          return Promise.reject(new Error('a text beginning with / would run a command'))
        if (halted) return Promise.resolve({ drop: halt })
        say('Prompt from the nodia plugin')
        return new Promise((started) =>
          prompted({ text, origin: { kind: 'plugin', name: 'nodia', asUser }, started })
        )
      }
    },
    turn: {
      async abort({ turnId }: { turnId: string }) {
        if (running?.id !== turnId) throw new Error('no such turn is running')
        running.stop.abort()
      }
    }
  }

  process.stdin.setRawMode?.(true)
  process.stdin.setEncoding('utf8')
  // Nothing is loaded before the folder is trusted, and nothing at all with mods switched off.
  if (fake.trusted === false) {
    say('Is this a project you created or one you trust?')
    await new Promise<void>((yes) => {
      const typed = (text: string) =>
        text.includes('\r') && (process.stdin.off('data', typed), yes())
      process.stdin.on('data', typed)
    })
  }
  const raise = await modsIn(fake.mods === false || old ? [] : valued('--plugin-dir'))
  const row = (door: string, type: string, content: object[], origin: object, agentId?: string) =>
    raise(
      'session.append',
      $,
      { message: { type, role: type, content }, door, origin, uuid: randomUUID(), agentId },
      (e) => e
    )
  const words = (text: string) => [{ type: 'text', text }]
  function state(next: string) {
    if (next === status) return
    status = next
    void raise('session.state', $, { status }, (e) => e)
  }

  // The same request at the computer and through the hook, and whichever answers first.
  async function permitted(name: string, input: any, stop: AbortSignal, agentId?: string) {
    state('waiting')
    const asked = { permission_mode: 'default', tool_name: name, tool_input: input }
    const hook = hooked('PermissionRequest', {
      ...asked,
      ...(agentId ? { agent_id: agentId } : {})
    })
    // A helper agent's request is drawn only after its hook has returned.
    const first = agentId ? await hook?.printed : undefined
    const verdict: Verdict =
      first ??
      (await new Promise((done) => {
        say('Do you want to proceed?')
        const answers = Object.fromEntries(
          (input.questions ?? []).map((q: (typeof questions)[0]) => [
            q.question,
            q.options[0].label
          ])
        )
        dialog = (yes) =>
          done({
            behavior: yes ? 'allow' : 'deny',
            updatedInput: { ...input, answers },
            at: 'computer'
          })
        stop.addEventListener('abort', () => done({ behavior: 'stopped', at: 'computer' }))
        void hook?.printed.then((decision) => decision && done(decision))
      }))
    dialog = undefined
    // Whoever refuses or stops at the computer ends the hook. An answer of yes there leaves it be.
    if (verdict.behavior !== 'allow') hook?.child.kill('SIGTERM')
    // Refused or stopped there, the result comes first and only then does the agent work again.
    if (verdict.behavior === 'allow' || !verdict.at) state('busy')
    if (!verdict.at) {
      say(`${verdict.behavior === 'allow' ? 'Allowed' : 'Denied'} by PermissionRequest hook`)
      await row('hook-context', 'attachment', [], { kind: 'hook' })
    }
    return verdict
  }

  async function played(steps: Step[], stop: AbortSignal, agentId?: string): Promise<void> {
    const response = (block: object) => row('response', 'assistant', [block], {}, agentId)
    const result = (id: string, content: unknown, failed?: boolean) =>
      row(
        'tool-result',
        'user',
        [{ type: 'tool_result', tool_use_id: id, content, ...(failed ? { is_error: true } : {}) }],
        { kind: 'tool' },
        agentId
      )
    for (const step of steps) {
      if (stop.aborted) throw 'aborted'
      const id = 'toolu_' + ++tools
      if ('text' in step) {
        await response({ type: 'text', text: step.text })
        say('● ' + step.text)
      } else if ('block' in step) await response(step.block)
      else if ('fail' in step) throw step.fail
      else if ('wait' in step)
        await new Promise<void>((done, failed) => {
          const timer = setTimeout(done, step.wait)
          stop.addEventListener('abort', () => (clearTimeout(timer), failed('aborted')))
        })
      else if ('helper' in step) {
        await response({ type: 'tool_use', id, name: 'Agent', input: task })
        await result(id, words('The helper was started.'))
        void helped(step.helper)
      } else {
        // Called in one message or in several, each is asked for by itself, one after the other.
        const calls = 'all' in step ? step.all : [step]
        const ids = calls.map(() => 'toolu_' + ++tools)
        const uses = calls.map(({ tool, input }, n) => ({
          type: 'tool_use',
          id: ids[n],
          name: tool,
          input
        }))
        await row('response', 'assistant', uses, {}, agentId)
        for (const [n, call] of calls.entries()) {
          const { tool, input } = call
          await hooked('PreToolUse')?.printed
          const verdict: Verdict =
            'free' in call && call.free
              ? { behavior: 'allow' }
              : await permitted(tool, input, stop, agentId)
          if (verdict.behavior === 'allow') {
            const answers = Object.entries(verdict.updatedInput?.answers ?? {})
            const told = answers.map(([question, answer]) => `"${question}"="${answer}"`).join(', ')
            const out =
              tool === 'Bash' &&
              (await new Promise<string>((done) =>
                execFile('/bin/sh', ['-c', input.command], (_error, out) => done(out))
              ))
            const done =
              tool === 'AskUserQuestion'
                ? `Your questions have been answered: ${told}. You can now continue.`
                : out || `(${tool} completed with no output)`
            await result(ids[n], done)
          } else {
            const stopped = verdict.behavior === 'stopped'
            await result(ids[n], verdict.message ?? (stopped ? unfinished : refusal), true)
          }
          state('busy')
          if (verdict.behavior === 'stopped') throw 'aborted'
          // Refusing a request at the computer ends the turn, and it ends as one that was answered.
          if (verdict.behavior === 'deny' && verdict.at) throw 'answer'
          // What was typed meanwhile is handed to the agent with the result, in this same turn.
          for (const typed of waiting.filter((prompt) => !agentId && prompt.typed)) {
            waiting.splice(waiting.indexOf(typed), 1)
            await row('delivery', 'attachment', words(handed(typed.text)), typed.origin)
            await row('queue', 'user', words(typed.text), { kind: 'engine' })
          }
        }
      }
    }
  }

  // A helper works beside the main agent, also when that one's turn is over. When it is done, the
  // main agent is told with a prompt that nobody typed.
  const task = { description: 'Help', prompt: 'Do this for me.', subagent_type: 'general-purpose' }
  async function helped(steps: Step[]) {
    const helper = randomUUID().replaceAll('-', '').slice(0, 17)
    const turnId = randomUUID()
    helpers++
    await raise('turn.start', $, { text: task.prompt, turnId, agentId: helper }, (e) => e)
    await row('prompt', 'user', words(task.prompt), { kind: 'coordinator' }, helper)
    await played(steps, new AbortController().signal, helper).catch(() => {})
    await raise('turn.complete', $, { turnId, agentId: helper, reason: 'answer' }, (e) => e)
    helpers--
    if (!running) state('idle')
    const text = '<task-notification>\nA helper has finished.\n</task-notification>'
    prompted({ text, origin: { kind: 'task-notification' } })
  }

  async function turn({ text, origin, started }: Prompt, waited = false) {
    begun = true
    const stop = new AbortController()
    const turnId = randomUUID()
    running = { id: turnId, stop }
    // A prompt that waited for the turn before it is in the conversation before the agent works on
    // it.
    if (!waited) state('busy')
    await row('prompt', 'user', words(text), origin)
    state('busy')
    await row('attachment', 'user', words('<system-reminder>\nA day.\n</system-reminder>'), {})
    // Claude Code waits for these, so what they say arrives in the order in which it happened.
    await hooked('UserPromptSubmit')?.printed
    await raise('turn.start', $, { text, turnId }, (e) => e)
    started?.({ text, origin })
    const word = Object.keys(all).find((key) => text.includes(key))
    const steps = word ? all[word] : [{ text: 'You said: ' + text.trim().split('\n').at(-1) }]
    const reason = await played(steps, stop.signal).then(() => 'answer', String)
    if (reason === 'aborted') say('Interrupted')
    await raise('turn.complete', $, { turnId, reason, isAborted: reason === 'aborted' }, (e) => e)
    await hooked('Stop', { background_tasks: Array(helpers).fill({ type: 'subagent' }) })?.printed
    running = undefined
    // Idle after every turn, also when a prompt waits for it.
    if (!helpers) state('idle')
    const next = waiting.shift()
    if (next) void turn(next, true)
  }
  const prompted = (prompt: Prompt) => (running ? waiting.push(prompt) : void turn(prompt))

  // Claude Code runs sessions in the background: each another process on another terminal, with
  // everything that this one was started with, and a folder for its job. What is noted there says
  // where it came from. One that is only kept ready has no note yet.
  let screen: ChildProcess | undefined
  let begun = false
  function background(noted?: object, task?: string) {
    const quoted = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"
    const job = join(process.env.HOME ?? process.cwd(), 'jobs', randomUUID().slice(0, 8))
    mkdirSync(job, { recursive: true })
    if (noted) writeFileSync(join(job, 'state.json'), JSON.stringify({ template: 'bg', ...noted }))
    const env = {
      ...process.env,
      CLAUDE_JOB_DIR: job,
      FAKE_CLAUDE: JSON.stringify({ ...fake, task })
    }
    const command = 'exec ' + process.argv.map(quoted).join(' ')
    const child = spawn('script', ['-qfec', command, '/dev/null'], {
      env,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    children.add(child)
    child.stdout!.resume()
    return child
  }

  // `/clear` binds a new session, and `/resume` the one before.
  async function swapped(command: string) {
    const to = command === '/resume' ? { id: previous } : { messages: [] }
    state('busy')
    await raise('session.load', $, to, (e: { id?: string }) => {
      previous = session
      return { id: (session = e.id ?? randomUUID()) }
    })
    await row('command', 'user', words(`<command-name>${command}</command-name>`), {})
    say('Done: ' + command)
    state('idle')
  }

  function key(char: string) {
    if (char === '\u0003') return void bye()
    if (view || (char === '←' && !draft && !dialog)) {
      const text = draft
      if (char === '←') {
        view = true
        // A session in the background has the screen from here on, and one more is kept ready. A
        // conversation is moved there, and noted as that. Where there was none yet, nothing is.
        if (!screen) {
          screen = background(begun ? { movedFromSessionId: session } : { intent: '' })
          screen.stdout!.pipe(process.stdout)
          background()
        }
      } else if (char === '\u001b') view = false
      else if (char === '\r') draft = ''
      else if (char >= ' ') draft += char
      if (char === '\r' && text.trim()) {
        background({ intent: text }, text)
        say('1 working ' + text)
      }
    } else if (screen) screen.stdin!.write(char)
    else if (dialog) {
      if (char === '\r') dialog(true)
      else if (char === '\u001b') dialog(false)
    } else if (char === '\u001b') {
      if (!running) return
      // Stopped by its person: nothing is taken from a mod until they type again.
      halted = true
      for (const prompt of waiting.splice(0)) prompt.started?.({ drop: halt })
      running.stop.abort()
    } else if (char === '\r') {
      const text = draft
      draft = ''
      if (!text.trim()) return
      halted = false
      say('❯ ' + text)
      if (/^\/(clear|resume)$/.test(text)) void swapped(text)
      else if (text === '/fork') {
        background({ forkParentSessionId: session })
        say('session waiting for a prompt')
      } else {
        // Typed while the agent works, it is queued, and said to be.
        if (running) void row('queue', 'user', words(text), { kind: 'engine' })
        prompted({ text, origin: { kind: 'composer' }, typed: true })
      }
    } else if (char >= ' ') draft += char
  }
  function bye() {
    for (const child of children) child.kill('SIGTERM')
    process.exit(0)
  }

  await raise('session.start', $, { cwd: process.cwd(), surface: 'terminal' }, (e) => e)
  hooked('SessionStart')
  if (args.includes('-p')) {
    say('You said: ' + args.at(-1))
    return bye()
  }
  say(`Claude Code v${version} (a stand-in)`)
  process.stdin.on('data', (text: string) => [...text.replaceAll('\u001b[D', '←')].forEach(key))
  if (fake.task) prompted({ text: fake.task, origin: { kind: 'composer' } })
  process.stdin.on('end', bye)
  for (const signal of ['SIGHUP', 'SIGTERM'] as const) process.on(signal, bye)
}

if (basename(process.argv[1] ?? '') === 'claude.cjs') void main()
