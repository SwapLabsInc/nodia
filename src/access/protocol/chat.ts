import { z } from 'zod'

// The conversation of a running agent, as a second view of the session that its terminal shows.
//
// Reading is pull only. `chat.changed` says that there is something new and never what, so the first
// load, live updates and coming back after a lost connection are one and the same call.

export const chatLimits = {
  // One reply.
  page: 50,
  pageBytes: 96 * 1024,
  // What one entry, request or message may say.
  text: 16_000,
  title: 200,
  message: 8_000,
  note: 500,
  detail: { input: 16_000, output: 32_000 },
  // What the workspace keeps of one conversation, in memory only.
  entries: 400,
  keptText: 1024 * 1024,
  keptDetail: 1024 * 1024,
  // A request that nobody answers from the phone is left to the computer.
  askMs: 10 * 60_000,
  // How long the agent may take to confirm a message, a stop or an answer.
  confirmMs: 10_000,
  // At least this long between two `chat.changed` to one phone.
  changedMs: 250
} as const

// Whatever could hide, reorder or fake what a person reads: control characters, line and paragraph
// separators, direction marks and overrides, zero-width characters, tags and halves of pairs. The
// joiners inside emoji and some scripts stay.
const hiding =
  '(?![\\n\\t])[\\p{Cc}\\p{Zl}\\p{Zp}\\p{Cs}\\u00ad\\u061c\\u180e\\u200b\\u200e\\u200f\\u202a-\\u202e' +
  '\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb\\u{e0000}-\\u{e007f}]'
const hidden = new RegExp(hiding, 'gu')
const none = new RegExp(`^(?:(?!${hiding})[\\s\\S])*$`, 'u')
// Text that a person can take for what it is. What would hide is written out and nothing is left out:
// a command that somebody is asked to approve must never look like another one.
export const legible = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(hidden, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)

// Colours and movements of a terminal, which mean nothing to a reader. Only for what a program printed,
// before `legible`. Never for anything a person decides about, or for what was run: a shell reads on
// where a terminal sees an order.
export const uncoloured = (text: string) => text.replace(/\u001b\[[0-9;:?]*[A-Za-z]/g, '')

// At most `max` characters, never ending in half a pair. Says whether something is missing.
export function clipped(text: string, max: number): { text: string; cut?: true } {
  if (text.length <= max) return { text }
  const end = /[\ud800-\udbff]/.test(text[max - 1]) ? max - 1 : max
  return { text: text.slice(0, end), cut: true }
}

const prose = (max: number) => z.string().max(max).regex(none)
const line = (max: number) => prose(max).regex(/^[^\n]*$/)
const hex16 = '[a-f0-9]{16}'
const time = z.number().int().positive()
const count = z.number().int().nonnegative()
const terminal = {
  terminal: z.string().regex(new RegExp(`^tm-${hex16}$`)),
  life: z.string().regex(new RegExp(`^lf-${hex16}$`))
}
// One conversation. Clearing, resuming or rewinding it in the terminal makes another one.
export const chatId = z.string().regex(new RegExp(`^ch-${hex16}$`))
export const askId = z.string().regex(new RegExp(`^as-${hex16}$`))
export const sendId = z.string().regex(new RegExp(`^${hex16}$`))
// A turn of the agent, named by the workspace. Only compared, never shown.
const turnId = z.string().regex(/^[\w-]{1,64}$/)

// Replies are open objects and their words have a fallback, so that a later workspace can say more
// than this app knows. An app never guesses: what it does not know is a `note`, or no chat.
export const entry = z.object({
  // Its place in the conversation. Never changes and is never used twice.
  entry: z.number().int().positive(),
  // When it last changed. A tool call changes when it ends.
  revision: z.number().int().positive(),
  at: time,
  kind: z.enum(['person', 'agent', 'tool', 'note']).catch('note'),
  text: prose(chatLimits.text),
  cut: z.boolean().optional(),
  // Of a tool call: its name, one line about it, how it went, and whether `chat.detail` has more.
  name: line(80).optional(),
  title: line(chatLimits.title).optional(),
  state: z.enum(['running', 'done', 'failed', 'refused']).optional().catch(undefined),
  detail: z.boolean().optional()
})
export type Entry = z.infer<typeof entry>

export const question = z.object({
  text: prose(1_000),
  header: line(80).optional(),
  // Several options at once.
  multi: z.boolean(),
  options: z
    .array(z.object({ label: prose(200), description: prose(1_000).optional() }))
    .min(1)
    .max(8)
})
export type Question = z.infer<typeof question>

// The agent waits for a person. The terminal shows the same request, and the first answer counts.
export const ask = z.object({
  ask: askId,
  kind: z.enum(['permission', 'question', 'plan']),
  // What would be used, one line about it, and all of what would be done with it.
  tool: line(80),
  title: line(chatLimits.title),
  body: prose(chatLimits.text),
  cut: z.boolean().optional(),
  questions: z.array(question).min(1).max(4).optional(),
  since: time,
  // False when a phone may not decide this. A request that is not shown whole never can be, and
  // neither can a permission or a plan with nothing in it.
  answerable: z.boolean(),
  reason: z.enum(['too_long', 'helper', 'terminal_only']).optional().catch(undefined)
})
export type Ask = z.infer<typeof ask>

export const chatStatus = z.enum(['starting', 'idle', 'working', 'waiting', 'ended', 'none'])
export type ChatStatus = z.infer<typeof chatStatus>
// Why there is no chat, or why it stopped following: the agent is too old, its extensions are off,
// its folder is not trusted yet, the terminal is from before the chat, it is no agent that has one, or
// what reported it is gone.
export const chatWhy = z.enum(['old', 'off', 'trust', 'before_update', 'agent', 'stopped'])
export type ChatWhy = z.infer<typeof chatWhy>

export const chatPage = z.object({
  v: z.literal(1),
  // Missing as long as there has been no conversation.
  chat: chatId.optional(),
  // Everything up to here is known after this reply. A page of older entries (`before`) leaves out
  // whatever else changed, so its revision is not to be remembered.
  revision: count,
  // More entries changed than fit. Ask again with this revision.
  more: z.boolean().optional(),
  status: chatStatus.catch('none'),
  why: chatWhy.optional().catch(undefined),
  // The turn that `chat.stop` ends.
  turn: turnId.optional(),
  // Somebody stopped the agent at the computer. It takes nothing from a phone until somebody types
  // there again.
  halted: z.boolean().optional(),
  ask: ask.optional(),
  // The one message that waits for the agent to finish.
  waiting: z.object({ send: sendId, text: prose(chatLimits.message), at: time }).optional(),
  // In the order of the conversation.
  entries: z.array(entry).max(chatLimits.page),
  // Whether there are entries before the first one of a first load or of a page of older ones.
  earlier: z.boolean(),
  // Whether the beginning is gone, or was never seen here.
  lost: z.boolean(),
  leaseUntil: time
})
export type ChatPage = z.infer<typeof chatPage>

const chat = { ...terminal, chat: chatId }
const allowed = ['attach', 'owner'] as const
const done = z.object({})
export const chatMethods = {
  // Also subscribes this connection to `chat.changed`, until `chat.leave` or until its access ends.
  // Without `chat`, or with one that is over, it is a first load: the newest page of what there is.
  // `after` asks for what changed since that revision, `before` for entries older than that one.
  'chat.read': {
    caller: allowed,
    params: z
      .strictObject({
        ...terminal,
        v: z.literal(1),
        chat: chatId.optional(),
        after: count.optional(),
        before: z.number().int().positive().optional()
      })
      .refine((p) => p.after === undefined || p.before === undefined),
    result: chatPage
  },
  // What a tool was given and what it said. Sent only when a person opens that entry.
  'chat.detail': {
    caller: allowed,
    params: z.strictObject({ ...chat, entry: z.number().int().positive() }),
    result: z.object({
      input: prose(chatLimits.detail.input).optional(),
      output: prose(chatLimits.detail.output).optional(),
      cut: z.boolean().optional()
    })
  },
  // Plain text only. A first `/` or `!` is refused: those are for the terminal. Repeating a `send`
  // after a lost reply is safe, and says what became of the first. A second message while one waits is
  // refused with `limit`. One that waits is withdrawn when the phone that sent it loses its access.
  'chat.send': {
    caller: allowed,
    params: z.strictObject({
      ...chat,
      send: sendId,
      text: prose(chatLimits.message)
        .regex(/\S/)
        .regex(/^(?!\s*[/!])/)
    }),
    result: z.object({ state: z.enum(['started', 'waiting']), duplicate: z.boolean() })
  },
  // Takes back a message that still waits. `not_found` as soon as the agent has it, confirmed or not:
  // whoever gets a text back sends it again.
  'chat.unsend': {
    caller: allowed,
    params: z.strictObject({ ...chat, send: sendId }),
    result: z.object({ text: prose(chatLimits.message) })
  },
  // Once, and for this request alone. `conflict` when somebody has answered it already.
  'chat.answer': {
    caller: allowed,
    params: z.strictObject({
      ...chat,
      ask: askId,
      answer: z.discriminatedUnion('is', [
        z.strictObject({ is: z.literal('allow') }),
        z.strictObject({ is: z.literal('deny'), note: prose(chatLimits.note).optional() }),
        // For each question the numbers of the chosen options, from 0.
        z.strictObject({
          is: z.literal('choose'),
          choices: z
            .array(z.array(z.number().int().min(0).max(7)).min(1).max(8))
            .min(1)
            .max(4)
        })
      ])
    }),
    result: done
  },
  // Ends this turn and no later one. A message that was waiting for its end is taken back and is the
  // reply: whoever stops the agent does not mean to start it again. One that the agent has already is
  // not taken back, and is stopped too if it still begins.
  'chat.stop': {
    caller: allowed,
    params: z.strictObject({ ...chat, turn: turnId }),
    result: z.object({ text: prose(chatLimits.message).optional() })
  },
  'chat.leave': { caller: allowed, params: z.strictObject(terminal), result: done }
} as const
export type ChatAnswer = z.infer<(typeof chatMethods)['chat.answer']['params']>['answer']

export const chatChanged = z.strictObject({ event: z.literal('chat.changed'), ...terminal })
// A phone that loses its access to a terminal and stays connected gets `terminal.detached` for each chat
// it follows, as for a terminal it shows.
