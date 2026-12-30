import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { sendId } from '../../protocol/chat'
import { dial } from '../../local/peer'
import { entries, loose, note, words } from './rows'
import { fromAdapter, type FromAdapter } from './seam'

// `runtime.cjs bridge`, started by the mod inside Claude Code. The mod writes one line for each
// thing that happens, and reads one line for each order. Here those become what the terminal host
// is told, and what it wants done. Nothing of the conversation is kept.

// The mod writes no line longer than this, so a longer one is not the mod's.
const most = 8 * 1024 * 1024
const failures: Record<string, string> = {
  error: 'Claude could not finish this turn.',
  refusal: 'Claude refused to go on.'
}
// What is remembered between lines: the turn of the main agent, and how often the session was
// swapped.
export type Heard = { turn?: string; swaps: number; queued: string[] }

export function told(line: unknown, heard: Heard): FromAdapter[] {
  const said = loose(line)
  const main = said.agentId == null
  const turn = words(said.turnId)
  const made = ((): FromAdapter[] => {
    switch (said.is) {
      case 'start':
      case 'load': {
        const id = words(said.session)
        if (!id) return []
        heard.turn = undefined
        // A rewind keeps the session's name and still begins another conversation.
        const session = said.is === 'load' ? `${id}~${++heard.swaps}` : id
        // A session, like a mod that was just loaded, is idle until it says otherwise.
        // After a clear there is nothing before. After anything else there is, and it was not told.
        const lost = said.is === 'load' && said.lost === true
        return [
          { do: 'chat.join', session: session.slice(0, 200), ...(lost ? { lost } : {}) },
          { do: 'chat.state', status: 'idle' }
        ]
      }
      case 'row':
        return entries(said, heard.queued)
      case 'state': {
        const status = ({ busy: 'working', waiting: 'waiting', idle: 'idle' } as const)[
          String(said.status)
        ]
        if (!status) return []
        const running = status === 'idle' ? undefined : heard.turn
        return [{ do: 'chat.state', status, ...(running ? { turn: running } : {}) }]
      }
      case 'turn':
        if (!main || !turn) return []
        heard.turn = turn
        return [{ do: 'chat.state', status: 'working', turn }]
      case 'ended': {
        if (!main) return []
        heard.turn = undefined
        const how =
          said.reason === 'answer' ? 'done' : said.reason === 'aborted' ? 'aborted' : 'failed'
        const text = failures[String(said.reason)] ?? 'This turn ended in a way that is not known.'
        const more = { ...(turn ? { turn } : {}), ...(how === 'failed' ? { text } : {}) }
        return [{ do: 'chat.ended', how, ...more }]
      }
      case 'sent': {
        const send = sendId.safeParse(said.send)
        if (!send.success) return []
        // Claude Code takes nothing from a mod after somebody stopped it at the computer, and says
        // so.
        const halted = /\bstopped\b/.test(words(said.drop) ?? '')
        const taken = said.refused !== true && said.drop === undefined
        const how = taken ? 'started' : halted && said.refused !== true ? 'halted' : 'refused'
        return [{ do: 'chat.sent', send: send.data, how }]
      }
    }
    return []
  })()
  // The host drops what does not fit. An entry is never lost that way without a word.
  return made.flatMap((message) =>
    fromAdapter.safeParse(message).success
      ? [message]
      : message.do === 'chat.entry'
        ? [note(message.key.slice(0, 200) || 'unshown')]
        : []
  )
}

// Claude Code runs more sessions than the one on the screen: its agent view starts them in the
// background, each a process of its own with this terminal's settings and its socket. Only the
// session whose terminal this is has a chat here, and only its requests go to a phone. It runs on
// the terminal that the host made. A background session never does, and it has a folder for its
// job in its environment. Where it cannot be told, this is not that session.
export function onScreen(socket: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CLAUDE_JOB_DIR !== undefined) return false
  try {
    const tty = readFileSync(socket.replace(/\.sock$/, '.tty'), 'utf8').trim()
    if (!/^\/dev\/pts\/\d+$/.test(tty)) return false
    const device = String(statSync(tty).rdev)
    // Claude Code starts its helpers without a terminal. Then the one that started them counts.
    for (let pid = String(process.pid), up = 0; up < 6 && Number(pid) > 1; up++) {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const [, parent, , , on] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (on !== '0') return on === device
      pid = parent
    }
  } catch {
    // Not known.
  }
  return false
}

// The session that Claude Code has moved into this background one: the agent view and `/bg` take a
// conversation off the screen that way, and note in the job's folder whose it was. A fork has no
// such note, nor has a task. Nor has the job that takes the screen when the agent view is opened on
// a session without a conversation yet: its chat goes on, empty, while what is typed runs there.
// The file is not documented, so anything but exactly this says nothing.
export function movedFrom(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const file = join(env.CLAUDE_JOB_DIR!, 'state.json')
    if (statSync(file).size > 1024 * 1024) return
    const from = words(loose(JSON.parse(readFileSync(file, 'utf8'))).movedFromSessionId)
    return from && from.length <= 200 ? from : undefined
  } catch {
    // Not known.
  }
}

export async function bridge() {
  const socket = process.env.NODIA_TERMINAL
  if (!socket) return
  const here = onScreen(socket)
  const moved = here ? undefined : movedFrom()
  if (!here && !moved) return
  // A socket's full path may be longer than the system allows. Its name never is.
  process.chdir(dirname(socket))
  const peer = await dial(basename(socket))
  const leave = () => process.exit(0)
  // What was said last still has to get out.
  const said = () =>
    new Promise<void>((done) => {
      setTimeout(done, 1000)
      peer.socket.end(done)
    })
  // The conversation of the chat runs here now, where no phone sees it and nothing joins.
  if (moved) {
    peer.send({ do: 'chat.left', session: moved } satisfies FromAdapter)
    return said()
  }
  peer.onclose = leave
  peer.onmessage = (order) => {
    // A newer bridge of this terminal has joined. This one says no more.
    if (order.chat === 'leave') leave()
    if (order.chat === 'submit' || order.chat === 'abort')
      process.stdout.write(JSON.stringify(order) + '\n')
  }
  const heard: Heard = { swaps: 0, queued: [] }
  let rest = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()!
    // Neither is waited for with a growing pile: a line without an end, a host that takes nothing.
    if (rest.length > most || peer.socket.writableLength > most) leave()
    for (const line of lines)
      try {
        for (const message of told(JSON.parse(line), heard)) peer.send(message)
      } catch {
        // Not a line of the mod's. The next one may be.
      }
  }
  // Claude Code is gone, or has unloaded the mod.
  peer.onclose = undefined
  await said()
}
