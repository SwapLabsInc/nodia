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
// `chat` is the conversation that a message waits in.
type Message = { send: string; text: string; chat?: string }
// What a phone still holds of its own messages when somebody leaves the chat: kept in memory beside
// the draft, and given to the next look at the same session.
export type Held = { unsent?: Message; queued?: Message }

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
// How long a stop may take before it is taken to have done nothing.
const stopMs = 10_000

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
  unsent?: Message & { lost: boolean }
  // A message of this phone that waits for the agent.
  queued?: Message
  // The request that this phone has answered, or does away with by stopping the agent, and the
  // turn that it has told to stop.
  answered?: string
  stopping?: string
  // One sentence about what became of the last thing somebody did here.
  note = ''
  busy = false
  private chat?: string
  private revision = 0
  private reading = false
  private again = false
  // Somebody asked for older entries.
  private wish = false
  // A message that this phone took back or stopped, and a request it answered, without a reply.
  private recalled?: Message
  private doubt?: string
  // The connection: `reconnect` after the app was away, `close` when somebody leaves.
  readonly line: Line
  private target: { terminal: string; life: string }
  constructor(
    { terminal, life }: { terminal: string; life: string },
    open: () => Promise<Channel<'runtime'>>,
    private listener: Listener,
    held: Held = {}
  ) {
    this.target = { terminal, life }
    // What was on its way when somebody left has no reply any more.
    this.unsent = held.unsent && { ...held.unsent, lost: true }
    this.queued = held.queued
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
  // One read at a time. A read of what is new is owed at first, after every hint that arrives
  // meanwhile, and while a reply says there is more. A wish for older entries is one read too.
  private async read(channel: Channel<'runtime'>, owed = true) {
    if (this.reading) return void (this.again ||= owed)
    this.reading = true
    try {
      while ((owed || this.wish) && channel.open && !this.line.closed) {
        const { chat, revision } = this
        const before = this.wish && chat && this.earlier ? this.entries[0]?.entry : undefined
        this.wish = false
        if (before === undefined) owed = this.again = false
        const page = await channel.call('chat.read', {
          ...this.target,
          v: 1,
          ...(chat && (before ? { chat, before } : { chat, after: revision }))
        })
        if (this.line.closed) return
        this.take(page, chat, before !== undefined)
        // A reply that says there is more without having got any further would be asked for ever.
        owed ||= this.again || (!before && page.more === true && this.revision > revision)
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
    // A session that has finished may say so without naming its conversation. What was read of
    // it stays.
    const over = page.status === 'ended' && !page.chat
    // Not the conversation that was asked about: it was cleared, resumed or rewound at the
    // computer, and this is the first page of what there is now.
    const fresh = !over && (!asked || page.chat !== asked)
    if (fresh) {
      this.entries = []
      this.earlier = page.earlier
    }
    if (!over) [this.chat, this.revision] = [page.chat, page.revision]
    this.merge(page.entries, false)
    const before = this.page
    // What was said about the turn before says nothing about this one. That an answer came too late
    // stays until the next turn begins.
    if (before && before.turn !== page.turn && (this.note !== late || page.turn)) this.note = ''
    const was = before?.ask
    // The same request stays the same object, so that whoever shows it can tell when it is another.
    if (was && JSON.stringify(was) === JSON.stringify(page.ask)) page.ask = was
    // Another request: what was said about the one before is over.
    else if (page.ask) this.note = this.note === late ? '' : this.note
    // Gone while its turn goes on, left to nobody else and not by anything done here: somebody
    // answered it at the computer.
    else if (was && was.ask !== this.answered && page.turn === before?.turn && page.turn)
      this.note = page.status === 'waiting' ? this.note : late
    // An answer or a stop from here got no reply, and the request is still asked: it did not
    // arrive, and can be answered.
    if (this.doubt && page.ask?.ask === this.doubt) this.answered = undefined
    this.doubt = undefined
    const waiting = page.waiting?.send
    // It waits there, so it did arrive.
    if (this.unsent && this.unsent.send === waiting) {
      this.queued = { ...this.unsent, chat: page.chat }
      this.unsent = undefined
    }
    // A message that waited is gone and nobody has said it since. Taken back or stopped from here
    // without a reply, stopped at the computer, or cleared away with its conversation: nobody says
    // whether it went out, so it is shown as not confirmed. One that is gone from a conversation
    // that goes on has gone out, however much was said after it.
    const gone = (message?: Message | false) =>
      message &&
      message.send !== waiting &&
      !page.entries.some((e) => e.kind === 'person' && e.text === message.text) &&
      message
    const cleared = !over && this.queued?.chat !== page.chat
    const lost = gone(this.recalled) || gone((page.halted || cleared) && this.queued)
    if (lost) this.unsent ??= { ...lost, lost: true }
    if (this.queued?.send !== waiting) this.queued = undefined
    this.recalled = undefined
    this.page = page
  }
  // In the order of the conversation. An entry that changed takes the place of what it was.
  private merge(entries: Entry[], older: boolean) {
    const first = this.entries[0]?.entry ?? 0
    const all = new Map(this.entries.map((e) => [e.entry, e]))
    // A change to something from before what is loaded is seen when that part is.
    for (const e of entries) if (older || !this.earlier || e.entry >= first) all.set(e.entry, e)
    this.entries = [...all.values()].sort((a, b) => a.entry - b.entry)
    if (older || this.entries.length <= kept) return
    this.entries = this.entries.slice(-kept)
    this.earlier = true
  }
  // Remembered while another read is under way, and done right after it.
  showEarlier() {
    this.wish = true
    const channel = this.line.channel
    if (channel) this.read(channel, false).catch(() => channel.close())
  }

  // A clear no is an answer: it did not happen. Silence is none, and neither is a word that says
  // nothing about it or a reply that cannot be read. What was asked may still happen, so it is
  // `lost`, and only a person asks for it again. `doing` is what is said while it is under way.
  private async order<M extends Order>(method: M, params: Own<M>, doing = '') {
    const channel = this.line.channel
    if (!channel || !this.chat) return
    this.busy = true
    this.note = doing
    this.listener.changed()
    try {
      const all = { ...this.target, chat: this.chat, ...params } as Params<'runtime', M>
      const reply = (await channel.call(method, all)) as Reply<'runtime', M>
      if (this.note === doing) this.note = ''
      return reply
    } catch (error) {
      const read = error instanceof AccessFault && !error.message.startsWith('Unsupported reply')
      const code = read ? error.code : 'unavailable'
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
  // Or takes it back to write it another way, knowing that it may have arrived.
  edit() {
    const text = this.unsent?.text
    this.unsent = undefined
    if (text) this.listener.back(text)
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
      else if (reply.state === 'waiting') this.queued = { ...message, chat: this.chat }
    }
    this.listener.changed()
  }
  // Whoever stops the agent does not mean to start it again: what waited for it comes back, as it
  // does when somebody takes it back. Without a reply the next page says whether it is gone.
  private async recall(asked: Promise<{ text?: string } | 'lost' | undefined>, waiting?: Message) {
    const reply = await asked
    if (reply === 'lost') this.recalled = waiting
    if (!reply || reply === 'lost' || !reply.text) return
    this.queued = undefined
    this.listener.back(reply.text)
  }
  unsend() {
    const waiting = this.page?.waiting
    return waiting && this.recall(this.order('chat.unsend', { send: waiting.send }), waiting)
  }
  // An answer, and a stop that does away with the request: it is named here from then on, so that
  // its buttons stay off and nothing is said about who answered it. Without a reply the next page
  // tells whether it arrived, and a clear no leaves the request to be answered.
  private async settle<M extends 'chat.answer' | 'chat.stop'>(
    method: M,
    own: Own<M>,
    doing: string
  ) {
    const ask = (this.answered = this.page?.ask?.ask)
    const reply = await this.order(method, own, doing)
    if (reply === 'lost') this.doubt = ask
    else if (!reply && this.note !== late) this.answered = undefined
    this.listener.changed()
    return reply
  }
  // It is stopping from the tap until its turn is over, or until somebody says that it is not. A
  // stop that did nothing leaves the request as it was, to be answered after a while.
  stop() {
    const { turn, waiting, ask } = this.page ?? {}
    if (!turn) return
    this.stopping = turn
    setTimeout(() => {
      if (this.line.closed || this.page?.turn !== turn) return
      this.stopping = undefined
      if (ask && this.answered === ask.ask) this.answered = undefined
      this.listener.changed()
    }, stopMs)
    const stopped = this.settle('chat.stop', { turn }, '').then((reply) => {
      if (!reply || reply === 'lost') this.stopping = undefined
      return reply
    })
    return this.recall(stopped, waiting)
  }
  // Names the request that was on screen under the finger, and goes out only while that is still
  // the one that is asked and has no answer from here. It is never repeated.
  answer(ask: string, answer: ChatAnswer) {
    if (this.page?.ask?.ask !== ask || this.answered === ask) return
    return this.settle('chat.answer', { ask, answer }, 'Sending your answer…')
  }
  // What a tool was given and what it said: asked for when somebody opens it, and kept nowhere.
  detail(entry: number) {
    const channel = this.line.channel
    if (!channel || !this.chat) return Promise.reject(new AccessFault('unavailable'))
    return channel.call('chat.detail', { ...this.target, chat: this.chat, entry })
  }
}
