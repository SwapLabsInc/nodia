import { hex, random } from '../../../src/access/protocol/bytes'
import type { Channel } from '../../../src/access/protocol/channel'
import { legible } from '../../../src/access/protocol/chat'
import type { ChatAnswer, ChatPage, Entry } from '../../../src/access/protocol/chat'
import { AccessFault } from '../../../src/access/protocol/schema'
import type { FaultCode, Params, Reply } from '../../../src/access/protocol/schema'
import { Line, type Status } from './session'

type Listener = {
  // Something that is shown is different now.
  changed: () => void
  // A message that did not go out after all returns to where it was written.
  back: (text: string) => void
}
type Order = 'chat.send' | 'chat.unsend' | 'chat.answer' | 'chat.stop'
type Own<M extends Order> = Omit<Params<'runtime', M>, 'terminal' | 'life' | 'chat'>
type Said = Partial<Record<FaultCode, string>>

const late = 'Answered on the computer'
const unclear = 'That may not have arrived. Look before you do it again.'
const failed = 'That did not work. Try again, or use the terminal.'
// A workspace that says one of these has clearly not done what was asked. Anything else leaves open
// whether it happened, and silence most of all.
const no: FaultCode[] = ['invalid', 'conflict', 'limit', 'stale_target']
// The words for what became of each thing that can be asked for. An empty one needs none.
const refused = {
  'chat.send': {
    limit: 'Another message is already waiting.',
    invalid: 'This cannot be sent from the chat. Use the terminal.',
    stale_target: 'This conversation is over. Nothing was sent.',
    // Stopped at the computer: the screen says so itself.
    conflict: '',
    unavailable: ''
  },
  // The agent has it already. Nothing comes back: whoever gets a text back sends it again.
  'chat.unsend': { not_found: 'It has already gone out.' },
  'chat.stop': { not_found: '', conflict: '', stale_target: '' },
  'chat.answer': { conflict: late, not_found: late, stale_target: late }
} satisfies Record<Order, Said>
// As many entries as a workspace keeps of one conversation.
const kept = 400

// The conversation of the agent in one terminal, as its workspace tells it. Reading is one and the
// same call for the first load, for what is new and for coming back after a lost connection: what
// changed since the last reply. Nothing here is written anywhere, and nothing is ever asked for a
// second time unless a person says so.
export class ChatSession {
  link: Status = { kind: 'connecting' }
  // The last reply that was not a page of older entries.
  page?: ChatPage
  entries: Entry[] = []
  earlier = false
  // What this phone sent and nobody has confirmed: on its way, or `lost` with its reply.
  unsent?: { send: string; text: string; lost: boolean }
  // One sentence about what became of the last thing somebody did here.
  note = ''
  busy = false
  private chat?: string
  private revision = 0
  private reading = false
  private again = false
  // A message of this phone that waits for the agent, and the request that this phone answered.
  private queued?: { send: string; text: string }
  private answered?: string
  // The connection: `reconnect` after the app was away, `close` when somebody leaves.
  readonly line: Line
  private target: { terminal: string; life: string }
  constructor(
    { terminal, life }: { terminal: string; life: string },
    open: () => Promise<Channel<'runtime'>>,
    private listener: Listener
  ) {
    this.target = { terminal, life }
    this.line = new Line(open, (status) => {
      this.link = status
      listener.changed()
    })
  }
  run() {
    return this.line.run(async (channel) => {
      channel.onevent = (event) => {
        const { terminal, life } = this.target
        const mine = 'life' in event && event.terminal === terminal && event.life === life
        if (mine && event.event === 'chat.changed') this.read(channel).catch(() => channel.close())
        // This phone has lost its access to the terminal and stays connected. Asking again tells
        // what it may still do.
        if (mine && event.event === 'terminal.detached') channel.close()
      }
      this.reading = false
      await this.read(channel)
      // Left while the answer was on its way.
      if (this.line.closed) return channel.close()
      this.line.channel = channel
    })
  }
  // One read at a time. A hint that arrives meanwhile, and a reply that says there is more, are one
  // more read after it. `before` asks once for the entries older than that one.
  private async read(channel: Channel<'runtime'>, before?: number) {
    if (this.reading) return void (this.again ||= before === undefined)
    this.reading = true
    try {
      for (let more = true; more && channel.open && !this.line.closed; before = undefined) {
        this.again = false
        const { chat, revision } = this
        const page = await channel.call('chat.read', {
          ...this.target,
          v: 1,
          ...(chat && (before ? { chat, before } : { chat, after: revision }))
        })
        if (this.line.closed) return
        this.take(page, chat, before !== undefined && chat !== undefined)
        // A reply that says there is more without having got any further would be asked for ever.
        more = this.again || (page.more === true && this.revision > revision)
        this.listener.changed()
      }
    } finally {
      this.reading = false
    }
  }
  private take(page: ChatPage, asked: string | undefined, older: boolean) {
    // A page of older entries leaves out whatever else changed, so nothing but its entries is kept:
    // remembering its revision would miss those changes for good. If the conversation is another
    // one by now, the next read finds that out and starts over.
    if (older) {
      if (page.chat !== asked) return void (this.again = true)
      this.earlier = page.earlier
      return this.merge(page.entries, true)
    }
    // Not the conversation that was asked about: it was cleared, resumed or rewound at the
    // computer, and this is the first page of what there is now.
    const fresh = !asked || page.chat !== asked
    if (fresh) {
      this.entries = []
      this.earlier = page.earlier
    }
    this.chat = page.chat
    this.revision = page.revision
    this.merge(page.entries, false)
    // What was said about the turn before says nothing about this one.
    if (this.page && this.page.turn !== page.turn) this.note = ''
    const was = this.page?.ask
    // The same request stays the same object, so that whoever shows it can tell when it is another.
    if (was && JSON.stringify(was) === JSON.stringify(page.ask)) page.ask = was
    // Gone, and not left to the terminal: somebody answered it there, if not from here.
    else if (was && was.ask !== this.answered && (page.ask || page.status !== 'waiting'))
      this.note = late
    const waiting = page.waiting?.send
    // It waits there, so it did arrive.
    if (this.unsent && this.unsent.send === waiting) {
      this.queued = this.unsent
      this.unsent = undefined
    }
    if (this.queued && this.queued.send !== waiting) {
      const gone = this.queued
      this.queued = undefined
      // Stopped at the computer while it waited, or cleared away with its conversation, and not
      // said by anybody since. Nobody says whether it went out, so it is shown as not confirmed.
      const out = page.entries.some((e) => e.kind === 'person' && e.text === gone.text)
      if ((page.halted || fresh) && !out) this.unsent ??= { ...gone, lost: true }
    }
    this.page = page
  }
  // In the order of the conversation. An entry that changed takes the place of what it was.
  private merge(entries: Entry[], older: boolean) {
    const first = this.entries[0]?.entry ?? 0
    const all = new Map(this.entries.map((e) => [e.entry, e]))
    // A change to something from before what is loaded is seen when that part is.
    for (const e of entries) if (older || !this.earlier || e.entry > first) all.set(e.entry, e)
    this.entries = [...all.values()].sort((a, b) => a.entry - b.entry)
    if (older || this.entries.length <= kept) return
    this.entries = this.entries.slice(-kept)
    this.earlier = true
  }
  showEarlier() {
    const channel = this.line.channel
    const first = this.entries[0]
    if (channel && first && this.earlier)
      this.read(channel, first.entry).catch(() => channel.close())
  }

  // A clear no is an answer: it did not happen. Silence is none, and neither is a word that says
  // nothing about it. What was asked may still happen, so it is `lost`, and only a person asks for
  // it again.
  private async order<M extends Order>(method: M, params: Own<M>) {
    const channel = this.line.channel
    if (!channel || !this.chat) return
    this.busy = true
    this.note = ''
    this.listener.changed()
    try {
      const all = { ...this.target, chat: this.chat, ...params } as Params<'runtime', M>
      return (await channel.call(method, all)) as Reply<'runtime', M>
    } catch (error) {
      const code = error instanceof AccessFault ? error.code : 'unavailable'
      const words = (refused[method] as Said)[code]
      const clear = code !== 'unavailable' && (words !== undefined || no.includes(code))
      this.note = words ?? (clear ? failed : unclear)
      if (clear) return
      if (code === 'unavailable') channel.close()
      return 'lost' as const
    } finally {
      this.busy = false
      this.listener.changed()
      // Whoever answered knows more than this phone does now.
      if (channel.open) this.read(channel).catch(() => channel.close())
    }
  }
  // Under a name of its own, so that asking again after a lost reply never makes a second message.
  send(text: string) {
    return this.post({ send: hex(random(8)), text: legible(text), lost: false })
  }
  // Only a person sends again what nobody confirmed, and then under the name it had.
  sendAgain() {
    return this.unsent?.lost ? this.post({ ...this.unsent, lost: false }) : undefined
  }
  discard() {
    this.unsent = undefined
    this.listener.changed()
  }
  private async post(message: NonNullable<ChatSession['unsent']>) {
    if (!this.line.channel || !this.chat) return this.listener.back(message.text)
    this.unsent = message
    const { send, text } = message
    const reply = await this.order('chat.send', { send, text })
    if (reply === 'lost') message.lost = true
    else if (this.unsent === message) {
      this.unsent = undefined
      if (!reply) this.listener.back(text)
      else if (reply.state === 'waiting') this.queued = message
    }
    this.listener.changed()
  }
  // Whoever stops the agent does not mean to start it again: what waited for it comes back, as it
  // does when somebody takes it back.
  private async recall(asked: Promise<{ text?: string } | 'lost' | undefined>) {
    const reply = await asked
    if (!reply || reply === 'lost' || !reply.text) return
    this.queued = undefined
    this.listener.back(reply.text)
  }
  unsend() {
    const waiting = this.page?.waiting
    return waiting && this.recall(this.order('chat.unsend', { send: waiting.send }))
  }
  stop() {
    const turn = this.page?.turn
    return turn && this.recall(this.order('chat.stop', { turn }))
  }
  // Names the request that was on screen under the finger, and goes out only while that is still
  // the one that is asked. It is never repeated: the request is gone, or still there to be read.
  answer(ask: string, answer: ChatAnswer) {
    if (this.page?.ask?.ask !== ask) return
    this.answered = ask
    return this.order('chat.answer', { ask, answer })
  }
  // What a tool was given and what it said: asked for when somebody opens it, and kept nowhere.
  detail(entry: number) {
    const channel = this.line.channel
    if (!channel || !this.chat) return Promise.reject(new AccessFault('unavailable'))
    return channel.call('chat.detail', { ...this.target, chat: this.chat, entry })
  }
}
