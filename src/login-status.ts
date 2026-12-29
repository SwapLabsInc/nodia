import type { Session } from '@tenkicloud/sandbox'
import { Fault } from './errors'

export const loginStatusPath = '/usr/local/bin/nodia-auth-status'

// Both CLIs can report a stored login after a shared access token has expired.
const probe = String.raw`#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const agent = process.argv[2]
if (agent !== 'claude' && agent !== 'codex') process.exit(2)
const claude = agent === 'claude'
const home = process.env.HOME
const path = claude
  ? join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json')
  : join(process.env.CODEX_HOME || join(home, '.codex'), 'auth.json')
try {
  const login = JSON.parse(readFileSync(path, 'utf8'))
  if (login.nodia_login_revision && !(claude ? login.claudeAiOauth.refreshToken : login.tokens.refresh_token)) {
    const expires = claude ? login.claudeAiOauth.expiresAt
      : JSON.parse(Buffer.from(login.tokens.access_token.split('.')[1], 'base64url')).exp * 1000
    if (!Number.isFinite(expires)) process.exit(2)
    if (expires <= Date.now()) process.exit(65)
  }
} catch (error) {
  if (error.code !== 'ENOENT') process.exit(2)
}
const result = spawnSync(agent, claude ? ['auth', 'status'] : ['login', 'status'],
  { stdio: 'ignore', timeout: 9000 })
process.exit(result.status === 0 || result.status === 1 ? result.status : 2)
`

export async function installLoginStatus(session: Session) {
  const result = await session.exec(
    [
      '/bin/sh',
      '-ec',
      'tmp=$(mktemp /usr/local/bin/.nodia-auth-XXXXXXXX); printf "%s" "$1" > "$tmp"; chmod 755 "$tmp"; mv -f "$tmp" "$2"',
      'nodia',
      probe,
      loginStatusPath
    ],
    { user: 'root', timeoutMs: 10000 }
  )
  if (result.status !== 'SUCCEEDED' || result.exitCode !== 0) throw new Fault('login_unverified')
}
