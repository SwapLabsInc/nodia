import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ChatPlan } from './seam'

// How Claude Code is started so that its terminal can have a chat: with our mod, for this session
// only, and with the hook that asks a phone. Whatever cannot be found out beforehand leaves the
// start exactly as it was without a chat.

// The mod's files by their place in its folder, as the build read them from `claude-mod`.
declare const NODIA_CLAUDE_MOD: Record<string, string>

// The first version whose mods hear the conversation, the session's state and its swaps.
const oldest = [2, 1, 339]
// With this set Claude Code asks nobody, and any `PermissionRequest` hook would switch that off.
const unasked = 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS'

export type ClaudeStart = {
  // What the terminal's host is told. Missing when nothing is known.
  chat?: ChatPlan
  // The folder for `--plugin-dir`.
  mod?: string
  // Whether the hook that waits for an answer is added to the settings.
  asks?: boolean
}

// The `claude` of a login shell, where people put it on PATH, and in the project's folder, where a
// version manager chooses it. It gets two seconds, and whatever it started is gone afterwards. What
// it printed is `enough` at once: a login profile may leave a job running that keeps the pipe open.
type Probe = { cwd: string; env: NodeJS.ProcessEnv; enough?: RegExp }
function run(shell: string, script: string, { cwd, env, enough }: Probe) {
  return new Promise<{ said: string; code?: number | null }>((resolve) => {
    const child = spawn(shell, ['-lc', script], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', enough ? 'pipe' : 'ignore', 'ignore']
    })
    let said = ''
    const done = (code?: number | null) => {
      clearTimeout(timer)
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
      resolve({ said, code })
    }
    const timer = setTimeout(done, 2000)
    child.stdout?.on('data', (data) => {
      if (said.length < 65_536) said += data
      if (enough!.test(said)) done(0)
    })
    child.on('error', () => done())
    child.on('exit', done)
  })
}
const version = /^nodia-asks\n(?:(.*)\n)?nodia-version\n(\d+)\.(\d+)\.(\d+)\b.*\n/m

// Claude Code watches a mod's folder and loads it again when a file changes, and it writes its own
// type files beside it. So the folder is the runtime's and never the checkout's, it is named after
// what it holds, and one that is there is never written again: an update gets a new one.
function written(dir: string, program: string): string {
  const files = Object.entries({
    ...NODIA_CLAUDE_MOD,
    'hooks/bridge.js': `export const bridge = ${JSON.stringify([process.execPath, program, 'bridge'])}\n`
  }).sort()
  const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16)
  const folder = join(dir, 'mods', hash)
  if (existsSync(folder)) return folder
  // Complete under another name first: Claude Code must never find half a mod.
  const making = `${folder}.${process.pid}.tmp`
  try {
    rmSync(making, { recursive: true, force: true })
    for (const [name, content] of files) {
      mkdirSync(dirname(join(making, name)), { recursive: true, mode: 0o700 })
      writeFileSync(join(making, name), content, { mode: 0o600 })
    }
    renameSync(making, folder)
  } catch (error) {
    // Unless another terminal was started at the same moment and made the same folder.
    if (!existsSync(folder)) throw error
  } finally {
    rmSync(making, { recursive: true, force: true })
  }
  return folder
}

// Once for each start, in the folder where it will run. An older Claude Code would stop at a flag
// that it does not know, and so would one whose organisation allows no mods from a folder: they get
// none. Whatever cannot be found out is no chat, and a start as it always was.
export async function claudeStart(
  shell: string,
  program: string,
  dir: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ClaudeStart> {
  const off: ClaudeStart = { chat: { why: 'off' } }
  // Nothing that only one kind of shell understands: a login shell may be fish.
  const asks = `echo nodia-asks; printenv ${unasked}; echo nodia-version; exec claude --version`
  const found = version.exec((await run(shell, asks, { cwd, env, enough: version })).said)
  if (!found) return off
  const numbers = found.slice(2).map(Number)
  const differs = numbers.findIndex((part, index) => part !== oldest[index])
  if (differs >= 0 && numbers[differs] < oldest[differs]) return { chat: { why: 'old' } }
  try {
    const mod = written(dir, program)
    // Where no mod may come from a folder, Claude Code ends at the flag, here as at its start.
    const lists = 'exec claude --plugin-dir "$NODIA_CLAUDE_MOD" plugin list'
    const listed = await run(shell, lists, { cwd, env: { ...env, NODIA_CLAUDE_MOD: mod } })
    return listed.code === 0 ? { chat: {}, mod, asks: !found[1] } : off
  } catch {
    return off
  }
}
