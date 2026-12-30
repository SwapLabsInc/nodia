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

// What the `claude` of a login shell says of itself, where people put it on PATH. It gets two
// seconds, and whatever it started is gone afterwards.
function asked(shell: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    // Nothing that only one kind of shell understands: a login shell may be fish.
    const script = `echo nodia-asks; printenv ${unasked}; echo nodia-version; exec claude --version`
    const child = spawn(shell, ['-lc', script], {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let said = ''
    const done = (text: string) => {
      clearTimeout(timer)
      resolve(text)
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
      done('')
    }, 2000)
    child.stdout.on('data', (data) => {
      if (said.length < 65_536) said += data
    })
    child.on('error', () => done(''))
    child.on('close', (code) => done(code === 0 ? said : ''))
  })
}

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
  rmSync(making, { recursive: true, force: true })
  for (const [name, content] of files) {
    mkdirSync(dirname(join(making, name)), { recursive: true, mode: 0o700 })
    writeFileSync(join(making, name), content, { mode: 0o600 })
  }
  try {
    renameSync(making, folder)
  } catch (error) {
    rmSync(making, { recursive: true, force: true })
    // Another terminal was started at the same moment and made the same folder.
    if (!existsSync(folder)) throw error
  }
  return folder
}

// Once for each start. An older Claude Code would stop at a flag that it does not know, so it gets
// none.
export async function claudeStart(
  shell: string,
  program: string,
  dir: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ClaudeStart> {
  const said = await asked(shell, env)
  const found = /^nodia-asks\n(?:(.*)\n)?nodia-version\n(\d+)\.(\d+)\.(\d+)\b/m.exec(said)
  if (!found) return {}
  const version = found.slice(2).map(Number)
  const differs = version.findIndex((part, index) => part !== oldest[index])
  if (differs >= 0 && version[differs] < oldest[differs]) return { chat: { why: 'old' } }
  try {
    return { chat: {}, mod: written(dir, program), asks: !found[1] }
  } catch {
    return {}
  }
}
