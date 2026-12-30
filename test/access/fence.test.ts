import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { accept } from '../../src/access/protocol/channel'
import { identity, importKeys, routeId } from '../../src/access/protocol/keys'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { sign } from '../../src/access/protocol/signed'
import { startRelay } from '../../src/access/relay/server'
import { computer } from './owner-computer'
import { actor, targetOf } from './network'

test('a machine whose lease is held elsewhere is not touched until the holder lets go', async (t) => {
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const pc = computer(url)
  t.after(() => pc.close())
  // The command line dials the provider as soon as it has any token, even a made-up one. Every
  // program that this test starts therefore begins with the way out closed.
  const offline = join(pc.root, 'offline.cjs')
  writeFileSync(
    offline,
    `for (const name of ['http2', 'tls'])
  require('node:' + name).connect = () => {
    throw new Error('A test tried to reach the network')
  }`
  )
  pc.env.NODE_OPTIONS = '--require ' + offline
  // A stand-in for the local AgentBox hub that records every request to change something.
  const changes: string[] = []
  const hub = createServer((request, response) => {
    if (request.method !== 'GET') changes.push(request.url!)
    const box = { id: 'box1', provider: 'tenki', sandboxId: 'sb1', name: 'nodia-' + 'a'.repeat(24) }
    response.end(JSON.stringify(request.method === 'GET' ? box : { ok: true }))
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  t.after(() => hub.close())
  mkdirSync(join(pc.home, '.agentbox', 'hub'), { recursive: true })
  writeFileSync(join(pc.home, '.agentbox', 'hub', 'token'), 'local')
  const machine = join(pc.home, '.nodia', 'nodia-' + 'a'.repeat(24))
  mkdirSync(machine, { recursive: true })
  const at = Date.now() + 600_000
  writeFileSync(
    join(machine, 'state.json'),
    JSON.stringify({ boxId: 'box1', sandboxId: 'sb1', limitAt: at, idleAt: at })
  )

  const env = {
    AGENTBOX_RELAY_PORT: String((hub.address() as AddressInfo).port),
    LUXOR_AUTH_TOKEN: 'lx_unused'
  }
  const call = async (request: object) => {
    const { stdout } = await pc.nodia(['rpc'], {
      input: JSON.stringify({ version: 1, ...request }),
      env
    })
    return JSON.parse(stdout)
  }
  const pause = () =>
    call({
      method: 'workspace.pause',
      target: { workspaceId: 'ws-' + 'a'.repeat(24) },
      expected: 'box1.sb1'
    })
  const working = () => call({ method: 'workspace.activity', active: ['box1.sb1'] })

  assert.equal((await pause()).ok, true)
  assert.deepEqual(changes.splice(0), ['/api/v1/boxes/box1/pause'])

  const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
  await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
  const holder = await actor()
  const dir = join(pc.home, '.nodia', 'access')
  const target = { ...targetOf(1), workspace: 'ws-' + 'a'.repeat(24) }
  writeFileSync(
    join(dir, 'delegations.json'),
    JSON.stringify({
      version: 1,
      delegations: [{ ...target, instance: 'box1.sb1', authority: holder.me.key, epoch: 3 }]
    })
  )
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  const authority = { key: holder.me.key, seal: holder.seal, policies: [], acknowledged: 1 }
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, relay: url, authority }))

  // Nobody answers: refuse, say so, and change nothing.
  const refused = await pause()
  assert.equal(refused.error.code, 'delegated')
  assert.deepEqual((await working()).result.pending, ['box1.sb1'])
  assert.deepEqual(changes, [])

  const secrets = JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8'))
  const routing = await identity((await importKeys(secrets.routing[0].keys)).sign)
  const route = await routeId(routing.key)
  const ticket = await sign(
    'route-ticket',
    {
      route,
      peer: holder.me.key,
      role: 'authority',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000
    },
    routing
  )
  const heard: string[] = []
  const link = await connectRelay({
    url,
    identity: holder.me,
    ticket,
    incoming: (pipe) =>
      void accept<'authority'>(pipe, holder.me, () => ({
        welcome: { software: 'test' },
        callers: () => ['owner'],
        handlers: {
          reclaim: () => {
            heard.push('reclaim before ' + changes.length)
            return { lease: { epoch: 4, protected: 'none' } }
          },
          activity: ({ kind }) => {
            heard.push(kind)
            return { epoch: 3, protected: 'active' }
          }
        }
      })).catch(() => {})
  })
  t.after(() => link.close())
  // An Orca chat keeps protecting the machine, now through whoever holds the lease.
  assert.deepEqual((await working()).result.pending, [])
  assert.deepEqual(changes, [])
  assert.equal((await pause()).ok, true)
  assert.deepEqual(heard, ['working', 'reclaim before 0'])
  assert.deepEqual(changes, ['/api/v1/boxes/box1/pause'])
  assert.equal(
    JSON.parse(readFileSync(join(dir, 'delegations.json'), 'utf8')).delegations[0].epoch,
    4
  )
})
