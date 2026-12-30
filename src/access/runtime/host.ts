import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { fromBase64, type Bytes } from '../protocol/bytes'
import { AccessFault, activity, label, terminalInfo, type TerminalInfo } from '../protocol/schema'
import { LocalPeer } from '../local/peer'
import { durable } from '../local/files'

// One process per terminal. It owns the PTY, so the network side can crash or be upgraded freely.
export const launch = z.strictObject({
  terminal: terminalInfo.shape.terminal,
  life: terminalInfo.shape.life,
  kind: terminalInfo.shape.kind,
  title: label,
  argv: z.array(z.string()).min(1).max(256),
  cwd: z.string().min(1),
  cols: terminalInfo.shape.cols,
  rows: terminalInfo.shape.rows
})
export type Launch = z.infer<typeof launch>
export const record = z.strictObject({
  version: z.literal(1),
  ...launch.omit({ argv: true, cwd: true }).shape,
  createdAt: z.number().int().positive(),
  exitCode: z.number().int().optional(),
  exited: z.boolean()
})
export type HostRecord = z.infer<typeof record>
// Local view of a terminal. `writer` is resolved for each viewer before anything leaves the machine.
export type HostInfo = Omit<TerminalInfo, 'writer' | 'state'> & {
  state: 'running' | 'exited'
  writer?: string
  // The last accepted input from a person, for the activity report.
  inputAt?: number
  // When the agent in it last said that it works. An agent that was interrupted says nothing more.
  workedAt?: number
}

const scrollback = 1024 * 1024
const windowBytes = 256 * 1024
const chunkBytes = 32 * 1024
const keepExitedMs = 60 * 60_000
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"

type Viewer = {
  peer: LocalPeer
  name?: string
  sent: number
  acked: number
  attached: boolean
}

export async function hostTerminal(dir: string, spec: Launch) {
  process.chdir(dir)
  const base = join('t', spec.terminal.slice(3))
  const ttyFile = base + '.tty'
  const createdAt = Date.now()
  const chunks: Bytes[] = []
  let first = 0
  let end = 0
  // How far anybody's terminal has drawn it.
  let shown = 0
  let exitCode: number | undefined
  let exited = false
  let writer: string | undefined
  // Who typed and went away. It types again when it returns, unless somebody typed meanwhile.
  let left: string | undefined
  let inputAt: number | undefined
  let workedAt: number | undefined
  let { cols, rows } = spec
  // A supervised task is busy until it exits. An agent says so itself, and until its first word nothing
  // is known about it. A shell is never assumed busy.
  let state: z.infer<typeof activity> = spec.kind === 'task' ? 'active' : 'unknown'
  const viewers = new Set<Viewer>()
  const writes = new Map<string, string[]>()

  const save = () =>
    durable(
      base + '.json',
      JSON.stringify(
        record.parse({
          version: 1,
          terminal: spec.terminal,
          life: spec.life,
          kind: spec.kind,
          title: spec.title,
          cols,
          rows,
          createdAt,
          exitCode,
          exited
        })
      )
    )
  const info = (): HostInfo => ({
    terminal: spec.terminal,
    life: spec.life,
    kind: spec.kind,
    title: spec.title,
    state: exited ? 'exited' : 'running',
    exitCode,
    createdAt,
    cols,
    rows,
    writer,
    activity: exited ? 'idle' : state,
    inputAt,
    workedAt
  })
  const announce = () => {
    for (const viewer of viewers) viewer.peer.send({ info: info() })
  }

  // `script` from util-linux allocates the PTY. Nothing native has to be shipped or compiled.
  const command = [
    `stty rows ${rows} cols ${cols}`,
    `tty > ${quote(join(dir, ttyFile))}`,
    `cd ${quote(spec.cwd)}`,
    'exec ' + spec.argv.map(quote).join(' ')
  ].join(' && ')
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
  env.LANG ??= 'C.UTF-8'
  const child = spawn('/usr/bin/env', ['SHELL=/bin/sh', 'script', '-qfec', command, '/dev/null'], {
    cwd: dir,
    env: { ...env, NODIA_USER_SHELL: env.SHELL ?? '', NODIA_TERMINAL: join(dir, base + '.sock') },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  child.stdin.on('error', () => {})

  function pump(viewer: Viewer) {
    if (!viewer.attached) return
    while (viewer.sent < end && viewer.sent - viewer.acked < windowBytes) {
      // A viewer that fell behind the scrollback jumps forward. The cursor shows the gap.
      if (viewer.sent < first) viewer.sent = viewer.acked = first
      let at = first
      for (const chunk of chunks) {
        if (viewer.sent < at + chunk.length) {
          const piece = chunk.subarray(viewer.sent - at)
          viewer.peer.data(viewer.sent, piece)
          viewer.sent += piece.length
          break
        }
        at += chunk.length
      }
    }
  }
  child.stdout.on('data', (data: Buffer) => {
    for (let i = 0; i < data.length; i += chunkBytes)
      chunks.push(new Uint8Array(data.subarray(i, i + chunkBytes)))
    end += data.length
    while (end - first > scrollback && chunks.length > 1) first += chunks.shift()!.length
    for (const viewer of viewers) pump(viewer)
  })
  let finish: () => void
  const finished = new Promise<void>((resolve) => (finish = resolve))
  // Nobody is to come back to it once it was told to stop.
  let stopping = false
  child.on('close', (code) => {
    exited = true
    exitCode = code ?? undefined
    try {
      save()
    } catch {
      // A full disk. Whoever asks this process still hears how the program ended.
    }
    announce()
    setTimeout(finish, stopping ? 0 : keepExitedMs)
  })

  function resize(next: { cols: number; rows: number }) {
    if ((next.cols === cols && next.rows === rows) || exited) return
    ;({ cols, rows } = next)
    if (!existsSync(ttyFile)) return
    const tty = readFileSync(ttyFile, 'utf8').trim()
    if (/^\/dev\/pts\/\d+$/.test(tty))
      execFile('stty', ['-F', tty, 'rows', String(rows), 'cols', String(cols)], () => {})
    announce()
  }
  const dimensions = z.object({ cols: launch.shape.cols, rows: launch.shape.rows })
  const present = (name?: string) =>
    name !== undefined && [...viewers].some((v) => v.attached && v.name === name)

  function answer(viewer: Viewer, message: Record<string, unknown>): object | undefined {
    if (typeof message.name === 'string') viewer.name = message.name
    switch (message.do) {
      case 'info':
        return { info: info() }
      case 'attach': {
        const size = dimensions.parse(message)
        const wanted = typeof message.cursor === 'number' ? message.cursor : first
        // A cursor from the future belongs to another run of this terminal.
        const cursor = wanted < first || wanted > end ? first : wanted
        viewer.attached = true
        viewer.sent = viewer.acked = cursor
        // Take over quietly only when whoever was typing is no longer here.
        if (!present(writer) || writer === viewer.name || left === viewer.name) {
          writer = viewer.name
          left = undefined
          resize(size)
        }
        queueMicrotask(() => pump(viewer))
        queueMicrotask(announce)
        return { cursor, gap: wanted !== cursor, shown, info: info() }
      }
      case 'ack':
        viewer.acked = Math.min(viewer.sent, Math.max(viewer.acked, Number(message.cursor)))
        shown = Math.max(shown, viewer.acked)
        pump(viewer)
        return
      case 'claim':
        writer = viewer.name
        left = undefined
        queueMicrotask(announce)
        return { info: info() }
      case 'write': {
        if (exited) throw new AccessFault('stale_target', 'This program has ended')
        if (viewer.name === undefined || writer !== viewer.name) throw new AccessFault('not_writer')
        const seen = writes.get(viewer.name) ?? []
        const id = String(message.write)
        if (seen.includes(id)) return { duplicate: true }
        left = undefined
        writes.set(viewer.name, [...seen.slice(-255), id])
        child.stdin.write(fromBase64(String(message.data)))
        inputAt = Date.now()
        for (const other of viewers) if (!other.attached) other.peer.send({ info: info() })
        return { duplicate: false }
      }
      case 'resize':
        if (writer === viewer.name) resize(dimensions.parse(message))
        return {}
      case 'activity':
        // Sent by the hooks that this process gave the agent it started.
        if (spec.kind === 'claude' && !exited) {
          state = activity.parse(message.state)
          if (state === 'active') workedAt = Date.now()
          announce()
        }
        return {}
      case 'stop':
        stopping = true
        if (exited) finish()
        child.kill('SIGHUP')
        setTimeout(() => child.kill('SIGKILL'), 3000).unref()
        return {}
    }
    throw new AccessFault('invalid')
  }

  const server = createServer((socket) => {
    const viewer: Viewer = { peer: new LocalPeer(socket), sent: 0, acked: 0, attached: false }
    viewers.add(viewer)
    viewer.peer.onclose = () => {
      viewers.delete(viewer)
      // Whoever typed has gone. A device that is left alone with the terminal need not ask for it.
      const here = new Set([...viewers].flatMap((v) => (v.attached && v.name ? [v.name] : [])))
      if (present(writer) || here.size !== 1) return
      left ??= writer
      ;[writer] = here
      announce()
    }
    viewer.peer.onmessage = (message) => {
      try {
        const reply = answer(viewer, message)
        if (reply && message.id !== undefined) viewer.peer.send({ ...reply, re: message.id })
      } catch (error) {
        const code = error instanceof AccessFault ? error.code : 'invalid'
        const reason = error instanceof AccessFault ? error.message : 'invalid'
        if (message.id !== undefined) viewer.peer.send({ error: code, reason, re: message.id })
      }
    }
  })
  rmSync(base + '.sock', { force: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(base + '.sock', resolve)
  })
  chmodSync(base + '.sock', 0o600)
  save()
  await finished
  server.close()
  for (const viewer of viewers) viewer.peer.close()
  rmSync(base + '.sock', { force: true })
  rmSync(ttyFile, { force: true })
}
