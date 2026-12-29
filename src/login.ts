import type { Session } from '@tenkicloud/sandbox'
import type { Login } from './contract'
import { Fault } from './errors'
import { installLoginStatus } from './login-status'

// A single guest process owns publication, verification and rollback. The login only crosses stdin.
const install = String.raw`
const fs = require('node:fs')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { ok } = require('node:assert')
const home = process.env.HOME
process.chdir(home)
process.umask(0o077)
const undo = []
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false })
function directory(path) {
  if (!stat(path)) fs.mkdirSync(path, { mode: 0o700 })
  const entry = stat(path)
  ok(entry.isDirectory() && entry.uid === process.getuid())
}
function read(path) {
  const file = stat(path)
  if (!file) return null
  ok(file.isFile() && file.uid === process.getuid() && file.nlink === 1)
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    return fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
}
function replace(path, data, link) {
  const tmp = path + '.' + randomUUID()
  if (link) fs.symlinkSync(link, tmp)
  else fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
  try {
    fs.renameSync(tmp, path)
  } finally {
    if (stat(tmp)) fs.unlinkSync(tmp)
  }
}
function patch(path, changes, allowedLink) {
  const link = stat(path)?.isSymbolicLink() ? fs.readlinkSync(path) : null
  if (link) ok(link === allowedLink)
  const before = read(link || path)
  const obj = before ? JSON.parse(before) : {}
  ok(obj && typeof obj === 'object' && !Array.isArray(obj))
  const after = JSON.stringify({ ...obj, ...changes })
  replace(path, after)
  undo.push(() => {
    if (read(path) !== after) return
    if (link || before !== null) replace(path, before, link)
    else fs.unlinkSync(path)
  })
}
function status(agent, args) {
  const result = spawnSync(agent, args, {
    cwd: home, timeout: 15000, encoding: 'utf8', stdio: ['ignore','pipe','pipe']
  })
  ok(result.status === 0)
  return result
}
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  const { agent, email, accessToken } = input
  const dir = join(home, '.' + agent)
  directory(dir)
  const creds = join(home, '.agentbox-creds')
  const storage = join(creds, agent)
  directory(creds)
  directory(storage)
  if (agent === 'claude') {
    ok(!process.env.CLAUDE_CONFIG_DIR && !process.env.CLAUDE_CODE_OAUTH_TOKEN &&
       !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN)
    const { accountUuid, organizationUuid, expiresAt, subscriptionType } = input
    ok(expiresAt > Date.now() && (!input.scopes || input.scopes.includes('user:inference')))
    const auth = join(dir, '.credentials.json')
    const legacy = join(dir, '.config.json')
    const primary = join(home, '.claude.json')
    const profile = stat(legacy)?.size ? legacy : primary
    patch(profile, {
      hasCompletedOnboarding: true,
      oauthAccount: { emailAddress: email, accountUuid, organizationUuid }
    }, profile === primary ? join(dir, '_claude.json') : undefined)
    patch(auth, {
      nodia_login_revision: randomUUID(),
      claudeAiOauth: {
        accessToken, expiresAt, subscriptionType, accountUuid, organizationUuid,
        scopes: input.scopes ?? ['user:inference', 'user:profile']
      }
    }, join(storage, '.credentials.json'))
    const result = JSON.parse(status(agent, ['auth','status']).stdout)
    ok(result.loggedIn && result.authMethod === 'claude.ai' && result.email?.toLowerCase() === email.toLowerCase())
    if (organizationUuid) ok(result.orgId === organizationUuid)
    if (accountUuid && result.accountUuid) ok(result.accountUuid === accountUuid)
    ok(JSON.parse(read(auth)).claudeAiOauth.accessToken === accessToken)
  } else {
    ok(!process.env.CODEX_HOME || process.env.CODEX_HOME === dir)
    ok(!process.env.CODEX_API_KEY && !process.env.OPENAI_API_KEY)
    const { accountId, idToken } = input
    const auth = join(dir, 'auth.json')
    const claims = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'))
    const id = claims(idToken)
    const access = claims(accessToken)
    ok(access.exp * 1000 > Date.now())
    ok((id.email || id['https://api.openai.com/profile']?.email)?.toLowerCase() === email.toLowerCase())
    ok(access['https://api.openai.com/auth']?.chatgpt_account_id === accountId)
    if (id['https://api.openai.com/auth']?.chatgpt_account_id)
      ok(id['https://api.openai.com/auth'].chatgpt_account_id === accountId)
    const revision = randomUUID()
    patch(auth, {
      auth_mode: 'chatgpt', OPENAI_API_KEY: null,
      tokens: { id_token: idToken, access_token: accessToken, account_id: accountId, refresh_token: '' },
      last_refresh: new Date().toISOString(), nodia_login_revision: revision
    }, join(storage, 'auth.json'))
    const result = status(agent, ['login','status'])
    ok(/chatgpt/i.test(result.stdout + result.stderr))
    const installed = JSON.parse(read(auth))
    ok(installed.nodia_login_revision === revision && installed.tokens.access_token === accessToken &&
       installed.tokens.id_token === idToken && installed.tokens.account_id === accountId)
  }
  process.stdout.write('verified')
} catch {
  for (const restore of undo.reverse()) {
    try { restore() } catch {}
  }
  process.exitCode = 1
}
`

export async function installLogin(session: Session, login: Login) {
  if (session.state !== 'RUNNING') throw new Fault('not_running')
  try {
    await installLoginStatus(session)
    const result = await session.run(['node', '-e', install], {
      cwd: '/home/tenki',
      timeoutMs: 25000,
      stdin: new Blob([JSON.stringify(login)]).stream()
    })
    if (
      !result.timedOut &&
      result.exitCode === 0 &&
      Buffer.from(result.stdout).toString() === 'verified'
    )
      return { verified: true }
  } catch {
    // Transport failures can include process output.
  }
  throw new Fault('login_unverified')
}
