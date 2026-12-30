import type { Ask, ChatPage, Entry } from '../../src/access/protocol/chat'

// One reply of `chat.read` for each state that the app has to show. The tests of the app answer with
// these, and the tests of the workspace check that it can produce every one of them.
const at = Date.UTC(2026, 11, 30, 9, 41)
const chat = 'ch-0123456789abcdef'
let made = 0
const entry = (kind: Entry['kind'], text: string, more: Partial<Entry> = {}): Entry => {
  made++
  return { entry: made, revision: made, at: at + made * 1000, kind, text, ...more }
}
export const talk: Entry[] = [
  entry('person', 'The login page fails after an hour. Can you find out why?'),
  entry('agent', "I'll look at how the session is renewed.\n\n- `src/session.ts` sets the expiry"),
  entry('tool', '', { name: 'Bash', title: 'Run the session tests', state: 'done', detail: true }),
  entry('tool', '', { name: 'Edit', title: 'src/session.ts', state: 'refused', detail: true }),
  entry(
    'agent',
    'The cookie is renewed **before** the check. Fixed like this:\n\n```ts\nrenew()\n```'
  ),
  entry('note', 'Something this version cannot show.')
]
const page = (over: Partial<ChatPage> = {}): ChatPage => ({
  v: 1,
  chat,
  revision: made,
  status: 'idle',
  entries: talk,
  earlier: false,
  lost: false,
  leaseUntil: at + 300_000,
  ...over
})
const ask = (over: Partial<Ask>): Ask => ({
  ask: 'as-0123456789abcdef',
  kind: 'permission',
  tool: 'Bash',
  title: 'Remove the build folder',
  body: 'rm -rf dist && pnpm build',
  since: at,
  answerable: true,
  ...over
})
const waiting = (over: Partial<Ask>) => page({ status: 'waiting', turn: 't1', ask: ask(over) })
const nothing = (why: ChatPage['why']): ChatPage =>
  page({ chat: undefined, revision: 0, status: 'none', why, entries: [] })

export const pages = {
  starting: page({ chat: undefined, revision: 0, status: 'starting', entries: [] }),
  empty: page({ revision: 0, entries: [] }),
  idle: page(),
  working: page({ status: 'working', turn: 't1' }),
  queued: page({
    status: 'working',
    turn: 't1',
    waiting: { send: '00112233445566aa', text: 'And add a test for it.', at }
  }),
  permission: waiting({}),
  // The end is missing, so nobody can know what they would allow.
  tooLong: waiting({
    body: 'echo '.repeat(3_000),
    cut: true,
    answerable: false,
    reason: 'too_long'
  }),
  helper: waiting({ answerable: false, reason: 'helper' }),
  question: waiting({
    kind: 'question',
    tool: 'AskUserQuestion',
    title: 'Which database?',
    body: '',
    questions: [
      {
        text: 'Which database should the tests use?',
        header: 'Database',
        multi: false,
        options: [
          { label: 'SQLite', description: 'Nothing to start' },
          { label: 'Postgres', description: 'As in production' }
        ]
      }
    ]
  }),
  plan: waiting({
    kind: 'plan',
    tool: 'ExitPlanMode',
    title: 'Plan',
    body: '1. Move the renewal after the check\n2. Add a test that waits an hour'
  }),
  halted: page({ halted: true }),
  lost: page({ lost: true, earlier: true }),
  stopped: page({ why: 'stopped' }),
  ended: page({ status: 'ended' }),
  old: nothing('old'),
  off: nothing('off'),
  trust: nothing('trust'),
  beforeUpdate: nothing('before_update'),
  agent: nothing('agent')
} satisfies Record<string, ChatPage>
