import { AccessFault, terminalInfo, type TerminalInfo } from '../protocol/schema'
import { toBase64, hex, random } from '../protocol/bytes'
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
  const info = existing ?? (await terminals.create({ kind, argv, ...size() }))
  process.stderr.write(
    `${existing ? 'Rejoined' : 'Started'} ${kind}. It keeps running when you disconnect. Detach with Ctrl-\\ twice.\r\n`
  )
  const name = 'local:' + process.pid
  const peer = await terminals.open(info.terminal, info.life)
  const ended = Promise.withResolvers<number>()
  let seen = 0
  let shown = Promise.resolve()
  peer.ondata = (cursor, bytes) => {
    seen++
    const drawn = Promise.withResolvers<void>()
    stdout.write(bytes, () => {
      peer.send({ do: 'ack', cursor: cursor + bytes.length })
      drawn.resolve()
    })
    shown = shown.then(() => drawn.promise)
  }
  // The program is over, and what it said last may still be on its way: the host sends more only as
  // this terminal keeps up. It answers in order, so an answer without anything new before it is the
  // end.
  const finish = async (code = 1) => {
    for (let before = -1; before !== seen; ) {
      await shown
      before = seen
      await askHost(peer, { do: 'info' })
    }
    ended.resolve(code)
  }
  const over = (info?: HostInfo) =>
    info?.state === 'exited' && void finish(info.exitCode).catch(() => ended.resolve(1))
  peer.onmessage = (message) => over(message.info as HostInfo | undefined)
  peer.onclose = () => void shown.then(() => ended.resolve(1))
  const attached = await askHost<{ info: HostInfo }>(peer, { do: 'attach', name, ...size() })
  over(attached.info)
  await askHost(peer, { do: 'claim', name })
  await askHost(peer, { do: 'resize', name, ...size() })
  stdout.on('resize', () => peer.send({ do: 'resize', name, ...size() }))
  if (stdin.isTTY) stdin.setRawMode(true)
  let detaching = 0
  stdin.on('data', async (data: Buffer) => {
    if (data.length === 1 && data[0] === detachKey) {
      if (Date.now() - detaching < 1000) return ended.resolve(-1)
      detaching = Date.now()
      return
    }
    try {
      await askHost(peer, {
        do: 'write',
        name,
        write: hex(random(8)),
        data: toBase64(data)
      })
    } catch (error) {
      // Someone took over on another device. Typing here takes it back on the next key.
      if (error instanceof AccessFault && error.code === 'not_writer')
        await askHost(peer, { do: 'claim', name }).catch(() => {})
    }
  })
  const code = await ended.promise
  if (stdin.isTTY) stdin.setRawMode(false)
  stdin.pause()
  peer.close()
  if (code === -1) process.stderr.write('\r\nDetached. The program is still running.\r\n')
  process.exit(code === -1 ? 0 : code)
}
