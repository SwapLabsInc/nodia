import { AccessFault, terminalInfo, type TerminalInfo } from '../protocol/schema'
import { toBase64, hex, random } from '../protocol/bytes'
import { withoutReplies } from '../protocol/replies'
import type { HostInfo } from './host'
import { directory, load } from './store'
import { askHost, Terminals } from './terminals'

const detachKey = 0x1c

// Opens or rejoins a managed terminal from the person's own keyboard, over the provider's shell.
export async function runAgent(workspace: string, program: string, args: string[]) {
  const split = args.indexOf('--')
  const argv = split < 0 ? undefined : args.slice(split + 1)
  const options = split < 0 ? args : args.slice(0, split)
  const fresh = options.includes('--new')
  const word = options.find((o) => !o.startsWith('--'))
  const kind = terminalInfo.shape.kind.parse(
    argv ? 'task' : (word ?? 'shell')
  ) as TerminalInfo['kind']
  if (kind === 'task' && !argv?.length) throw new Error('Pass a command after --')
  const saved = load(workspace)
  const dir = directory(workspace)
  process.chdir(dir)
  const terminals = new Terminals(dir, saved.cwd, program)
  const { stdin, stdout } = process
  const size = () => ({
    cols: Math.min(500, Math.max(20, stdout.columns || 80)),
    rows: Math.min(300, Math.max(5, stdout.rows || 24))
  })
  const running = (await terminals.list()).filter((t) => t.state === 'running' && t.kind === kind)
  const existing = argv || fresh ? undefined : running.at(-1)
  // One that does not answer is left alone, and another one is started.
  const joined =
    existing && (await terminals.open(existing.terminal, existing.life).catch(() => {}))
  const start = async () => {
    const { terminal, life } = await terminals.create({ kind, argv, ...size() })
    return terminals.open(terminal, life)
  }
  const peer = joined || (await start())
  process.stderr.write(
    `${joined ? 'Rejoined' : 'Started'} ${kind}. It keeps running when you disconnect. Detach with Ctrl-\\ twice.\r\n`
  )
  const name = 'local:' + process.pid
  const ended = Promise.withResolvers<number>()
  let seen = 0
  let shown = Promise.resolve()
  // Where the next output begins. A program that was just started is shown from its first word.
  let next = joined ? undefined : 0
  const draw = (cursor: number, bytes: Uint8Array) => {
    seen++
    if (next !== undefined && cursor > next)
      process.stderr.write('\r\n[Some output was too much to keep and is missing here.]\r\n')
    next = cursor + bytes.length
    const drawn = Promise.withResolvers<void>()
    stdout.write(bytes, () => {
      peer.send({ do: 'ack', cursor: cursor + bytes.length })
      drawn.resolve()
    })
    shown = shown.then(() => drawn.promise)
  }
  // Old output that is drawn again asks this terminal once more what it was asked before. Right behind
  // it goes a question of ours: once its answer is here so are all the others, and none of them is
  // passed on. What comes after the old output is new, and so are the answers to it.
  let again = false
  let old = 0
  const receive = (cursor: number, bytes: Uint8Array) => {
    const part = again ? Math.min(bytes.length, Math.max(0, old - cursor)) : 0
    if (part) draw(cursor, bytes.subarray(0, part))
    if (old && cursor + part >= old) {
      old = 0
      stdout.write('\x1b[5n')
      setTimeout(() => (again = false), 2000).unref()
    }
    if (part < bytes.length) draw(cursor + part, bytes.subarray(part))
  }
  // Until it is known what of it is old, output waits.
  let early: [number, Uint8Array][] | undefined = []
  peer.ondata = (cursor, bytes) =>
    early ? void early.push([cursor, bytes]) : receive(cursor, bytes)
  // The program is over, and what it said last may still be on its way: the host sends more only as
  // this terminal keeps up. It answers in order, so an answer without anything new before it is the
  // end.
  const finish = async (code = 1) => {
    for (let before = -1; before !== seen; ) {
      before = seen
      await shown
      await askHost(peer, { do: 'info' })
    }
    ended.resolve(code)
  }
  let gone = false
  const over = (info?: HostInfo) => {
    if (info?.state !== 'exited' || gone) return
    gone = true
    void finish(info.exitCode).catch(() => ended.resolve(1))
  }
  // Whoever read this has had enough, as `head` has. The program goes on.
  stdout.on('error', () => ended.resolve(-1))
  peer.onmessage = (message) => over(message.info as HostInfo | undefined)
  peer.onclose = () => void shown.then(() => ended.resolve(1))
  // Before anything is drawn, or the terminal's answers to it would be echoed.
  if (stdin.isTTY) stdin.setRawMode(true)
  const attached = await askHost<{ cursor: number; shown: number; info: HostInfo }>(peer, {
    do: 'attach',
    name,
    ...size()
  })
  if (stdin.isTTY && stdout.isTTY && attached.shown > attached.cursor) {
    again = true
    old = attached.shown
  }
  const waiting = early
  early = undefined
  for (const [cursor, bytes] of waiting) receive(cursor, bytes)
  over(attached.info)
  await askHost(peer, { do: 'claim', name })
  await askHost(peer, { do: 'resize', name, ...size() })
  stdout.on('resize', () => peer.send({ do: 'resize', name, ...size() }))
  // One piece at a time. Somebody may have taken over on another device: typing here takes it back,
  // and then the same piece goes in, so that no command runs without its beginning.
  const put = async (data: Buffer) => {
    const message = { do: 'write', name, write: hex(random(8)), data: toBase64(data) }
    for (let tries = 0; tries < 3; tries++)
      try {
        return void (await askHost(peer, message))
      } catch (error) {
        if (!(error instanceof AccessFault && error.code === 'not_writer')) return
        // A terminal that answers by itself is nobody typing, and takes nothing over.
        if (!withoutReplies(data.toString('latin1'))) return
        await askHost(peer, { do: 'claim', name }).catch(() => {})
      }
  }
  let typing = Promise.resolve()
  let detaching = 0
  stdin.on('data', (data: Buffer) => {
    if (data.length === 1 && data[0] === detachKey) {
      if (Date.now() - detaching < 1000) return ended.resolve(-1)
      detaching = Date.now()
      return
    }
    if (again) {
      const text = data.toString('latin1')
      // Everything behind the answer to our own question is for the program.
      const [, before, after = ''] = /^(.*?)(?:\x1b\[0n(.*))?$/s.exec(text)!
      if (before.length < text.length) again = false
      data = Buffer.from(withoutReplies(before) + after, 'latin1')
      if (!data.length) return
    }
    typing = typing.then(() => put(data))
  })
  const code = await ended.promise
  if (stdin.isTTY) stdin.setRawMode(false)
  stdin.pause()
  peer.close()
  if (code === -1 && !gone) process.stderr.write('\r\nDetached. The program is still running.\r\n')
  process.exit(code === -1 ? 0 : code)
}
