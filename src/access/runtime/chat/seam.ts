import { z } from 'zod'
import { chatLimits, chatWhy, entry, question, sendId, type ChatAnswer } from '../../protocol/chat'

// What the processes of one terminal say to its host about the chat, over the host's own socket. The
// host keeps the conversation and knows nothing of any agent's formats. An adapter knows those and
// keeps nothing.
//
//   agent ── mod ── bridge ──┐
//                            ├── terminal host (journal) ── daemon ── phone
//   agent ── hook ── ask ────┘
//
// Anything that runs in the workspace as its user can speak here, as it could type into the terminal.
// So the host checks every message by these schemas, drops what does not fit, and believes no message
// about anything but its own terminal.

const short = z.string().min(1).max(200)

// An entry by the agent's own name for it. The same key again changes that entry. The host gives out
// the numbers and the revisions, and clips and cleans every text once more.
export const upsert = z.strictObject({
  do: z.literal('chat.entry'),
  key: short,
  kind: entry.shape.kind.unwrap(),
  text: z.string().max(chatLimits.text).optional(),
  cut: z.boolean().optional(),
  name: z.string().max(80).optional(),
  title: z.string().max(chatLimits.title).optional(),
  state: z.enum(['running', 'done', 'failed', 'refused']).optional(),
  input: z.string().max(chatLimits.detail.input).optional(),
  output: z.string().max(chatLimits.detail.output).optional()
})
export type Upsert = z.infer<typeof upsert>

// Adapter to host.
export const fromAdapter = z.discriminatedUnion('do', [
  // First on every connection. `session` is the agent's own name for the conversation. Another one than
  // before begins a new chat, the same one goes on with it. The newest connection counts: the one
  // before is told to leave.
  // `lost` when the conversation has a beginning that was never told here: a resume, a rewind or a
  // branch, and never a clear.
  z.strictObject({
    do: z.literal('chat.join'),
    session: short,
    lost: z.literal(true).optional()
  }),
  upsert,
  // `working` comes with the turn. `waiting` is the agent waiting for a person, wherever they answer.
  z.strictObject({
    do: z.literal('chat.state'),
    status: z.enum(['idle', 'working', 'waiting']),
    turn: z
      .string()
      .regex(/^[\w-]{1,64}$/)
      .optional()
  }),
  // How a turn ended. `aborted` without an order from here was somebody at the computer. `text` is
  // Nodia's own sentence about a failure, and never the agent's.
  z.strictObject({
    do: z.literal('chat.ended'),
    turn: z.string().max(64).optional(),
    how: z.enum(['done', 'aborted', 'failed']),
    text: z.string().max(200).optional()
  }),
  // From a bridge in a session that the agent runs in the background, taken without a join: the
  // conversation named `session`, as the agent names it, was moved there and is off the screen.
  z.strictObject({ do: z.literal('chat.left'), session: short }),
  // What became of a message. `halted`: the agent takes none until somebody types at the computer.
  z.strictObject({
    do: z.literal('chat.sent'),
    send: sendId,
    how: z.enum(['started', 'halted', 'refused'])
  })
])
export type FromAdapter = z.infer<typeof fromAdapter>

// Host to adapter. `submit` comes only while the agent is idle, one at a time.
export type ToAdapter =
  | { chat: 'submit'; send: string; text: string }
  | { chat: 'abort'; turn: string }
  | { chat: 'leave' }

// From the hook that waits for an answer, on a connection of its own. The host answers once, with
// `Settled`, and closing the connection withdraws the request.
export const request = z.strictObject({
  do: z.literal('chat.ask'),
  kind: z.enum(['permission', 'question', 'plan']),
  tool: z.string().max(80),
  title: z.string().max(chatLimits.title),
  body: z.string().max(chatLimits.text),
  cut: z.boolean().optional(),
  questions: z.array(question).min(1).max(4).optional()
})
export type Request = z.infer<typeof request>
// `none` is no opinion: the computer has answered, or nobody has. The hook then says nothing.
export type Settled = { answer: ChatAnswer | { is: 'none' } }

// What a terminal is started with, decided before it runs. Without `chat` its host has none.
export const chatPlan = z.strictObject({ why: chatWhy.optional() })
export type ChatPlan = z.infer<typeof chatPlan>
