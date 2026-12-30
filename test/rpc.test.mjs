import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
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

test('a failure in the background is an answer too, and says nothing of itself', async (t) => {
  const dir = mkdtempSync(join(homedir(), '.cache', 'nodia-rpc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const breaks = join(dir, 'breaks.cjs')
  writeFileSync(breaks, "setTimeout(() => { throw new Error('/home/person/secret') }, 300)")
  // Nobody has finished asking yet when it breaks.
  const child = spawn(process.execPath, ['--require', breaks, 'dist/nodia.cjs', 'rpc'], {
    env: { HOME: dir, PATH: process.env.PATH }
  })
  let said = ''
  for (const from of [child.stdout, child.stderr]) from.on('data', (chunk) => (said += chunk))
  const [code] = await once(child, 'close')
  const { ok, error } = JSON.parse(said)
  assert.deepEqual([code, ok, error.code], [1, false, 'crashed'])
  assert(error.remediation && !said.includes('secret'))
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

// A computer of its own whose programs cannot reach the outside.
function offline(t) {
  const cache = join(homedir(), '.cache')
  mkdirSync(cache, { recursive: true })
  const home = mkdtempSync(join(cache, 'nodia-rpc-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const guard = join(home, 'offline.cjs')
  writeFileSync(
    guard,
    `for (const name of ['http2', 'tls'])
  require('node:' + name).connect = () => {
    throw new Error('A test tried to reach the network')
  }`
  )
  const env = { HOME: home, PATH: process.env.PATH, NODE_OPTIONS: '--require ' + guard }
  return (args, input = '', more = {}) =>
    spawnSync(process.execPath, ['dist/nodia.cjs', ...args], {
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...env, ...more }
    })
}

test('settings answer a signed-out person, and refuse a change that is stale or not accepted', (t) => {
  const run = offline(t)
  const call = (request) =>
    JSON.parse(run(['rpc'], JSON.stringify({ version: 1, ...request })).stdout)
  const { settings, problem } = call({ method: 'settings.list' }).result
  assert.deepEqual([settings.map((s) => s.id), problem], [['away'], undefined])
  const [{ revision }] = settings
  const change = { method: 'settings.set', id: 'away', value: '1h', revision, accept: true }
  for (const wrong of [
    { accept: false },
    { accept: undefined },
    { value: '1 h' },
    { revision: 'x' }
  ])
    assert.equal(call({ ...change, ...wrong }).error.code, 'invalid_request')
  assert.equal(call({ method: 'power.get' }).result.awayMs, 4 * 60 * 60_000)
  assert.equal(call(change).result.settings[0].value, '1h')
  // The same revision again is somebody who has not seen that change.
  assert.equal(call({ ...change, value: '2h' }).error.code, 'plan_changed')
  assert.equal(call({ method: 'power.get' }).result.awayMs, 60 * 60_000)
})

test('the built file is the recipe of a VM only when Orca says so, and a create asks for whole fields', (t) => {
  const run = offline(t)
  const usage = run([])
  assert.equal(usage.status, 0)
  assert.equal(run(['--help'], '', { ORCA_VM_MODE: 'destroy' }).stdout, usage.stdout)
  const context = { ORCA_VM_MODE: 'destroy', ORCA_VM_INSTANCE_ID: 'one' }
  for (const [more, input] of [
    [{ ORCA_VM_MODE: 'restart' }, '{}'],
    [{ ORCA_VM_INSTANCE_ID: '' }, '{}'],
    [{}, ''],
    [{}, JSON.stringify({ schemaVersion: 1, mode: 'destroy', instanceId: 'two' })],
    [{}, JSON.stringify({ schemaVersion: 2, mode: 'destroy', instanceId: 'one' })]
  ]) {
    const refused = run([], input, { ...context, ...more })
    assert.deepEqual([refused.status, refused.stdout], [1, ''])
    assert.match(refused.stderr, /^[A-Za-z ]+\n$/)
  }
  const create = { method: 'workspace.create', target: { name: 'demo' }, operationId: 'new' }
  const accepted = { acceptPlugin: true, acceptCharges: true }
  for (const wrong of [
    { label: 'two\nlines' },
    { label: 'x'.repeat(81) },
    { setup: { ...accepted, awayMs: 5 } },
    { setup: { ...accepted, approval: 'yes' } },
    { setup: { approval: 'a'.repeat(64) } }
  ])
    assert.equal(rpc({ ...create, ...wrong }).error.code, 'invalid_request')
})
