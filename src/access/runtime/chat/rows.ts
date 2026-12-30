import { randomUUID } from 'node:crypto'
import { chatLimits, clipped, legible, uncoloured } from '../../protocol/chat'
import type { Upsert } from './seam'

// Claude Code's rows, as its `session.append` hands them to a mod, as entries of the chat. The
// shapes are Claude's own and change between its versions, so they are read loosely: what is known
// is shown, what is not is one neutral entry, and nothing is guessed.

type Loose = Record<string, unknown>
export const loose = (value: unknown): Loose =>
  value && typeof value === 'object' ? (value as Loose) : {}
export const words = (value: unknown) => (typeof value === 'string' ? value : undefined)

export const unshown = 'Something this version cannot show.'
// How a refusal begins: in Claude Code's own words, and in those of `ask.ts` for one from a phone.
export const refusedOnPhone = 'Refused on the phone'
const refusals = ["The user doesn't want to proceed with this tool use", refusedOnPhone]

const oneLine = (text: string) =>
  legible(text)
    .replace(/\s*\n\s*/g, ' ')
    .trim()
export const line = (text: string, max: number) => clipped(oneLine(text), max).text
export const note = (key: string): Upsert => ({
  do: 'chat.entry',
  key,
  kind: 'note',
  text: unshown
})

const marked = (mark: string, text: string) => text.replace(/^/gm, mark)
const changes: Record<string, { of: string[]; show: (...given: string[]) => string }> = {
  Bash: { of: ['command'], show: (command) => command },
  Write: { of: ['file_path', 'content'], show: (path, content) => `${path}\n\n${content}` },
  NotebookEdit: {
    of: ['notebook_path', 'new_source'],
    show: (path, source) => `${path}\n\n${source}`
  },
  Edit: {
    of: ['file_path', 'old_string', 'new_string'],
    show: (path, old, now) => `${path}\n\n${marked('- ', old)}\n${marked('+ ', now)}`
  },
  ExitPlanMode: { of: ['plan'], show: (plan) => plan }
}
const named = ['file_path', 'notebook_path', 'path', 'pattern', 'url', 'query', 'prompt', 'command']

// One line about a tool call, and all of what it was given: the command of a shell, the path and
// the change of an edit, and whatever else there is as JSON, so that nothing of it stays unseen.
export function described(name: string, input: unknown): { title: string; body: string } {
  const rest = { ...loose(input) }
  const label = words(rest.description)
  const first = loose(Array.isArray(rest.questions) ? rest.questions[0] : undefined).question
  const found = named.map((key) => words(rest[key])).find((value) => value)
  const title = line(label || found || words(first) || name, chatLimits.title)
  // The model's own word for it is the title. Only when it does not fit there does it stay below.
  if (label !== undefined && title === legible(label)) delete rest.description
  const change = Object.hasOwn(changes, name) ? changes[name] : undefined
  const given = change?.of.map((key) => words(rest[key])) ?? []
  const whole = change !== undefined && given.every((value) => value !== undefined)
  if (whole) for (const key of change.of) delete rest[key]
  return {
    title,
    body: [
      ...(whole ? [change.show(...(given as string[]))] : []),
      ...(Object.keys(rest).length ? [JSON.stringify(rest, null, 2)] : [])
    ].join('\n\n')
  }
}

// What a tool said: a text, or blocks of which the texts are shown.
function output(content: unknown): string {
  if (!Array.isArray(content)) return words(content) ?? ''
  return content.map((block) => words(loose(block).text) ?? unshown).join('\n')
}

// Somebody typing, wherever they sit. Everything else that starts a turn is a machine's text.
const person = (origin: Loose) =>
  ['composer', 'bridge', 'sdk'].includes(String(origin.kind)) ||
  (origin.kind === 'plugin' && origin.asUser === true)

// `queued` is what was typed while the agent worked, as far as it has not been handed to it.
export function entries(input: unknown, queued: string[] = []): Upsert[] {
  const row = loose(input)
  const message = loose(row.message)
  // A helper agent's conversation is its own, and these rows are not what a person typed or reads.
  if (row.agentId != null || message.isMeta) return []
  const door = String(row.door)
  // A message may be its text alone.
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
  const plain = (Array.isArray(content) ? content : [])
    .flatMap((block) => words(loose(block).text) ?? [])
    .join('\n')
  // What is typed during a tool call comes twice: as it was typed when it is queued, and in the
  // machine's words when the agent is handed it. The second is its place in the conversation.
  if (door === 'queue' && plain.trim() && queued.push(plain) > 8) queued.shift()
  const handed = door === 'delivery'
  // Every other row is the machine's: what it attaches, what it queues, what it notes for itself.
  if (!['prompt', 'response', 'tool-result', 'delivery'].includes(door)) return []
  if ((door === 'prompt' || handed) && !person(loose(row.origin))) return []
  const uuid = words(row.uuid)
  if (!uuid || uuid.length > 100 || !Array.isArray(content)) return [note(randomUUID())]
  const cut = row.cut === true
  const shown = (text: string, max: number) => {
    const fit = clipped(legible(text), max)
    return { text: fit.text, ...(fit.cut || cut ? { cut: true } : {}) }
  }
  // Only what somebody said or a program printed loses its colours. What was run is shown as it is:
  // a shell reads on where a terminal sees an order.
  const said = (text: string, max: number) => shown(uncoloured(text), max)
  if (handed) {
    // The one that it holds whole. A shorter one may be in the words around it by chance.
    const at = queued.reduce(
      (best, typed, index) =>
        plain.includes(typed) && typed.length >= (queued[best]?.length ?? 0) ? index : best,
      -1
    )
    if (at < 0) return [note(uuid)]
    const [typed] = queued.splice(at, 1)
    return [{ do: 'chat.entry', key: uuid, kind: 'person', ...said(typed, chatLimits.text) }]
  }
  const out: Upsert[] = []
  content.forEach((raw, index) => {
    const block = loose(raw)
    const key = `${uuid}:${index}`
    const text = words(block.text)
    const id = words(block.id) ?? words(block.tool_use_id) ?? ''
    const tool = id.length > 0 && id.length <= 200
    if (block.type === 'text' && text !== undefined) {
      if (door === 'tool-result' || !text.trim()) return
      const kind = door === 'prompt' ? 'person' : 'agent'
      out.push({ do: 'chat.entry', key, kind, ...said(text, chatLimits.text) })
    } else if (block.type === 'tool_use' && door === 'response' && tool && words(block.name)) {
      const name = words(block.name)!
      const { title, body } = described(name, block.input)
      const { text: given, ...rest } = shown(body, chatLimits.detail.input)
      out.push({
        do: 'chat.entry',
        key: id,
        kind: 'tool',
        name: line(name, 80),
        title,
        state: 'running',
        input: given,
        ...rest
      })
    } else if (block.type === 'tool_result' && door === 'tool-result' && tool) {
      const printed = output(block.content)
      const refused = refusals.some((start) => printed.startsWith(start))
      const state = block.is_error !== true ? 'done' : refused ? 'refused' : 'failed'
      const { text: result, ...rest } = said(printed, chatLimits.detail.output)
      out.push({ do: 'chat.entry', key: id, kind: 'tool', state, output: result, ...rest })
    } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') out.push(note(key))
  })
  return out
}
