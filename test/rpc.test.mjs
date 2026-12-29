import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

function rpc(request, home) {
  const proc = spawnSync(process.execPath, ['dist/nodia.cjs', 'rpc'], {
    input: JSON.stringify({ version: 1, ...request }),
    encoding: 'utf8',
    timeout: 5000,
    env: { HOME: home ?? homedir(), PATH: process.env.PATH }
  })
  assert.equal(proc.stderr, '')
  const response = JSON.parse(proc.stdout)
  assert.equal(response.version, 1)
  assert.equal(proc.status, response.ok ? 0 : 1)
  return response
}

test('reject incompatible clients and malformed consent before reading credentials', () => {
  const input = { method: 'setup.prepare', acceptPlugin: true }
  assert.equal(rpc({ ...input, version: 2 }).error.code, 'unsupported_version')
  assert.equal(rpc(input).error.code, 'invalid_request')
  const result = rpc({
    method: 'auth.login',
    login: { browser: true, token: 'private-value' },
    disconnect: false
  })
  assert.equal(result.error.code, 'invalid_request')
  assert(!JSON.stringify(result).includes('private-value'))
})

test('an old cancellation or instance cannot destroy replacement compute', (t) => {
  const cache = join(homedir(), '.cache')
  mkdirSync(cache, { recursive: true })
  const home = mkdtempSync(join(cache, 'nodia-rpc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const registry = join(home, '.nodia', 'workspaces')
  mkdirSync(registry, { recursive: true })
  const replacement = {
    version: 1,
    name: 'demo',
    workspaceId: 'ws-111111111111111111111111',
    createdAt: 1,
    project: home,
    state: 'running',
    target: { provider: 'ssh', host: 'unused.invalid' }
  }
  writeFileSync(join(registry, 'demo.json'), JSON.stringify(replacement))
  assert.equal(
    rpc(
      {
        method: 'portable.destroy',
        name: 'demo',
        expected: 'ws-222222222222222222222222',
        confirmLossOfWork: true
      },
      home
    ).error.code,
    'stale_instance'
  )
  const [registered] = rpc({ method: 'portable.list' }, home).result
  assert.equal(registered.workspaceId, replacement.workspaceId)
  assert(!('target' in registered || 'project' in registered))

  const hub = join(home, '.agentbox', 'hub')
  mkdirSync(hub, { recursive: true })
  writeFileSync(join(hub, 'token'), 'unused')
  const { workspaceId } = rpc({ method: 'workspace.identify', name: 'demo' }, home).result
  assert.equal(workspaceId, 'ws-2a97516c354b68848cdbd8f5')
  const dir = join(home, '.nodia', 'nodia-2a97516c354b68848cdbd8f5')
  mkdirSync(join(home, '.nodia'), { recursive: true })
  writeFileSync(dir + '.lock', String(process.pid))
  const cancellation = rpc(
    { method: 'workspace.cancel', target: { workspaceId }, operationId: 'first' },
    home
  )
  assert.equal(cancellation.error.code, 'busy')
  assert.equal(cancellation.error.retryable, true)
  rmSync(dir + '.lock')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'create-operation'), 'second')
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ boxId: 'b', sandboxId: 'new' }))
  const target = { workspaceId }
  assert.equal(
    rpc({ method: 'workspace.destroy', target, expected: 'b.old' }, home).error.code,
    'stale_instance'
  )
  assert.equal(
    rpc({ method: 'workspace.cancel', target: { name: 'demo' }, operationId: 'first' }, home).error
      .code,
    'stale_instance'
  )
})

test('checkpoint restore, credential sharing and irreversible discard require separate consent', () => {
  const target = { name: 'demo' }
  const expected = 'box.sandbox'
  const ref = 'cp-' + 'a'.repeat(32)
  const restore = { method: 'workspace.restore', target, expected, ref, operationId: 'once' }
  for (const body of [
    { ...restore, acceptSnapshot: true },
    { ...restore, acceptCharges: true },
    { ...restore, acceptCharges: true, acceptSnapshot: true, ref: '../wrong' },
    { method: 'checkpoint.create', target, expected },
    { method: 'checkpoint.remove', target, ref },
    { method: 'credentials.renew', target, expected, agent: 'codex' },
    { method: 'workspace.create', target, operationId: 'new', borrowing: { agents: ['claude'] } },
    { method: 'fleet.discard', id: expected },
    { method: 'portable.destroy', name: 'demo', expected: 'ws-111111111111111111111111' },
    { method: 'portable.destroy', name: 'demo', confirmLossOfWork: true },
    { method: 'portable.up', name: 'demo', provider: 'ssh', host: '-oProxyCommand=invalid' },
    { method: 'workspace.destroy', target, expected, confirmLossOfWork: true }
  ])
    assert.equal(rpc(body).error.code, 'invalid_request')
})

test('the client refuses a successful response with conflicting SSH instance identifiers', async () => {
  const { createClient, nodeClient } = await import('@swaplabs/nodia/sdk')
  const identify = await nodeClient('dist/nodia.cjs')({
    method: 'workspace.identify',
    name: 'demo'
  })
  const call = createClient(async () => ({
    code: 0,
    stdout: JSON.stringify({
      version: 1,
      ok: true,
      result: {
        ...identify,
        id: 'box.a',
        instanceId: 'box.b',
        directory: '/workspace',
        ssh: { host: 'host', port: 22, user: 'user', identityFile: 'file', proxyCommand: 'proxy' }
      }
    })
  }))
  await assert.rejects(
    call({ method: 'workspace.resume', target: identify, expected: 'box.a' }),
    /Invalid Nodia result/
  )
})
