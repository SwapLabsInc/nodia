import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { hex, random } from '../protocol/bytes'
import { chatLimits } from '../protocol/chat'
import { AccessFault, faults, terminalInfo, type TerminalInfo } from '../protocol/schema'
import { claudeStart, type ClaudeStart } from './chat/launch'
import { record, type HostInfo, type HostRecord, type Launch } from './host'
import { dial, type LocalPeer } from '../local/peer'
import { takeLock } from './store'

const maxTerminals = 32
type Kind = TerminalInfo['kind']

// Claude reports its own turns. The hook reaches only the terminal that started it.
function claudeSettings(program: string, asks?: boolean) {
  const run = (mode: string, more?: object) => [
    {
      hooks: [
        {
          type: 'command',
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(program)} ${mode}`,
          ...more
        }
      ]
    }
  ]
  const hook = (state: string) => run('hook ' + state)
  return JSON.stringify({
    hooks: {
      SessionStart: hook('idle'),
      UserPromptSubmit: hook('active'),
      PreToolUse: hook('active'),
      Stop: hook('idle'),
      StopFailure: hook('idle'),
      SessionEnd: hook('idle'),
      // Waits for an answer from a phone, and gives up by itself before Claude Code would end it.
      ...(asks ? { PermissionRequest: run('ask', { timeout: chatLimits.askMs / 1000 + 30 }) } : {})
    }
  })
}
function loginShell() {
  const candidates = [process.env.SHELL, userInfo().shell, '/bin/bash', '/bin/sh']
  return (
    candidates.find((path) => path && /^\/[\w./-]+$/.test(path) && existsSync(path)) ?? '/bin/sh'
  )
}
// Claude Code, with what was found out about it beforehand. What it is given comes in variables,
// and the command holds nothing but their names: a login shell such as fish has no `$0`.
export function claudeArgv(shell: string, program: string, start: ClaudeStart = {}) {
  const given = ['NODIA_CLAUDE_SETTINGS=' + claudeSettings(program, start.asks)]
  const flags = ['--settings "$NODIA_CLAUDE_SETTINGS"']
  if (start.mod) {
    given.push('NODIA_CLAUDE_MOD=' + start.mod)
    flags.push('--plugin-dir "$NODIA_CLAUDE_MOD"')
  }
  return ['/usr/bin/env', ...given, shell, '-lc', 'exec claude ' + flags.join(' ')]
}
function argvFor(kind: Exclude<Kind, 'task'>, program: string, start?: ClaudeStart) {
  const shell = loginShell()
  if (kind === 'shell') return [shell, '-l']
  // Through a login shell, because that is where people put these programs on PATH.
  if (kind === 'codex') return [shell, '-lc', 'exec codex']
  return claudeArgv(shell, program, start)
}

export class Terminals {
  constructor(
    private dir: string,
    private cwd: string,
    private program: string
  ) {}

  private records(): HostRecord[] {
    return readdirSync('t')
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => {
        try {
          return [record.parse(JSON.parse(readFileSync(join('t', name), 'utf8')))]
        } catch {
          return []
        }
      })
      .sort((a, b) => a.createdAt - b.createdAt)
  }
  async open(terminal: string, life?: string): Promise<LocalPeer> {
    let peer: LocalPeer
    try {
      peer = await dial(join('t', terminal.slice(3) + '.sock'))
    } catch {
      throw new AccessFault('not_found', 'This terminal is no longer running')
    }
    const { info } = await askHost<{ info: HostInfo }>(peer, { do: 'info' }).catch((error) => {
      peer.close()
      throw error
    })
    if (life !== undefined && info.life !== life) {
      peer.close()
      throw new AccessFault('stale_target', 'This terminal was restarted')
    }
    return peer
  }
  async list(): Promise<HostInfoOrLost[]> {
    return Promise.all(
      this.records().map(async (saved) => {
        try {
          const peer = await this.open(saved.terminal, saved.life)
          const { info } = await peer.ask<{ info: HostInfo }>({ do: 'info' })
          peer.close()
          return info
        } catch (error) {
          const { version: _version, exited, ...rest } = saved
          // It did not answer in time, and may well be running.
          if (error instanceof AccessFault && error.code === 'unavailable')
            return { ...rest, state: 'running', activity: 'unknown' }
          // No exit was recorded, so the program was cut off. That is not the same as finishing.
          return {
            ...rest,
            state: exited ? 'exited' : 'lost',
            activity: exited ? 'idle' : 'unknown'
          }
        }
      })
    )
  }
  // One after the other, whoever asks: the phones through the daemon, and each command at the computer.
  // Otherwise every one of them sees the last free place, and there are more than a list can hold.
  async create(...asked: Parameters<Terminals['begin']>): Promise<HostInfo> {
    for (let tries = 0; !takeLock('create.lock'); tries++) {
      if (tries === 100) throw new AccessFault('unavailable', 'Another terminal is being started')
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    try {
      return await this.begin(...asked)
    } finally {
      rmSync('create.lock', { force: true })
    }
  }
  private async begin(
    input: {
      kind: Kind
      title?: string
      argv?: string[]
      cols: number
      rows: number
      cwd?: string
    },
    // Throws when whoever asked may not have it any more. Asked last, because the rest takes time.
    allowed: () => void = () => {}
  ): Promise<HostInfo> {
    const existing = await this.list()
    const ended = existing.filter((t) => t.state !== 'running')
    while (existing.length >= maxTerminals) {
      const oldest = ended.shift()
      if (!oldest) throw new AccessFault('limit', 'Close a terminal first')
      existing.splice(existing.indexOf(oldest), 1)
      for (const suffix of ['json', 'sock', 'tty'])
        rmSync(join('t', `${oldest.terminal.slice(3)}.${suffix}`), { force: true })
    }
    // Found out before it runs, because afterwards nothing can be added to what it was started
    // with.
    const start =
      input.kind === 'claude' ? await claudeStart(loginShell(), this.program, this.dir) : undefined
    const argv = input.kind === 'task' ? input.argv : argvFor(input.kind, this.program, start)
    if (!argv?.length) throw new AccessFault('invalid', 'A task needs a command')
    const spec: Launch = {
      terminal: 'tm-' + hex(random(8)),
      life: 'lf-' + hex(random(8)),
      kind: input.kind,
      title:
        input.title ??
        { shell: 'Shell', claude: 'Claude', codex: 'Codex', task: 'Task' }[input.kind],
      argv,
      cwd: input.cwd ?? this.cwd,
      cols: input.cols,
      rows: input.rows,
      ...(start?.chat ? { chat: start.chat } : {})
    }
    allowed()
    const child = spawn(process.execPath, [this.program, 'host', this.dir], {
      cwd: this.dir,
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(spec))
    child.unref()
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const peer = await this.open(spec.terminal, spec.life).catch(() => undefined)
      if (!peer) continue
      const { info } = await peer.ask<{ info: HostInfo }>({ do: 'info' })
      peer.close()
      return info
    }
    throw new AccessFault('unavailable', 'The terminal did not start')
  }
}
export type HostInfoOrLost = Omit<HostInfo, 'state'> & { state: TerminalInfo['state'] }

// Only what a phone is told of a terminal. Whatever else its host says of it, now or in a later
// version, stays here: one more field and an app would refuse the whole list.
export function viewed(info: HostInfoOrLost, viewer: string): TerminalInfo {
  const { writer } = info
  const told = Object.fromEntries(
    Object.keys(terminalInfo.shape).flatMap((key) =>
      key in info ? [[key, info[key as keyof HostInfoOrLost]]] : []
    )
  ) as TerminalInfo
  return { ...told, writer: writer === undefined ? 'none' : writer === viewer ? 'you' : 'other' }
}

// Turns a host's refusal back into the fault it was.
export async function askHost<T>(peer: LocalPeer, message: Record<string, unknown>): Promise<T> {
  let reply: Record<string, unknown>
  try {
    reply = await peer.ask(message)
  } catch (error) {
    // One that does not answer in time may still run, and may have done what it was asked.
    if ((error as Error).message === 'timeout')
      throw new AccessFault('unavailable', 'This terminal does not answer')
    throw new AccessFault('not_found', 'This terminal is no longer running')
  }
  if (reply.error === undefined) return reply as T
  const code = faults.safeParse(reply.error)
  throw new AccessFault(code.success ? code.data : 'unavailable', String(reply.reason ?? 'refused'))
}
