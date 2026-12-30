import { basename, dirname } from 'node:path'
import { text } from 'node:stream/consumers'
import { z } from 'zod'
import { chatLimits, chatMethods, clipped, legible, question } from '../../protocol/chat'
import { dial } from '../../local/peer'
import { place } from './bridge'
import { described, line, loose, refusedOnPhone, words } from './rows'
import type { Request, Settled } from './seam'

// Claude Code's `PermissionRequest` hook: `runtime.cjs ask`. It runs inside the agent while the
// same request is open at the computer. So it never fails, prints one decision or nothing, and
// gives up by saying nothing: then the dialog at the computer is all there is.

// A question as Claude Code asks it. Anything more than this could not be shown on a phone.
const asked = z.strictObject({
  questions: z.array(
    z.strictObject({
      question: z.string(),
      header: z.string().optional(),
      multiSelect: z.boolean().optional(),
      options: z.array(z.strictObject({ label: z.string(), description: z.string().optional() }))
    })
  ),
  metadata: z.unknown().optional()
})
type Questions = z.infer<typeof asked>['questions']
type Asking = { request: Request; questions?: Questions }

function shown(questions: Questions): Request['questions'] {
  const all = questions.map((q) => ({
    text: legible(q.question),
    ...(q.header === undefined ? {} : { header: line(q.header, 80) }),
    multi: q.multiSelect === true,
    options: q.options.map((o) => ({
      label: legible(o.label),
      ...(o.description === undefined ? {} : { description: legible(o.description) })
    }))
  }))
  // An answer names its question and its options by their words, so no two may read alike.
  const alike = (said: string[]) => new Set(said).size !== said.length
  if (alike(all.map((q) => q.text)) || all.some((q) => alike(q.options.map((o) => o.label)))) return
  const fit = z.array(question).min(1).max(4).safeParse(all)
  return fit.success ? fit.data : undefined
}

// What the host is asked. `cut` is whatever a person would not see whole, and so cannot allow.
export function asking(tool: string, input: unknown): Asking {
  const kind: Request['kind'] =
    tool === 'AskUserQuestion' ? 'question' : tool === 'ExitPlanMode' ? 'plan' : 'permission'
  const { title, body } = described(tool, input)
  const name = line(tool, 80)
  const heading = kind === 'plan' ? 'Plan' : title
  const base = { do: 'chat.ask' as const, kind, tool: name, title: heading }
  const parsed = kind === 'question' ? asked.safeParse(input) : undefined
  const questions = parsed?.success ? shown(parsed.data.questions) : undefined
  if (parsed?.success && questions)
    return { request: { ...base, body: '', questions }, questions: parsed.data.questions }
  // Never an empty one: then the input itself is what there is to see.
  const whole = clipped(legible(body || JSON.stringify(input ?? {}, null, 2)), chatLimits.text)
  const cut =
    whole.cut ||
    name !== tool ||
    kind === 'question' ||
    (kind === 'plan' && words(loose(input).plan) === undefined)
  return { request: { ...base, body: whole.text, ...(cut ? { cut: true } : {}) } }
}

const answered = chatMethods['chat.answer'].params.shape.answer

// What Claude Code is told. Nothing for no opinion, and nothing for an answer that does not fit.
export function decision(asking: Asking, input: unknown, answer: unknown): object | undefined {
  const given = answered.safeParse(answer)
  if (!given.success) return
  if (given.data.is === 'deny') {
    const note = given.data.note
    return { behavior: 'deny', message: note ? `${refusedOnPhone}: ${note}` : `${refusedOnPhone}.` }
  }
  // Whatever the host says: what was not shown whole is not allowed from here.
  if (asking.request.cut) return
  // Once, and as it was asked: the input goes back unchanged, and no rule is added for a next time.
  if (given.data.is === 'allow')
    return asking.questions ? undefined : { behavior: 'allow', updatedInput: input }
  const { choices } = given.data
  if (!asking.questions || choices.length !== asking.questions.length) return
  const answers: Record<string, string> = {}
  for (const [index, q] of asking.questions.entries()) {
    const chosen = choices[index]
    const labels = chosen.map((option) => q.options[option]?.label)
    if (labels.includes(undefined as never) || new Set(chosen).size !== chosen.length) return
    if (!q.multiSelect && chosen.length !== 1) return
    answers[q.question] = labels.join(', ')
  }
  return { behavior: 'allow', updatedInput: { ...loose(input), answers } }
}

export async function ask() {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(signal, () => process.exit(0))
  const socket = process.env.NODIA_TERMINAL
  const event = loose(JSON.parse(await text(process.stdin)))
  const tool = words(event.tool_name)
  // A helper agent's dialog is drawn only after this returns: waiting would hold up the computer.
  // And a session in the background is not the one whose terminal a phone has before it.
  if (!socket || tool === undefined || event.agent_id != null) return
  if (place(socket) !== 'screen') return
  const wanted = asking(tool, event.tool_input)
  // A socket's full path may be longer than the system allows. Its name never is.
  process.chdir(dirname(socket))
  const peer = await dial(basename(socket))
  const waitMs = Number(process.env.NODIA_TEST_ASK_MS ?? chatLimits.askMs)
  const settled = await peer.ask<Settled>(wanted.request, waitMs)
  const decided = decision(wanted, event.tool_input, loose(settled).answer)
  const said = { hookEventName: 'PermissionRequest', decision: decided }
  if (decided) process.stdout.write(JSON.stringify({ hookSpecificOutput: said }))
}
