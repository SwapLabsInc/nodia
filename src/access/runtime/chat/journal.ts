import {
  chatLimits,
  clipped,
  legible,
  uncoloured,
  type Ask,
  type ChatAnswer,
  type ChatPage,
  type Entry
} from '../../protocol/chat'
import type { Request, Upsert } from './seam'

// One conversation as the host of its terminal keeps it: in memory, bounded, never written anywhere.
// The adapter names the entries, the journal numbers them. Every change takes the next revision, so
// a phone asks only for what it has not seen.

type Kept = Entry & { key?: string; input?: string; output?: string; detailCut?: boolean }

// Nothing is left out of what a person may decide about or of what was run. Only what a program
// printed loses its colours.
const prose = (text: string, max: number) => clipped(legible(text), max)
const printed = (text: string, max: number) => prose(uncoloured(text), max)
const line = (text: string, max: number) => prose(text.replace(/\s*[\r\n]+\s*/g, ' '), max)
const words = (kept: Kept) =>
  kept.text.length + (kept.name?.length ?? 0) + (kept.title?.length ?? 0)
const depth = (kept: Kept) => (kept.input?.length ?? 0) + (kept.output?.length ?? 0)
const shown = ({ key: _key, input, output, detailCut: _cut, ...entry }: Kept): Entry => ({
  ...entry,
  detail: input !== undefined || output !== undefined || undefined
})

export class Journal {
  // The request that is open, and the one message that waits for the agent to finish.
  ask?: Ask
  waiting?: NonNullable<ChatPage['waiting']>
  private entries: Kept[] = []
  private keys = new Map<string, Kept>()
  private revision = 0
  private last = 0
  private lost = false
  private words = 0
  private depth = 0
  // Without a name there has been no conversation yet.
  constructor(readonly chat?: string) {}

  // Changes the entry of that key, or adds one. What is not said stays as it was.
  upsert(said: Omit<Upsert, 'do' | 'key'> & { key?: string }, at: number) {
    let kept = said.key === undefined ? undefined : this.keys.get(said.key)
    if (!kept) {
      kept = { key: said.key, entry: ++this.last, revision: 0, at, kind: said.kind, text: '' }
      this.entries.push(kept)
      if (said.key !== undefined) this.keys.set(said.key, kept)
    }
    this.words -= words(kept)
    this.depth -= depth(kept)
    kept.kind = said.kind
    kept.state = said.state ?? kept.state
    if (said.text !== undefined) {
      const text = printed(said.text, chatLimits.text)
      kept.text = text.text
      kept.cut = text.cut || said.cut
    } else if (said.cut) kept.cut = true
    if (said.name !== undefined) kept.name = line(said.name, 80).text
    if (said.title !== undefined) kept.title = line(said.title, chatLimits.title).text
    for (const part of ['input', 'output'] as const) {
      if (said[part] === undefined) continue
      const text = (part === 'output' ? printed : prose)(said[part], chatLimits.detail[part])
      kept[part] = text.text
      if (text.cut || said.cut) kept.detailCut = true
    }
    kept.revision = ++this.revision
    this.words += words(kept)
    this.depth += depth(kept)
    this.bound()
  }

  // The oldest go first: whole entries when there are too many, and only what their tools were given
  // and said when that alone is too much.
  private bound() {
    while (this.entries.length > chatLimits.entries || this.words > chatLimits.keptText) {
      const oldest = this.entries.shift()!
      if (oldest.key !== undefined) this.keys.delete(oldest.key)
      this.words -= words(oldest)
      this.depth -= depth(oldest)
      this.lost = true
    }
    for (const old of this.entries) {
      if (this.depth <= chatLimits.keptDetail) break
      if (!depth(old)) continue
      this.depth -= depth(old)
      old.input = old.output = old.detailCut = undefined
      old.revision = ++this.revision
    }
  }

  detail(entry: number) {
    const kept = this.entries.find((e) => e.entry === entry)
    return kept && { input: kept.input, output: kept.output, cut: kept.detailCut }
  }

  // One page: what changed after a revision, or else the newest entries, or those before a number.
  // Another conversation than this one is asked for like no conversation at all.
  read(want: { chat?: string; after?: number; before?: number }) {
    const { after, before } = want.chat === this.chat ? want : {}
    const page: Kept[] = []
    let room: number = chatLimits.pageBytes
    const take = (kept: Kept) => {
      room -= Buffer.byteLength(JSON.stringify(shown(kept)))
      if (page.length && (page.length === chatLimits.page || room < 0)) return false
      return page.push(kept) > 0
    }
    let upTo: number | undefined
    if (after !== undefined) {
      const changed = this.entries.filter((e) => e.revision > after)
      // In the order they changed, so that nothing before the last one taken is left out.
      if (!changed.sort((a, b) => a.revision - b.revision).every(take)) upTo = page.at(-1)!.revision
      page.sort((a, b) => a.entry - b.entry)
    } else {
      const older = before ? this.entries.filter((e) => e.entry < before) : this.entries
      older.toReversed().every(take)
      page.reverse()
    }
    return {
      chat: this.chat,
      revision: upTo ?? this.revision,
      more: upTo !== undefined || undefined,
      entries: page.map(shown),
      earlier: page.length > 0 && page[0] !== this.entries[0],
      lost: this.lost,
      ask: this.ask,
      waiting: this.waiting
    }
  }
}

// A request as a phone sees it. One that is not shown whole is decided at the computer, and so is one
// that shows nothing to decide about: a question without choices, anything else without a body.
export function asked(ask: string, said: Request, since: number): Ask {
  const tool = line(said.tool, 80)
  const title = line(said.title, chatLimits.title)
  const body = prose(said.body, chatLimits.text)
  const cut = said.cut || tool.cut || title.cut || body.cut
  const open = said.kind === 'question' ? said.questions !== undefined : /\S/.test(body.text)
  return {
    ask,
    kind: said.kind,
    tool: tool.text,
    title: title.text,
    body: body.text,
    cut,
    questions: said.questions,
    since,
    answerable: !cut && open,
    reason: cut ? 'too_long' : open ? undefined : 'terminal_only'
  }
}

// Whether an answer is one that this request can take.
export function fits(ask: Ask, answer: ChatAnswer) {
  if (answer.is !== 'choose') return ask.kind !== 'question'
  const questions = ask.kind === 'question' ? ask.questions : undefined
  return (
    questions?.length === answer.choices.length &&
    answer.choices.every(
      (chosen, i) =>
        new Set(chosen).size === chosen.length &&
        chosen.every((option) => option < questions[i].options.length) &&
        (questions[i].multi || chosen.length === 1)
    )
  )
}
