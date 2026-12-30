import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Socket } from 'node:net'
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
// version manager chooses it. One shell for all that is asked, so that a slow profile is paid once.
// `read` is given what was printed so far, and the first thing that it makes of it is the answer.
// A job that a login profile leaves running is not ours and stays, pipe and all. Only a shell that
// still runs when the time is up is ended, with whatever it started.
type Probe = { cwd: string; env: NodeJS.ProcessEnv; ms: number }
function asked<T>(shell: string, script: string, at: Probe, read: (said: string) => T | undefined) {
  return new Promise<T | undefined>((resolve) => {
    const child = spawn(shell, ['-lc', script], {
      cwd: at.cwd,
      env: at.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let said = ''
    let answered = false
    const answer = (found?: T) => {
      if (answered) return
      answered = true
      resolve(found)
      // From here on nothing of it keeps this process alive.
      child.unref()
      ;(child.stdout as Socket).unref()
    }
    const late = setTimeout(() => {
      answer()
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }, at.ms).unref()
    child.stdout.on('data', (data) => {
      if (answered) return
      if (said.length < 65_536) said += data
      const found = read(said)
      if (found !== undefined) answer(found)
    })
    child.on('error', () => {
      clearTimeout(late)
      answer()
    })
    child.on('exit', () => {
      clearTimeout(late)
      // What it printed last may still be on its way, and a job may hold the pipe open for good.
      if (answered || child.stdout.readableEnded) return answer()
      child.stdout.once('end', () => answer())
      setTimeout(answer, 200)
    })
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
// none. Whatever cannot be found out in `ms` is no chat, and a start as it always was.
export async function claudeStart(
  shell: string,
  program: string,
  dir: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  ms = 5000
): Promise<ClaudeStart> {
  let mod: string | undefined
  try {
    mod = written(dir, program)
  } catch {
    // Then there is no chat. An older Claude Code is still said to be one.
  }
  // Where no mod may come from a folder, Claude Code ends at the flag, here as at its start. The
  // flag takes its value with `=`: a wrapper of `claude` may let it have several, and then `plugin`
  // would be one of them. `command` as the start uses `exec`: neither is a function of the profile's.
  // The profile may have printed half a line or turned on `set -e`. Nothing that only one kind of
  // shell understands: a login shell may be fish.
  const lists =
    'command claude --plugin-dir="$NODIA_CLAUDE_MOD" plugin list >/dev/null && echo nodia-listed'
  const asks = `echo; echo nodia-asks; printenv ${unasked} || true; echo nodia-version; command claude --version`
  const read = (said: string): ClaudeStart | undefined => {
    const found = version.exec(said)
    if (!found) return
    const numbers = found.slice(2).map(Number)
    const differs = numbers.findIndex((part, index) => part !== oldest[index])
    if (differs >= 0 && numbers[differs] < oldest[differs]) return { chat: { why: 'old' } }
    if (mod && /^nodia-listed$/m.test(said.slice(found.index + found[0].length)))
      return { chat: {}, mod, asks: !found[1] }
  }
  const script = mod ? `${asks}; ${lists}` : asks
  const at = { cwd, env: { ...env, NODIA_CLAUDE_MOD: mod }, ms }
  return (await asked(shell, script, at, read)) ?? { chat: { why: 'off' } }
}
