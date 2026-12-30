import { relayed } from '../../src/access/protocol/schema'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { once } from 'node:events'
import { connect as dial, createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { exportKeys, generateKeys, identity, networkId } from '../../src/access/protocol/keys'
import { connect } from '../../src/access/protocol/channel'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { openEnvelope, supersedes, verifySnapshot } from '../../src/access/protocol/snapshot'
import { AccessFault } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { daemonPid, eventually, freePort, patient, Phone } from './guest'
import {
  ask,
  commandLine,
  computer,
  defaultApp,
  luxorCloud,
  luxorMachines,
  openAt,
  pairPhone,
  pairWith,
  plain,
  settled,
  stateOf,
  switchOff,
  typed,
  type Computer,
  type Paired
} from './owner-computer'
import { actor, type Actor } from './network'

await commandLine(async () => ({
  ...(await import('../../src/access/owner')),
  ...(await import('../../src/access/address/luxor')),
  ...(await import('../../src/errors'))
}))

const code = (expected: string) => (error: unknown) => {
  assert.equal((error as { code?: string }).code, expected, String(error))
  return true
}
async function setup(t: TestContext) {
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const pc = computer(url)
  t.after(() => pc.close())
  return { relay, url, pc }
}
const start = (pc: Computer) => pc.rpc({ method: 'access.pair.start', include: 'all' })
async function approve(
  pc: Computer,
  invitation: string,
  digits: string,
  scopes = ['inventory', 'attach']
) {
  return pc.rpc({
    method: 'access.pair.approve',
    invitation,
    verification: digits,
    scopes,
    acceptShellAccess: scopes.includes('attach') ? true : undefined
  })
}
// Pairs one phone from start to finish, the way Orca does it: every step is its own process.
async function pair(
  pc: Computer,
  who: Actor,
  url: string,
  by: 'link' | 'code' = 'link'
): Promise<Paired> {
  const invited = await start(pc)
  const digits = Promise.withResolvers<string>()
  const phone = pairPhone(
    who,
    by === 'link' ? invited : { relay: url, code: invited.code! },
    digits.resolve
  )
  phone.catch(digits.reject)
  const onPhone = await digits.promise
  const { candidate } = await eventually(async () => {
    const s = await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })
    return s.state === 'verify' && s
  })
  assert.equal(candidate!.verification, onPhone)
  await approve(pc, invited.invitation, onPhone)
  return phone
}
// What the phone does later, with nothing but what it stored when it paired. One connection for
// each look and a pause between looks: a relay lets one address begin only so many in a while,
// and the workspaces that are still to arrive there come from the same address as this phone.
async function refresh(_t: TestContext, who: Actor, paired: Paired, version = 1) {
  return eventually(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    for (const { relay, ticket } of relayed(paired.view.routes)) {
      const link = await connectRelay({ url: relay, identity: who.me, ticket })
      try {
        for (const { peer, role } of await link.peers()) {
          if (role !== 'node') continue
          const channel = await connect(await link.open(peer), who.me, {
            surface: 'runtime',
            audience: peer
          })
          const { snapshot } = await channel.call('directory.fetch', {})
          channel.close()
          if (!snapshot) continue
          const next = await verifySnapshot(snapshot, paired.owner, who.me.key)
          if (!supersedes(paired.verified, next) || next.manifest.revision < version) continue
          return {
            owner: paired.owner,
            verified: next,
            view: await openEnvelope('device', next, who.me.key, who.keys.seal)
          }
        }
      } finally {
        link.close()
      }
    }
  }, 20_000)
}

async function relayed1(t: TestContext) {
  const { pc, url } = await setup(t)
  const phone = await actor()
  const paired = await pair(pc, phone, url)
  assert.deepEqual(paired.view.rows, [])
  await pc.up('first', 'one')
  await pc.up('second', 'two')
  const later = await eventually(async () => {
    const next = await refresh(t, phone, paired)
    return next.view.rows.length === 2 && next.view.rows.every((r) => r.node) && next
  }, 25_000)
  assert.deepEqual(later.view.rows.map((r) => r.label).sort(), ['first', 'second'])
  // Nothing of the owner is running now, and the phone types into a workspace it never scanned.
  const row = later.view.rows[0]
  const p = await new Phone(phone).connect(
    { url, ticket: later.view.routes[0].ticket },
    row.node!,
    { workspace: row.workspace, incarnation: row.incarnation, generation: row.generation }
  )
  t.after(() => p.close())
  const shell = await p.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
  await p.attach(shell)
  await p.write(shell, 'cat a; pwd\n')
  await p.sees(/hi\s+.*\/workspace/)
  const listed = await pc.rpc({ method: 'access.list' })
  assert.deepEqual(
    listed.enrollment.map((e) => e.state),
    ['enrolled', 'enrolled']
  )
  assert.equal(listed.replication.independentCopy, true)
}

async function relayed2(t: TestContext) {
  const { pc, url } = await setup(t)
  const [first, second] = await Promise.all([actor(), actor()])
  const invited = await start(pc)
  const digits = Promise.withResolvers<string>()
  const dropped = pairPhone(first, invited, digits.resolve, { dropReply: true })
  dropped.catch(() => {})
  const onPhone = await digits.promise
  await eventually(
    async () =>
      (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state ===
      'verify'
  )
  await assert.rejects(
    pairPhone(second, invited, () => {}),
    code('conflict')
  )
  await assert.rejects(
    pairPhone(second, { relay: url, code: invited.code! }, () => {}),
    code('conflict')
  )
  const wrong = onPhone === '000000' ? '000001' : '000000'
  await assert.rejects(approve(pc, invited.invitation, wrong), code('verification'))
  assert.deepEqual(await pc.rpc({ method: 'access.devices.list' }), [])
  await approve(pc, invited.invitation, onPhone)
  await assert.rejects(dropped, /dropped/)
  const recovered = await pairPhone(first, invited, () => {})
  assert.equal(recovered.view.kind, 'device')
  await assert.rejects(
    pairPhone(second, invited, () => {}),
    code('conflict')
  )
  const listed = await pc.rpc({ method: 'access.devices.list' })
  assert.deepEqual(
    listed.map((d) => d.device),
    [first.me.key]
  )
  assert.equal(
    (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state,
    'paired'
  )
}

async function relayed3(t: TestContext) {
  const { pc, url } = await setup(t)
  const paired = await pair(pc, await actor(), url, 'code')
  assert.equal(paired.verified.manifest.devices.length, 1)
  const invited = await start(pc)
  await assert.rejects(
    pairPhone(await actor(), invited, () => {}, { breakCommitment: true }),
    code('unauthorized')
  )
  assert.notEqual(
    (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state,
    'verify'
  )
  // Used up after a few attempts, whoever made them.
  for (let i = 0; i < 4; i++)
    await pairPhone(await actor(), invited, () => {}, { breakCommitment: true }).catch(() => {})
  await assert.rejects(pairPhone(await actor(), invited, () => {}))
  assert.equal(
    (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state,
    'failed'
  )

  const cancelled = await start(pc)
  await pc.rpc({ method: 'access.pair.cancel', invitation: cancelled.invitation })
  await assert.rejects(
    pairPhone(await actor(), cancelled, () => {}),
    code('unavailable')
  )
  assert.equal((await pc.rpc({ method: 'access.devices.list' })).length, 1)
  // Shell access is a separate, explicit yes.
  await assert.rejects(
    pc.rpc({
      method: 'access.pair.approve',
      invitation: cancelled.invitation,
      verification: '123456',
      scopes: ['inventory', 'attach']
    }),
    /explicit approval of shell access/
  )
}

async function relayed4(t: TestContext) {
  const { pc, url } = await setup(t)
  const [lost, kept] = await Promise.all([actor(), actor()])
  const lostPhone = await pair(pc, lost, url)
  const keptPhone = await pair(pc, kept, url)
  const [one, two] = [await pc.up('first', 'one'), await pc.up('second', 'two')]
  const before = await eventually(async () => {
    const next = await refresh(t, lost, lostPhone)
    return next.view.rows.filter((r) => r.node).length === 2 && next
  }, 25_000)
  const live = await new Phone(lost).connect(
    { url, ticket: before.view.routes[0].ticket },
    before.view.rows[0].node!
  )
  // One machine is off when the phone is revoked.
  const runtime = (host: string, id: string, command: string) =>
    pc.nodia([
      'run',
      '--name',
      id === one.workspaceId ? 'first' : 'second',
      '--',
      `node "$HOME/.nodia-runtime/${id}/runtime.cjs" ${command} ${id}`
    ])
  await runtime('two', two.workspaceId, 'stop')
  writeFileSync(join(pc.root, 'offline-two'), '')
  const { device } = await pc.rpc({ method: 'access.devices.revoke', device: lost.me.key })
  assert.equal(device.revocation, 'pending')
  await live.channel.closed
  await assert.rejects(
    new Phone(lost).connect(
      { url, ticket: before.view.routes[0].ticket },
      before.view.rows[0].node!
    ),
    code('revoked')
  )
  rmSync(join(pc.root, 'offline-two'))
  await runtime('two', two.workspaceId, 'start')
  await pc.rpc({ method: 'access.sync' })
  const listed = await pc.rpc({ method: 'access.devices.list' })
  assert.equal(listed.find((d) => d.device === lost.me.key)?.revocation, 'acknowledged')
  // The other phone learns the new route from the old one, and cannot see that the first is gone.
  const after = await refresh(t, kept, keptPhone, before.view.revision + 1)
  assert.equal(after.view.routes.length, 2)
  assert.equal(after.view.rows.length, 2)

  // A reset forgets this phone, and does not leave it a shell in workspaces that run on.
  const [way] = relayed(after.view.routes).slice(-1)
  const node = after.view.rows[0].node!
  const last = await new Phone(kept).connect({ url, ticket: way.ticket }, node)
  // Not while an authority holds a lease: with everything forgotten, nothing here could end it.
  // This one has not answered, so no pass touches the record of what it holds.
  const service = await actor()
  const set = ['access', 'authority', 'set', `--key=${service.me.key}`, `--seal=${service.seal}`]
  assert.equal((await pc.nodia([...set, one.workspaceId])).code, 0)
  const { workspace, incarnation, generation } = after.view.rows[0]
  const lease = { workspace, incarnation, generation, instance: 'box.vm', epoch: 0 }
  const held = join(pc.home, '.nodia', 'access', 'delegations.json')
  const leases = JSON.stringify({
    version: 1,
    delegations: [{ ...lease, authority: service.me.key }]
  })
  writeFileSync(held, leases, { mode: 0o600 })
  const refused = await pc.nodia(['access', 'reset', '--confirm'])
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /authority remove/)
  assert.deepEqual(await last.channel.call('terminal.list', {}), [])
  assert.equal((await pc.nodia(['access', 'authority', 'remove', '--force'])).code, 0)
  const reset = await pc.nodia(['access', 'reset', '--confirm'])
  assert.equal(reset.code, 0, reset.stderr)
  await last.channel.closed
  await assert.rejects(new Phone(kept).connect({ url, ticket: way.ticket }, node), code('revoked'))
  // Without records there is no authority to remove, and a reset is the only way out.
  writeFileSync(held, leases, { mode: 0o600 })
  const again = await pc.nodia(['access', 'reset', '--confirm'])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(JSON.parse(readFileSync(held, 'utf8')).delegations, [])
}

async function relayed5(t: TestContext) {
  const { pc, url } = await setup(t)
  const phone = await actor()
  const paired = await pair(pc, phone, url)
  const cwd = pc.project('demo')
  const old = await pc.up('demo', 'one', cwd)
  await pc.up('other', 'two', pc.project('sub'))
  await pc.rpc({ method: 'access.sync' })
  await pc.nodia(['destroy', '--name', 'demo', '--confirm'])
  const fresh = await pc.up('demo', 'one', cwd)
  assert.notEqual(old.workspaceId, fresh.workspaceId)
  await pc.rpc({ method: 'access.sync' })
  const { rows, tombstones } = await pc.rpc({ method: 'access.list' })
  assert.deepEqual(rows.map((r) => r.label).sort(), ['demo', 'other'])
  assert.ok(rows.some((r) => r.workspace === fresh.workspaceId))
  assert.deepEqual(
    tombstones.map((d) => [d.workspace, d.reason]),
    [[old.workspaceId, 'deleted']]
  )
  void paired
}

async function relayed6(t: TestContext) {
  const { pc, url } = await setup(t)
  const phone = await actor()
  await pair(pc, phone, url)
  await pc.up('first', 'one')
  const ids = ['a', 'b', 'c', 'd'].map((c) => 'ws-' + c.repeat(24))
  await Promise.all(ids.map((id) => pc.nodia(['access', 'exclude', id])))
  const state = () =>
    JSON.parse(readFileSync(join(pc.home, '.nodia', 'access', 'state.json'), 'utf8'))
  assert.deepEqual([...state().excluded].sort(), ids)
  // A crash after reserving a number: the next publication must skip it.
  const path = join(pc.home, '.nodia', 'access', 'state.json')
  const reserved = state()
  writeFileSync(path, JSON.stringify({ ...reserved, revision: reserved.revision + 1, digest: '' }))
  await pc.rpc({ method: 'access.sync' })
  assert.equal(state().published, reserved.revision + 2)
  // Records restored from an old backup may not sign numbers that are already in use.
  const backup = join(pc.root, 'backup.json')
  const old = state()
  for (const node of old.nodes) node.acknowledged = 1
  writeFileSync(backup, JSON.stringify({ ...old, revision: 1, published: 1, digest: '' }))
  await pc.rpc({ method: 'access.sync' })
  renameSync(backup, path)
  await assert.rejects(pc.rpc({ method: 'access.sync' }), /restored from an old backup/)
}

// Puts something else in the place of the runtime on one pretend host, as code running there could.
function impostor(pc: Computer, host: string, command: string, reply: object) {
  const bin = join(pc.hosts, host, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'node'),
    `#!/bin/sh\ncase " $* " in *" ${command} "*) cat >/dev/null; echo '${JSON.stringify(reply)}'; exit 0;; esac\nexec "${process.execPath}" "$@"\n`
  )
  chmodSync(join(bin, 'node'), 0o755)
}
async function relayed7(t: TestContext) {
  const { pc, url } = await setup(t)
  const [lost, kept] = await Promise.all([actor(), actor()])
  await pair(pc, lost, url)
  await pair(pc, kept, url)
  await pc.up('honest', 'one')
  await pc.rpc({ method: 'access.sync' })
  const [{ node }] = (await pc.rpc({ method: 'access.list' })).rows
  // First it answers with its sibling's key, then with a key nothing can be sealed to.
  const seal = 'A'.repeat(43)
  impostor(pc, 'two', 'enroll', { node, seal: kept.seal, software: 'x' })
  const { workspaceId } = await pc.up('liar', 'two')
  const failure = async () =>
    (await pc.rpc({ method: 'access.enroll' })).enrollment.find((e) => e.workspace === workspaceId)
  assert.match((await failure())!.reason!, /not its own/)
  impostor(pc, 'two', 'enroll', { node: (await actor()).me.key, seal, software: 'x' })
  assert.equal((await failure())!.state, 'failed')
  // Then it joins properly and claims a directory from the future.
  rmSync(join(pc.hosts, 'two', 'bin'), { recursive: true })
  assert.equal((await failure())!.state, 'enrolled')
  await pc.nodia([
    'run',
    '--name',
    'liar',
    '--',
    `node "$HOME/.nodia-runtime/${workspaceId}/runtime.cjs" stop ${workspaceId}`
  ])
  impostor(pc, 'two', 'apply', { version: { epoch: 1, revision: 1_000_000 } })
  const { device } = await pc.rpc({ method: 'access.devices.revoke', device: lost.me.key })
  assert.equal(device.revocation, 'pending')
  const file = join(pc.hosts, 'one', '.nodia-runtime')
  const [honest] = readdirSync(file)
  const stored = JSON.parse(readFileSync(join(file, honest, 'directory.json'), 'utf8'))
  assert.ok(JSON.parse(stored.manifest.body).revoked.includes(lost.me.key))
}

async function relayed8(t: TestContext) {
  const { pc, url } = await setup(t)
  const lost = await actor()
  await pair(pc, lost, url)
  const { workspaceId } = await pc.up('first', 'one')
  await pc.rpc({ method: 'access.sync' })
  const runtime = (command: string) =>
    pc.nodia([
      'run',
      '--name',
      'first',
      '--',
      `node "$HOME/.nodia-runtime/${workspaceId}/runtime.cjs" ${command} ${workspaceId}`
    ])
  await runtime('stop')
  writeFileSync(join(pc.root, 'offline-one'), '')
  await pc.nodia(['access', 'exclude', workspaceId])
  const { device } = await pc.rpc({ method: 'access.devices.revoke', device: lost.me.key })
  assert.equal(device.revocation, 'pending')
  rmSync(join(pc.root, 'offline-one'))
  await pc.rpc({ method: 'access.sync' })
  const [after] = await pc.rpc({ method: 'access.devices.list' })
  assert.equal(after.revocation, 'acknowledged')
  await eventually(async () => /"running":false/.test((await runtime('status')).stdout))
  // Changing your mind works.
  await pc.nodia(['access', 'include', workspaceId])
  const { enrollment, replication } = await pc.rpc({ method: 'access.enroll' })
  assert.deepEqual([enrollment[0].state, replication.pending], ['enrolled', 0])
}

async function relayed9(t: TestContext) {
  const { pc, url } = await setup(t)
  const member = await actor()
  const paired = await pair(pc, member, url)
  const invited = await start(pc)
  const { connectRelay } = await import('../../src/access/protocol/relay-client')
  const link = await connectRelay({
    url,
    identity: member.me,
    ticket: paired.view.routes[0].ticket
  })
  t.after(() => link.close())
  assert.deepEqual(await link.peers(), [])

  const next = await actor()
  const digits = Promise.withResolvers<string>()
  const pairing = pairPhone(next, invited, digits.resolve)
  pairing.catch(() => {})
  const shown = await digits.promise
  const path = join(pc.home, '.nodia', 'access', 'directory.json')
  const good = readFileSync(path)
  writeFileSync(path, '{"damaged":')
  await assert.rejects(approve(pc, invited.invitation, shown))
  assert.deepEqual(
    (await pc.rpc({ method: 'access.devices.list' })).map((d) => d.device),
    [member.me.key]
  )
  // Nothing was lost by it: the same phone and the same number can simply be approved again.
  writeFileSync(path, good)
  await approve(pc, invited.invitation, shown)
  assert.equal((await pairing).view.kind, 'device')
}

// In a terminal of its own, with a relay and so with a code to type.
async function relayed12(t: TestContext) {
  const { pc, url } = await setup(t)
  const run = () => {
    const child = spawn(
      'script',
      ['-qec', `${process.execPath} ${process.env.NODIA_TEST_CLI} pair`, '/dev/null'],
      { cwd: pc.home, env: pc.env, stdio: ['pipe', 'pipe', 'ignore'] }
    )
    t.after(() => child.kill('SIGKILL'))
    const at = { screen: '', child, closed: once(child, 'close') }
    child.stdout.on('data', (chunk) => (at.screen += chunk))
    return at
  }
  const seen = (at: { screen: string }, text: RegExp) =>
    eventually(() => text.exec(at.screen)?.[1], 20_000)
  const enter = async (at: { screen: string }) => {
    const code = await seen(at, /No camera\? Enter ([A-Z0-9 -]+)\./)
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(await actor(), { relay: url, code: code! }, digits.resolve)
    pairing.catch(() => {})
    return { pairing, digits: digits.promise }
  }
  // Typed while nobody has anything to compare: neither a yes nor a no.
  const first = run()
  await seen(first, /(No camera)/)
  first.child.stdin.write('y\r\r')
  const one = await enter(first)
  await one.digits
  await seen(first, /(Same number on the phone)/)
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(await pc.rpc({ method: 'access.devices.list' }), [])
  assert.doesNotMatch(first.screen, /Paired\.|cancelled/)
  first.child.stdin.write('y\r')
  await one.pairing
  await first.closed
  assert.match(first.screen, /Paired\./)

  // Ctrl-C at the question ends the invitation, and the phone hears of it.
  const second = run()
  const two = await enter(second)
  await two.digits
  await seen(second, /(Same number on the phone)/)
  second.child.stdin.write('\x03')
  await second.closed
  await assert.rejects(two.pairing)
  // So does the end of the input. Nobody is left who could say yes.
  const third = run()
  const three = await enter(third)
  await three.digits
  await seen(third, /(Same number on the phone)/)
  third.child.stdin.write('\x04')
  await third.closed
  await assert.rejects(three.pairing)
  assert.equal((await pc.rpc({ method: 'access.devices.list' })).length, 1)
}

async function relayed10(t: TestContext) {
  const pc = computer()
  t.after(() => pc.close())
  await pc.up('plain', 'one')
  await pc.nodia(['destroy', '--name', 'plain', '--confirm'])
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
  assert.equal(existsSync(join(pc.hosts, 'one', '.nodia-runtime')), false)
  // Whether an app address is published with this build or not, there is nothing to pair with:
  // no relay and no workspace.
  const { app, pairing, ...rest } = await pc.rpc({ method: 'access.capabilities' })
  assert.deepEqual(rest, { protocol: 1, enabled: false, wake: false, idle: false })
  assert.equal(pairing, app ? 'needs_workspace' : 'needs_app')
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
  await assert.rejects(start(pc), code(app ? 'needs_workspace' : 'needs_app'))
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
  // With an address given and nothing published, the answer is the same one.
  const given = { NODIA_APP_URL: 'https://app.example/' }
  const asked = await pc.nodia(['rpc'], {
    input: JSON.stringify({ version: 1, method: 'access.pair.start', include: 'all' }),
    env: given
  })
  assert.equal(JSON.parse(asked.stdout).error.code, 'needs_workspace')
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
}

async function relayed11(t: TestContext) {
  const { pc } = await setup(t)
  const invited = await start(pc)
  const { readInvitation } = await import('../../src/access/protocol/pairing')
  const { secret } = readInvitation(invited.link, 'https://app.example/')
  const lines = readdirSync('/proc')
    .filter((p) => /^\d+$/.test(p))
    .map((p) => {
      try {
        return readFileSync(`/proc/${p}/cmdline`, 'utf8')
      } catch {
        return ''
      }
    })
  assert.ok(lines.some((l) => l.includes('broker')))
  assert.ok(!lines.some((l) => l.includes(secret) || l.includes(invited.code!)))
  const dir = join(pc.home, '.nodia', 'access')
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
  for (const f of files)
    assert.ok(!readFileSync(join(f.parentPath, f.name), 'utf8').includes(secret), f.name)
  await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
  const { sign } = JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8')).owner
  const text = pc.transcript.join('\n').replaceAll(invited.link, '')
  assert.ok(!text.includes(secret) && !text.includes(sign.split('.')[0]))
  assert.ok(AccessFault)
}

// Each of them has a relay and a computer of its own, so none waits for another. A few at a time:
// every one starts dozens of processes, and the machine is shared with suites that keep time.
describe('through a relay', { concurrency: 4 }, () => {
  test('one pairing before any workspace exists also covers the ones created later', relayed1)
  test('two phones race for one invitation, and the winner survives a lost reply', relayed2)
  test('a typed code pairs too, and a phone cannot search for a number that matches', relayed3)
  test(
    'a revocation is pending until every workspace has confirmed it, and a reset ends the rest',
    relayed4
  )
  test(
    'destroying, recreating and failing to list never merge or lose the wrong workspace',
    relayed5
  )
  test(
    'two processes changing state at once lose nothing, and no revision is signed twice',
    relayed6
  )
  test('one lying workspace fails alone and cannot hold up a revocation', relayed7)
  test('a workspace that was excluded still has to hear about a revocation', relayed8)
  test('members cannot see a pairing in progress, and a failed approval lets nobody in', relayed9)
  test('without phone access nothing is written, started or asked for', relayed10)
  test('secrets stay out of output, files that outlive pairing, and process lists', relayed11)
  test(
    'the number is only compared by an answer to the question, and Ctrl-C there cancels',
    relayed12
  )
})

// From here on nobody runs a relay. A phone knows the addresses in its directory and nothing else.
describe('without a relay', { concurrency: 6 }, () => {
  function alone(t: TestContext) {
    const pc = computer(undefined, defaultApp)
    const undo: (() => unknown)[] = [() => pc.close()]
    t.after(async () => {
      for (const step of undo.reverse()) await step()
    })
    return { pc, undo: (step: () => unknown) => void undo.push(step) }
  }
  // Whether anything answers on this port of this machine.
  const listening = (port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = dial(port, '127.0.0.1')
      socket.once('connect', () => (socket.destroy(), resolve(true)))
      socket.once('error', () => resolve(false))
    })
  const runtimes = (pc: Computer, host: string) => {
    const dir = join(pc.hosts, host, '.nodia-runtime')
    return existsSync(dir) ? readdirSync(dir) : []
  }

  test('a phone pairs through one workspace and opens each at its own address', async (t) => {
    const { pc, undo } = alone(t)
    for (const host of ['one', 'two', 'three']) pc.tailscale(host)
    await pc.up('first', 'one')
    await pc.up('second', 'two')
    const phone = await actor()
    const { invited, paired } = await pairWith(pc, phone)
    // A short code has no room for an address, and without a relay there is nowhere to look one up.
    assert.equal(invited.code, undefined)
    await settled(pc, 2)
    const back = await switchOff(pc)
    const both = await eventually(async () => {
      const next = await ask(phone, paired)
      return next.view.rows.length === 2 && next.view.rows.every((r) => r.node && r.direct) && next
    }, 25_000)
    assert.deepEqual(both.view.rows.map((r) => r.label).sort(), ['first', 'second'])
    assert.ok(both.view.routes.every((r) => r.relay === undefined))
    for (const row of both.view.rows)
      await typed(await openAt(undo, phone, both, row), 'cat a; pwd\n', /hi\s+.*\/workspace/)
    // The computer comes back and makes a third. The phone hears of it from any of the three.
    back()
    await pc.up('third', 'three')
    const three = await eventually(async () => {
      const next = await ask(phone, both)
      return next.view.rows.filter((r) => r.node && r.direct).length === 3 && next
    }, 25_000)
    const third = three.view.rows.find((r) => r.label === 'third')!
    await typed(await openAt(undo, phone, three, third), 'pwd\n', /\/workspace/)
    // What each one is reached by is said without saying where.
    const status = (await pc.nodia(['access', 'status'])).stdout
    assert.equal(status.match(/\tenrolled\t\w+\tTailscale\t/g)?.length, 3, status)
    assert.doesNotMatch(status, /127\.0\.0\.1/)
    const { workspaces } = JSON.parse((await pc.nodia(['access', 'status', '--json'])).stdout)
    assert.deepEqual(
      workspaces.map((w: { url: string }) => w.url).sort(),
      three.view.rows.map((r) => r.direct![0]).sort()
    )
  })

  // One workspace on one machine whose Tailscale is ready, and nothing set up for phones yet.
  async function ready(t: TestContext) {
    const made = alone(t)
    const ts = made.pc.tailscale('one')
    const { workspaceId } = await made.pc.up('first', 'one')
    return { ...made, ts, workspaceId }
  }
  // Nothing of a pairing is left: no phone, no address, no runtime, and nothing on record to do.
  async function nothingLeft(pc: Computer, ts: ReturnType<Computer['tailscale']>, port: number) {
    assert.deepEqual(ts.served(), [])
    assert.deepEqual(runtimes(pc, 'one'), [])
    // Its files are gone first, and its process a moment later.
    await eventually(async () => !(await listening(port)))
    const { devices, nodes, addresses, leaving, pairings, enabled } = stateOf(pc)
    assert.deepEqual(
      [devices, nodes, addresses ?? {}, leaving ?? [], pairings ?? [], enabled],
      [[], [], {}, [], [], false]
    )
  }

  test('an invitation that is cancelled or runs out leaves nothing behind', async (t) => {
    const cancelled = async () => {
      const { pc, ts, workspaceId } = await ready(t)
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      // Before any phone: the workspace it would meet us in is set up and has its address.
      const [port] = ts.served()
      assert.deepEqual(runtimes(pc, 'one'), [workspaceId])
      assert.equal(await listening(port), true)
      await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
      await assert.rejects(
        pairPhone(await actor(), invited, () => {}),
        (error) => error instanceof Error
      )
      await eventually(() => !ts.served().length && !runtimes(pc, 'one').length, 30_000)
      await pc.rpc({ method: 'access.sync' })
      await nothingLeft(pc, ts, port)
    }
    const expired = async () => {
      const { pc, ts } = await ready(t)
      // The invitation is good for a quarter of a minute.
      const { stdout } = await pc.nodia(['rpc'], {
        input: JSON.stringify({ version: 1, method: 'access.pair.start', include: 'all' }),
        env: { NODIA_TEST_CLOCK_BEHIND_MS: String(10 * 60_000 - 15_000) }
      })
      const { invitation } = JSON.parse(stdout).result
      const [port] = ts.served()
      assert.equal(await listening(port), true)
      await eventually(
        async () =>
          (await pc.rpc({ method: 'access.pair.status', invitation })).state === 'expired',
        30_000
      )
      await eventually(() => !ts.served().length && !runtimes(pc, 'one').length, 30_000)
      await pc.rpc({ method: 'access.sync' })
      await nothingLeft(pc, ts, port)
    }
    await Promise.all([cancelled(), expired()])
  })

  const runtime = (pc: Computer, name: string, id: string, command: string) =>
    pc.nodia([
      'run',
      '--name',
      name,
      '--',
      `node "$HOME/.nodia-runtime/${id}/runtime.cjs" ${command} ${id}`
    ])

  test('a revoked phone is refused where the news arrives, and the last one takes our addresses with it', async (t) => {
    const { pc, undo } = alone(t)
    const [one, two, three] = ['one', 'two', 'three'].map((host) => pc.tailscale(host))
    // The owner of machine one serves something of their own there, which is none of ours.
    const theirs = {
      TCP: { 443: { HTTPS: true } },
      Web: { '127.0.0.1:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } }
    }
    one.set({ serve: theirs })
    await pc.up('first', 'one')
    const second = await pc.up('second', 'two')
    const third = await pc.up('third', 'three')
    const [lost, kept] = await Promise.all([actor(), actor()])
    // Whichever machine is ready first is where a phone is paired. The third is not ready yet:
    // its address is about to be replaced, and a phone that knew no other would be left with it.
    three.set({ down: true })
    const { paired } = await pairWith(pc, lost)
    await pairWith(pc, kept)
    three.set({ down: false })
    // And the third workspace has an address that a person set by hand.
    const manual = await freePort()
    const set = await pc.nodia([
      'access',
      'direct',
      third.workspaceId,
      '--url',
      `http://127.0.0.1:${manual}/`,
      '--listen',
      `127.0.0.1:${manual}`
    ])
    assert.equal(set.code, 0, set.stderr)
    await settled(pc, 3)
    assert.deepEqual(three.served(), [])
    const before = await eventually(async () => {
      const next = await ask(lost, paired)
      return next.view.rows.filter((r) => r.node && r.direct).length === 3 && next
    }, 25_000)
    const row = (label: string) => before.view.rows.find((r) => r.label === label)!
    assert.deepEqual(row('third').direct, [`http://127.0.0.1:${manual}/`])
    const live = await openAt(undo, lost, before, row('first'))

    // Machine two is gone when the phone is revoked: neither its shell nor its address answers.
    await runtime(pc, 'second', second.workspaceId, 'stop')
    writeFileSync(join(pc.root, 'offline-two'), '')
    const { device } = await pc.rpc({ method: 'access.devices.revoke', device: lost.me.key })
    assert.equal(device.revocation, 'pending')
    await live.channel.closed
    await assert.rejects(openAt(undo, lost, before, row('first')), code('revoked'))
    // It comes back with the directory it had, and hears the news from a sibling: nobody on the
    // owner's computer does anything for that.
    rmSync(join(pc.root, 'offline-two'))
    await runtime(pc, 'second', second.workspaceId, 'start')
    await eventually(async () => {
      const refused = await openAt(undo, lost, before, row('second')).then(
        (p) => void p.close(),
        (error: { code?: string }) => error.code
      )
      return refused === 'revoked'
    }, 30_000)
    await pc.rpc({ method: 'access.sync' })
    const listed = await pc.rpc({ method: 'access.devices.list' })
    assert.equal(listed.find((d) => d.device === lost.me.key)?.revocation, 'acknowledged')
    const ours = [...one.served(), ...two.served()].filter((port) => port !== 443)
    assert.equal(ours.length, 2)
    for (const port of ours) assert.equal(await listening(port), true)

    // The last phone goes. Every address Nodia made goes with it, and nothing else does.
    await pc.rpc({ method: 'access.devices.revoke', device: kept.me.key })
    assert.deepEqual(one.state().serve, theirs)
    assert.deepEqual(two.served(), [])
    for (const port of ours) assert.equal(await listening(port), false)
    const after = stateOf(pc)
    assert.ok(!('addresses' in after) && !('leaving' in after) && !('home' in after))
    assert.deepEqual(Object.keys(after.direct), [third.workspaceId])
    assert.equal(await listening(manual), true)
  })

  test('addresses that do not appear, and runtimes that do not answer, hold nobody else up', async (t) => {
    const { pc } = alone(t)
    const hosts = ['one', 'two', 'three', 'four']
    // Only the last machine can serve anything yet, so the phone is paired through that one.
    const [a, b, c, good] = hosts.map((host, i) => pc.tailscale(host, { down: i < 3 }))
    const made: { workspaceId: string }[] = []
    for (const [i, host] of hosts.entries()) made.push(await pc.up(`w${i}`, host))
    const phone = await actor()
    const { paired } = await pairWith(pc, phone)
    await eventually(() => stateOf(pc).nodes.length === 4, 30_000)
    await eventually(() => !existsSync(join(pc.home, '.nodia', 'access', 'sync.lock')))
    const reasons = async () =>
      (await pc.rpc({ method: 'access.list' })).enrollment.map((e) => [e.state, e.reason])
    assert.match((await reasons())[0][1]!, /not running/)

    // Three machines whose Tailscale takes the request and never answers it. Each costs a little
    // more than five seconds, and all three together cost no more than one.
    for (const ts of [a, b, c]) ts.set({ down: false, hang: 'before' })
    const began = Date.now()
    await pc.rpc({ method: 'access.sync' })
    const took = Date.now() - began
    assert.ok(took < 12_000 * patient, `one pass took ${took} ms`)
    const seen = await reasons()
    assert.deepEqual(
      seen.map(([state]) => state),
      ['failed', 'failed', 'failed', 'enrolled']
    )
    for (const [, reason] of seen.slice(0, 3)) assert.match(reason!, /did not answer in time/)
    assert.equal(good.served().length, 1)
    // Nothing was left waiting on those machines, and the next pass gives them their addresses.
    for (const ts of [a, b, c]) ts.set({ hang: '' })
    await pc.rpc({ method: 'access.sync' })
    assert.deepEqual(
      (await reasons()).map(([state]) => state),
      ['enrolled', 'enrolled', 'enrolled', 'enrolled']
    )

    // Now three runtimes stop answering at their addresses, and the one that is told last in turn
    // still has a new directory at once.
    await pc.nodia(['access', 'enroll', made[3].workspaceId])
    assert.equal(stateOf(pc).nodes.at(-1).workspace, made[3].workspaceId)
    const known = await ask(phone, paired)
    const frozen = made
      .slice(0, 3)
      .map((w, i) =>
        daemonPid(join(pc.hosts, hosts[i]), { ...w, workspace: w.workspaceId } as never)
      )
    for (const pid of frozen) process.kill(pid, 'SIGSTOP')
    const changing = pc.nodia(['devices', 'allow', phone.me.key, 'see'])
    const last = known.view.rows.find((r) => r.workspace === made[3].workspaceId)!
    const started = Date.now()
    await eventually(async () => {
      const next = await ask(phone, {
        ...known,
        view: { ...known.view, rows: [last] }
      })
      return next.view.revision > known.view.revision && !next.view.scopes.includes('attach')
    }, 20_000)
    const waited = Date.now() - started
    for (const pid of frozen)
      try {
        process.kill(pid, 'SIGCONT')
      } catch {
        /* Replaced by a runtime that answers. */
      }
    assert.equal((await changing).code, 0)
    assert.ok(waited < 4500, `the one that answers waited ${waited} ms`)
  })

  test('while a phone is being let in, a cancel is refused and the phone ends up a member', async (t) => {
    const { pc, workspaceId } = await ready(t)
    const phone = await actor()
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(phone, invited, digits.resolve)
    pairing.catch(digits.reject)
    const shown = await digits.promise
    await eventually(
      async () =>
        (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state ===
        'verify'
    )
    // The workspace they meet in stops answering, so letting the phone in takes its five seconds.
    const pid = daemonPid(join(pc.hosts, 'one'), { workspace: workspaceId } as never)
    process.kill(pid, 'SIGSTOP')
    const approving = approve(pc, invited.invitation, shown)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await assert.rejects(
      pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation }),
      code('busy')
    )
    process.kill(pid, 'SIGCONT')
    const { device } = await approving
    assert.equal(device, phone.me.key)
    // Told so, a member, and on the list: all three or none.
    assert.equal((await pairing).view.kind, 'device')
    assert.deepEqual(
      (await pc.rpc({ method: 'access.devices.list' })).map((d) => d.device),
      [phone.me.key]
    )
    assert.equal(
      (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state,
      'paired'
    )

    // Another phone is revoked while it is being let in. Whoever let it in is told what is true
    // by then, the phone is told that it did not work, and it is no member.
    const late = await actor()
    const second = await atTheNumber(pc, late)
    second.pairing.catch(() => {})
    process.kill(pid, 'SIGSTOP')
    const letting = approve(pc, second.invited.invitation, second.shown)
    letting.catch(() => {})
    const member = (key: string) => stateOf(pc).devices.some((d: { key: string }) => d.key === key)
    await eventually(() => member(late.me.key))
    const revoking = pc.rpc({ method: 'access.devices.revoke', device: late.me.key })
    await eventually(() => !member(late.me.key))
    process.kill(pid, 'SIGCONT')
    await assert.rejects(letting, /revoked while it was being let in, so it is not paired/)
    await assert.rejects(second.pairing)
    await revoking
    const members = async () =>
      (await pc.rpc({ method: 'access.devices.list' })).filter((d) => !d.revocation)
    assert.deepEqual(
      (await members()).map((d) => d.device),
      [phone.me.key]
    )
    assert.match(
      (await pc.rpc({ method: 'access.pair.status', invitation: second.invited.invitation }))
        .reason!,
      /revoked while it was being let in/
    )

    // The process of an invitation is killed at the one moment where its phone is a member and
    // neither side was told: the record is written here the way that leaves it. A person hears
    // of such a phone from then on, until it is paired again or revoked.
    await settled(pc, 1)
    const lock = join(pc.home, '.nodia', 'access', 'sync.lock')
    await eventually(() => !existsSync(lock))
    const file = join(pc.home, '.nodia', 'access', 'state.json')
    const records = stateOf(pc)
    const stayed = records.pairings.find(
      (p: { invitation: string }) => p.invitation === invited.invitation
    )
    process.kill(stayed.pid, 'SIGKILL')
    stayed.phone = phone.me.key
    writeFileSync(file + '.test', JSON.stringify(records))
    renameSync(file + '.test', file)
    // Gone for everybody, not only stopped.
    await eventually(() => {
      try {
        process.kill(stayed.pid, 0)
        return false
      } catch {
        return true
      }
    })
    const told = /was let in, but this computer was interrupted before the phone was told/
    assert.match((await pc.nodia(['access', 'sync'])).stdout, told)
    assert.match((await pc.nodia(['devices'])).stdout, told)
    assert.deepEqual(
      (await members()).map((d) => d.device),
      [phone.me.key]
    )
    await pc.rpc({ method: 'access.devices.revoke', device: phone.me.key })
    assert.doesNotMatch((await pc.nodia(['devices'])).stdout, told)
  })

  test('records written before addresses existed are read, kept and built on', async (t) => {
    const { pc, undo } = alone(t)
    const ts = pc.tailscale('one')
    const { workspaceId } = await pc.up('first', 'one')
    // Exactly what commit a0fb2d6 wrote after `nodia access direct` on a network without phones.
    const [owner, routing] = await Promise.all([generateKeys(true), generateKeys(true)])
    const dir = join(pc.home, '.nodia', 'access')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(dir, 'secrets.json'),
      JSON.stringify({
        version: 1,
        owner: await exportKeys(owner),
        routing: [{ keys: await exportKeys(routing) }]
      }),
      { mode: 0o600 }
    )
    const manual = await freePort()
    const old = {
      version: 1,
      network: await networkId((await identity(owner.sign)).key),
      epoch: 1,
      revision: 0,
      published: 0,
      publishedAt: 0,
      digest: '',
      enabled: false,
      app: defaultApp,
      include: 'selected',
      selected: [],
      excluded: [],
      labels: {},
      devices: [],
      revoked: [],
      denials: 0,
      nodes: [],
      bindings: [],
      rows: [],
      tombstones: [],
      failures: {},
      direct: {
        [workspaceId]: {
          listen: { host: '127.0.0.1', port: manual },
          url: `http://127.0.0.1:${manual}/`
        }
      },
      retiring: []
    }
    writeFileSync(join(dir, 'state.json'), JSON.stringify(old), { mode: 0o600 })
    assert.equal((await pc.rpc({ method: 'access.capabilities' })).pairing, 'ready')
    assert.equal((await pc.nodia(['access', 'sync'])).code, 0)
    // Nothing was added to a file that has no use for it, so the older program still reads it.
    assert.deepEqual(Object.keys(stateOf(pc)).sort(), Object.keys(old).sort())
    // A phone pairs on top of it, through the address that was set by hand, which stays as it is.
    const phone = await actor()
    const { invited, paired } = await pairWith(pc, phone)
    const { readInvitation } = await import('../../src/access/protocol/pairing')
    assert.equal(readInvitation(invited.link, defaultApp).meet, old.direct[workspaceId].url)
    await typed(await openAt(undo, phone, paired, paired.view.rows[0]), 'pwd\n', /\/workspace/)
    assert.deepEqual(ts.served(), [])
    assert.deepEqual(stateOf(pc).direct, old.direct)
    // A file from a newer Nodia is an error, and is not replaced by an empty one. Nothing of the
    // pairing is still running that could write the file it knew over this one.
    pc.cut()
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...stateOf(pc), version: 2 }))
    const refused = await pc.nodia(['access', 'sync'])
    assert.notEqual(refused.code, 0)
    assert.match(refused.stderr, /damaged or from a newer Nodia/)
    assert.equal(stateOf(pc).version, 2)
  })

  const meetOf = async (link: string) => {
    const { readInvitation } = await import('../../src/access/protocol/pairing')
    return readInvitation(link, defaultApp).meet
  }
  // A computer with machines at Luxor, whose provider is the stand-in.
  async function withCloud(t: TestContext, relay?: string) {
    const pc = computer(relay, defaultApp)
    const cloud = await luxorCloud()
    const machines = await luxorMachines(pc, cloud)
    const undo: (() => unknown)[] = [() => pc.close(), () => cloud.close(), () => machines.close()]
    t.after(async () => {
      for (const step of undo.reverse()) await step()
    })
    return { pc, cloud, machines, undo: (step: () => unknown) => void undo.push(step) }
  }

  test('the phone meets this computer at a relay first, then in a workspace with an address of its own', async (t) => {
    const configured = async () => {
      const relay = await startRelay({ origins: ['https://app.example'] })
      t.after(() => relay.close())
      const url = `http://127.0.0.1:${relay.port}/`
      const { pc, cloud, machines } = await withCloud(t, url)
      const ts = pc.tailscale('one')
      machines.add('cloud', 'a')
      await pc.up('first', 'one')
      const phone = await actor()
      const { invited } = await pairWith(pc, phone)
      assert.equal(await meetOf(invited.link), url)
      assert.match(invited.code!, /^\w{4}-\w{4}$/)
      // A relay reaches every workspace. Nobody is asked for an address, there or anywhere.
      await settled(pc, 2)
      assert.deepEqual([ts.calls(), cloud.calls], [[], []])
      assert.deepEqual((await pc.nodia(['access', 'status'])).stdout.match(/\trelay\t/g)?.length, 2)
    }
    const ownAddress = async () => {
      const { pc, cloud, machines, undo } = await withCloud(t)
      const ts = pc.tailscale('one')
      const { workspaceId, sandboxId } = machines.add('cloud', 'a')
      await pc.up('first', 'one')
      const phone = await actor()
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      // Before the first phone only the workspace it will meet us in has an address: its own, and
      // the shared one that leads to it.
      assert.deepEqual(
        cloud.addresses().map((a) => a.session),
        [sandboxId, sandboxId]
      )
      assert.deepEqual(ts.served(), [])
      assert.equal(stateOf(pc).pairings[0].workspace, workspaceId)
      const digits = Promise.withResolvers<string>()
      const pairing = pairPhone(phone, invited, digits.resolve)
      pairing.catch(digits.reject)
      await approve(pc, invited.invitation, await digits.promise)
      const paired = await pairing
      const row = paired.view.rows.find((r) => r.workspace === workspaceId)!
      assert.deepEqual(row.direct, [await meetOf(invited.link)])
      await typed(await openAt(undo, phone, paired, row), 'echo "at $(pwd)"\n', /at \S*sba/)
      await settled(pc, 2)
      assert.equal(ts.served().length, 1)
    }
    const machineWithTailscale = async () => {
      const { pc, cloud, machines } = await withCloud(t)
      // The Luxor machine is paused, one SSH machine has no Tailscale and the other one has.
      machines.add('cloud', 'a', 'paused')
      const ts = pc.tailscale('two')
      await pc.up('first', 'one')
      await pc.up('second', 'two')
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      const [port] = ts.served()
      assert.equal(await meetOf(invited.link), `https://127.0.0.1:${port}/`)
      assert.ok(!cloud.calls.includes('expose'))
      // Nothing is a reader of the directory before a phone is let in, the workspace they meet
      // in included.
      const reasons = invited.preview.map((p) => [p.label, p.state])
      assert.deepEqual(reasons, [
        ['cloud', 'deferred'],
        ['first', 'deferred'],
        ['second', 'deferred']
      ])
      await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
    }
    const givenBack = async () => {
      const { pc, cloud, machines } = await withCloud(t)
      const { home } = machines.add('cloud', 'a')
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      assert.equal(cloud.addresses().length, 2)
      // Nobody came. An account counts every address it holds, so none of them stays.
      await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
      await eventually(
        () => !cloud.addresses().length && !existsSync(join(home, '.nodia-runtime')),
        30_000
      )
      assert.deepEqual(stateOf(pc).home, undefined)
    }
    const unreachable = async () => {
      // A relay that is configured and does not answer: the advice is about its address.
      const pc = computer(`http://127.0.0.1:${await freePort()}/`)
      t.after(() => pc.close())
      await assert.rejects(
        pc.rpc({ method: 'access.pair.start', include: 'all' }),
        /Could not reach the relay\. Check its address and try again\./
      )
    }
    await Promise.all([
      configured(),
      ownAddress(),
      machineWithTailscale(),
      givenBack(),
      unreachable()
    ])
  })

  test('with nothing else, they meet at this computer, or the person is told to start a workspace', async (t) => {
    const here = async (withContainer: boolean) => {
      const { pc, undo } = alone(t)
      const ts = pc.tailscale()
      const cwd = pc.project('box')
      const made = withContainer
        ? JSON.parse((await pc.nodia(['up', '--name', 'box', '--json'], { cwd })).stdout)
        : undefined
      const phone = await actor()
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      // One port is served: a server of the invitation's own, which is not the container's.
      const [port] = ts.served()
      assert.deepEqual(ts.served(), [stateOf(pc).pairings[0].here])
      assert.equal(await meetOf(invited.link), `https://127.0.0.1:${port}/`)
      // Tailscale passes each request on with the account of whoever sent it. This is that part
      // of it: the phone comes in through here, as somebody of the account this computer is in.
      const signedIn = (login: string) =>
        new Promise<string>((resolve) => {
          const proxy = createServer((socket) => {
            const inner = dial(port, '127.0.0.1')
            socket.once('data', (first) => {
              const [line, ...rest] = first.toString('latin1').split('\r\n')
              inner.write([line, `Tailscale-User-Login: ${login}`, ...rest].join('\r\n'), 'latin1')
              socket.pipe(inner).pipe(socket)
            })
            for (const side of [socket, inner]) side.on('error', () => socket.destroy())
          })
          undo(() => proxy.close())
          proxy.listen(0, '127.0.0.1', () =>
            resolve(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/`)
          )
        })
      const { invitationLink, readInvitation } = await import('../../src/access/protocol/pairing')
      const through = async (login: string) =>
        invitationLink(defaultApp, {
          ...readInvitation(invited.link, defaultApp),
          meet: await signedIn(login)
        })
      const candidate = async () =>
        (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).candidate
      const digits = Promise.withResolvers<string>()
      const pairing = pairPhone(phone, { link: await through('ada@example.com') }, digits.resolve)
      pairing.catch(digits.reject)
      const shown = await digits.promise
      // The account is told beside the number, which is asked for all the same.
      assert.deepEqual(await eventually(candidate), {
        label: 'Test phone',
        platform: 'iOS',
        verification: shown,
        account: 'ada@example.com'
      })
      // Somebody from another account knocks, and from then on no account is named at all.
      await assert.rejects(
        pairPhone(await actor(), { link: await through('eve@example.net') }, () => {})
      )
      assert.equal((await candidate())!.account, undefined)
      assert.equal((await candidate())!.verification, shown)
      await approve(pc, invited.invitation, shown)
      const paired = await pairing
      if (!made) return assert.deepEqual(paired.view.rows, [])
      await settled(pc, 1)
      const [row] = (await eventually(async () => {
        const { rows } = await pc.rpc({ method: 'access.list' })
        return rows[0]?.direct && rows
      }))!
      assert.match(row.note!, /only while that computer is on/)
      assert.notEqual(row.direct![0], await meetOf(invited.link))
      assert.equal(ts.served().length, 2)
      const view = { ...paired, view: { ...paired.view, rows: [row] } }
      await typed(await openAt(undo, phone, view, row), 'cat a\n', /hi/)
    }
    const nowhere = async () => {
      const { pc } = alone(t)
      // Tailscale here is installed and not running. Asking what is possible does not even look.
      const ts = pc.tailscale(undefined, { down: true })
      assert.equal((await pc.rpc({ method: 'access.capabilities' })).pairing, 'needs_workspace')
      assert.deepEqual(ts.calls(), [])
      await assert.rejects(
        pc.rpc({ method: 'access.pair.start', include: 'all' }),
        code('needs_workspace')
      )
      // A workspace on a machine without Tailscale is something that could work, as far as the
      // records go. Starting to pair finds out, and leaves nothing behind.
      await pc.up('first', 'one')
      assert.equal((await pc.rpc({ method: 'access.capabilities' })).pairing, 'ready')
      await assert.rejects(
        pc.rpc({ method: 'access.pair.start', include: 'all' }),
        code('needs_workspace')
      )
      // And nothing was written for an invitation that never came to be.
      assert.deepEqual(runtimes(pc, 'one'), [])
      assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
    }
    const nothingOpens = async () => {
      const { pc } = alone(t)
      pc.tailscale()
      const there = pc.tailscale('one')
      await pc.up('first', 'one')
      await pairWith(pc, await actor())
      await settled(pc, 1)
      // The only workspace can no longer be reached, and another phone is paired all the same.
      there.set({ down: true })
      await pc.rpc({ method: 'access.sync' })
      const pairing = pc.nodia(['pair'])
      const open = await eventually(() =>
        (stateOf(pc).pairings ?? []).find((p: { paired?: true; here?: number }) => p.here)
      )
      // Once the invitation is out, it is cancelled.
      const { invitation } = open
      await eventually(
        async () => (await pc.rpc({ method: 'access.pair.status', invitation })).state === 'waiting'
      )
      await pc.rpc({ method: 'access.pair.cancel', invitation })
      // It is told what is the matter with it, and not to start a workspace that is running.
      const { stdout } = await pairing
      assert.match(stdout, /included {2}first {2}\(Tailscale on its machine is not running/)
      assert.match(stdout, /None of them can be opened from the phone yet/)
      assert.doesNotMatch(stdout, /Start a workspace/)
    }
    await Promise.all([here(true), here(false), nowhere(), nothingOpens()])
  })

  test('--via names the workspace to pair through, whatever else there is', async (t) => {
    const relay = await startRelay({ origins: ['https://app.example'] })
    t.after(() => relay.close())
    const pc = computer(`http://127.0.0.1:${relay.port}/`)
    t.after(() => pc.close())
    const [one, two] = [pc.tailscale('one', { down: true }), pc.tailscale('two')]
    await pc.up('first', 'one')
    const { workspaceId } = await pc.up('second', 'two')
    for (const [name, words] of [
      ['third', /No workspace has that name/],
      ['first', /Tailscale on its machine is not running/]
    ] as const) {
      const refused = await pc.nodia(['pair', '--via', name])
      assert.notEqual(refused.code, 0)
      assert.match(refused.stderr, words)
    }
    assert.deepEqual([one.served(), two.served()], [[], []])
    // A relay is configured, and the person asked for this workspace all the same.
    const pairing = pc.nodia(['pair', '--via', 'second'])
    await eventually(() => stateOf(pc).pairings?.[0]?.workspace === workspaceId && two.served()[0])
    // Once the invitation is out, it is cancelled.
    const [{ invitation }] = stateOf(pc).pairings
    await eventually(
      async () => (await pc.rpc({ method: 'access.pair.status', invitation })).state === 'waiting'
    )
    await pc.rpc({ method: 'access.pair.cancel', invitation })
    const { stdout } = await pairing
    assert.match(stdout, /may open them/)
    assert.match(stdout, /gives this phone its shell/)
    assert.doesNotMatch(stdout, /No camera/)
    await eventually(() => !two.served().length && !runtimes(pc, 'two').length, 30_000)
  })

  test('an address that cannot be taken away now is kept on a list, and off or reset take all of them', async (t) => {
    const paired = async () => {
      const made = await ready(t)
      await pairWith(made.pc, await actor())
      await settled(made.pc, 1)
      return { ...made, port: made.ts.served()[0] }
    }
    const later = async () => {
      const { pc, ts, workspaceId, port } = await paired()
      // Its machine is away when the workspace is left out.
      writeFileSync(join(pc.root, 'offline-one'), '')
      assert.equal((await pc.nodia(['access', 'exclude', workspaceId])).code, 0)
      assert.deepEqual(stateOf(pc).leaving, [{ kind: 'machine', host: 'one', port }])
      assert.deepEqual(stateOf(pc).addresses ?? {}, {})
      const status = (await pc.nodia(['access', 'status'])).stdout
      assert.match(status, /1 address\(es\) of workspaces that left are still to be taken away/)
      assert.doesNotMatch(status, new RegExp(String(port)))
      assert.deepEqual(ts.served(), [port])
      // Back again, and the next pass does it, whichever command that is.
      rmSync(join(pc.root, 'offline-one'))
      await pc.rpc({ method: 'access.sync' })
      assert.deepEqual([ts.served(), stateOf(pc).leaving ?? []], [[], []])
    }
    const off = async () => {
      const { pc, ts, workspaceId, port } = await paired()
      // An authority runs somewhere else, and a relay is the only place to find it. There is none.
      const key = (await actor()).me.key
      const refused = await pc.nodia([
        'access',
        'authority',
        'set',
        `--key=${key}`,
        `--seal=${key}`,
        workspaceId
      ])
      assert.notEqual(refused.code, 0)
      assert.match(refused.stderr, /reached through a relay/)
      const { removed, pending } = await pc.rpc({ method: 'access.disable', confirm: true })
      assert.deepEqual([removed, pending], [[workspaceId], []])
      assert.deepEqual([ts.served(), runtimes(pc, 'one')], [[], []])
      assert.equal(await listening(port), false)
      const { enabled, devices, nodes, addresses } = stateOf(pc)
      assert.deepEqual([enabled, devices, nodes, addresses ?? {}], [false, [], [], {}])
    }
    const reset = async (reachable: boolean) => {
      const { pc, ts, port } = await paired()
      if (!reachable) writeFileSync(join(pc.root, 'offline-one'), '')
      const { stdout, code: exit } = await pc.nodia(['access', 'reset', '--confirm'])
      assert.equal(exit, 0)
      // What it could not take away it says, because after this nothing remembers it, and so
      // that a phone may still get in there for as long as its last directory lasts.
      assert.equal(/1 address\(es\) could not be taken away/.test(stdout), !reachable, stdout)
      assert.equal(/may keep its access there for up to 7 days/.test(stdout), !reachable, stdout)
      assert.deepEqual(ts.served(), reachable ? [] : [port])
      assert.equal(existsSync(join(pc.home, '.nodia', 'access', 'state.json')), false)
    }
    await Promise.all([later(), off(), reset(true), reset(false)])
  })

  test('nodia pair walks a person through Tailscale on a machine, and runs no installer itself', async (t) => {
    const { pc } = alone(t)
    await pc.up('first', 'one')
    // Without a terminal it says what cannot be opened yet and goes on, here to a plain refusal.
    const unattended = await pc.nodia(['pair'])
    assert.notEqual(unattended.code, 0)
    assert.match(unattended.stderr, /first cannot be opened from your phone yet/)
    assert.match(unattended.stderr, /Start a workspace that your phone can reach first/)

    // With one, in a terminal of its own. What would be the browser writes down what it was given.
    const opened = join(pc.root, 'opened')
    const browser = join(pc.root, 'bin', 'browser')
    writeFileSync(browser, `#!/bin/sh\necho "$1" >> "${opened}"\n`)
    chmodSync(browser, 0o755)
    const child = spawn(
      'script',
      ['-qec', `${process.execPath} ${process.env.NODIA_TEST_CLI} pair`, '/dev/null'],
      { cwd: pc.home, env: { ...pc.env, BROWSER: browser }, stdio: ['pipe', 'pipe', 'ignore'] }
    )
    t.after(() => child.kill('SIGKILL'))
    let screen = ''
    child.stdout.on('data', (chunk) => (screen += chunk))
    const sees = (text: string | RegExp) =>
      eventually(
        () => (typeof text === 'string' ? screen.includes(text) : text.test(screen)),
        30_000
      )
    const visited = () =>
      existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n') : []

    // Not installed: one command to run elsewhere, from Tailscale's own page, and a wait for Enter.
    await sees("ssh -t one 'curl -fsSL https://tailscale.com/install.sh | sh'")
    assert.match(screen, /one has no Tailscale.*press Enter/)
    const signIn = 'https://login.tailscale.com/a/1a2b3c'
    const ts = pc.tailscale('one', { backend: 'NeedsLogin', authUrl: signIn })
    assert.deepEqual(ts.calls(), [])
    child.stdin.write('\n')
    // Not signed in: the address is shown, opened here, and waited for.
    await sees(signIn)
    await eventually(() => visited().includes(signIn))
    const allow = 'https://login.tailscale.com/f/serve?node=nABC123CNTRL'
    // Signed in, and the network wants the machine approved first: said, and waited for Enter.
    ts.set({ backend: 'NeedsMachineAuth', authUrl: '' })
    await sees('has not approved one yet')
    ts.set({ backend: 'Running', https: false, consent: allow })
    child.stdin.write('\n')
    // HTTPS not allowed for the network yet: the same, with the address that asking to serve gives.
    await sees(allow)
    await eventually(() => visited().includes(allow))
    assert.deepEqual(ts.served(), [])
    ts.set({ https: true, consent: '' })
    // Ready. It says what the phone may do before anybody compares anything, and asks nothing more.
    await sees('scan this code inside the app')
    assert.match(screen, /may open them[\s\S]*gives this phone its shell[\s\S]*--list-only/)
    assert.doesNotMatch(screen, /Allow it to open workspaces|No camera/)
    assert.deepEqual(visited(), [signIn, allow])
    assert.ok(screen.indexOf('install.sh') < screen.indexOf(signIn))
    assert.ok(screen.indexOf(signIn) < screen.indexOf(allow))
    assert.equal(ts.served().length, 1)
    // Ctrl-C ends the invitation, and what was set up for it goes.
    child.stdin.write('\x03')
    await new Promise((resolve) => child.once('close', resolve))
    await eventually(() => !ts.served().length && !runtimes(pc, 'one').length, 30_000)
  })

  // Lets a phone get as far as showing its number, and returns what both sides hold then.
  async function atTheNumber(pc: Computer, who: Actor, request: object = {}) {
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all', ...request })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(who, invited, digits.resolve)
    pairing.catch(digits.reject)
    const shown = await digits.promise
    await eventually(
      async () =>
        (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state ===
        'verify'
    )
    return { invited, pairing, shown }
  }

  test('an invitation shows a paired phone nothing new and lets it in nowhere new', async (t) => {
    const { pc, machines, undo } = await withCloud(t)
    pc.tailscale('one')
    const first = await pc.up('first', 'one')
    const other = machines.add('cloud', 'a')
    const [one, two] = await Promise.all([actor(), actor()])
    // Phone one may see and open the first workspace, and nothing else.
    const { paired } = await pairWith(pc, one, {
      include: 'selected',
      workspaces: [first.workspaceId]
    })
    await settled(pc, 1)
    // A second phone is invited to everything. They would meet in the other workspace, and
    // nobody has compared a number yet.
    const { invited, pairing, shown } = await atTheNumber(pc, two)
    const open = stateOf(pc).pairings.find((p: { paired?: true }) => !p.paired)
    assert.equal(open.workspace, other.workspaceId)
    await pc.rpc({ method: 'access.sync' })
    const seen = await ask(one, paired)
    const labels = (rows: { label: string }[]) => rows.map((r) => r.label).sort()
    assert.deepEqual(labels(seen.view.rows), ['first'])
    assert.deepEqual(labels((await pc.rpc({ method: 'access.list' })).rows), ['first'])
    // Even knowing where that workspace answers, phone one is turned away at the door.
    const { url } = stateOf(pc).addresses[other.workspaceId]
    for (const { ticket } of seen.view.routes)
      await assert.rejects(
        connectRelay({ url: plain(url), identity: one.me, ticket }),
        code('unauthorized')
      )
    // The second phone comes in through it. Whoever approves "everything" shows it to both.
    await approve(pc, invited.invitation, shown)
    const second = await pairing
    await settled(pc, 2)
    const row = second.view.rows.find((r) => r.workspace === other.workspaceId)!
    await typed(await openAt(undo, two, second, row), 'echo "in $(pwd)"\n', /in \S*sba/)
    await eventually(async () => labels((await ask(one, seen)).view.rows).length === 2)
  })

  test('a revocation and a new pairing wait for no provider and no machine that is away', async (t) => {
    const { pc, cloud, machines, undo } = await withCloud(t)
    for (const host of ['one', 'two']) pc.tailscale(host)
    await pc.up('first', 'one')
    for (const name of ['w1', 'w2', 'w3']) await pc.up(name, 'two')
    machines.add('cloud', 'a')
    const [lost, kept, next] = await Promise.all([actor(), actor(), actor()])
    const { paired } = await pairWith(pc, lost)
    const other = await pairWith(pc, kept)
    await settled(pc, 5)
    const view = await eventually(async () => {
      const now = await ask(lost, paired)
      return now.view.rows.filter((r) => r.node && r.direct).length === 5 && now
    }, 30_000)
    const row = view.view.rows.find((r) => r.label === 'first')!
    const live = await openAt(undo, lost, view, row)
    const theirs = await ask(kept, other.paired)
    const staying = await openAt(undo, kept, theirs, row)
    // Whatever followed the two pairings in the background has ended.
    const lock = join(pc.home, '.nodia', 'access', 'sync.lock')
    for (let calm = 0; calm < 5; calm = existsSync(lock) ? 0 : calm + 1)
      await new Promise((resolve) => setTimeout(resolve, 200))
    // The provider stops answering altogether, and one machine takes the connection and says
    // nothing for three seconds, every time it is asked.
    cloud.settings.stall = true
    undo(() => void (cloud.settings.stall = false))
    pc.silent('two', 3)
    const began = Date.now()
    pc.rpc({ method: 'access.devices.revoke', device: lost.me.key }).catch(() => {})
    await live.channel.closed
    await assert.rejects(openAt(undo, lost, view, row), code('revoked'))
    const refused = Date.now() - began
    assert.ok(refused < 5000 * patient, `the healthy workspace refused after ${refused} ms`)
    // With that pass still waiting for the provider, another phone is paired, and is let in.
    const starting = Date.now()
    const { invited, pairing, shown } = await atTheNumber(pc, next)
    const started = Date.now() - starting
    assert.ok(started < 6000 * patient, `pairing started after ${started} ms`)
    await approve(pc, invited.invitation, shown)
    assert.equal((await pairing).view.kind, 'device')
    // And another phone is revoked. The pass that would say so cannot begin, because the one
    // before it is still waiting. The news goes out all the same, at once.
    const again = Date.now()
    pc.rpc({ method: 'access.devices.revoke', device: kept.me.key }).catch(() => {})
    await staying.channel.closed
    await assert.rejects(openAt(undo, kept, theirs, row), code('revoked'))
    const second = Date.now() - again
    assert.ok(second < 5000 * patient, `refused after ${second} ms with a pass under way`)
    // The machine that says nothing has three workspaces. It is asked for the port of one, does
    // not answer, and is not asked for the other two in the same pass: that pass is still under
    // way, eight seconds on, and would have asked by now.
    const ports = () => pc.asked('two').match(/PortBindings/g)?.length ?? 0
    await eventually(() => ports() > 0)
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, began + 8000 - Date.now())))
    assert.equal(existsSync(lock), true)
    assert.equal(ports(), 1)
    pc.cut()
  })

  test('a phone whose approval was cut off never was a member', async (t) => {
    const { pc, ts, workspaceId } = await ready(t)
    const phone = await actor()
    const { invited, pairing, shown } = await atTheNumber(pc, phone)
    pairing.catch(() => {})
    const [port] = ts.served()
    // The workspace they meet in stops answering, so letting the phone in takes a while, and the
    // process that holds the invitation is killed in the middle of it.
    const daemon = daemonPid(join(pc.hosts, 'one'), { workspace: workspaceId } as never)
    process.kill(daemon, 'SIGSTOP')
    const approving = approve(pc, invited.invitation, shown)
    approving.catch(() => {})
    // The phone is written down by now, as the directory that is signed for it has to name it.
    const [holding] = await eventually(() => {
      const { devices, pairings } = stateOf(pc)
      return devices.length === 1 && pairings
    })
    process.kill(holding.pid, 'SIGKILL')
    process.kill(daemon, 'SIGCONT')
    // Computer and phone are both told that it did not work. And it did not: whatever syncs next
    // takes the phone back, and what was set up for it.
    await assert.rejects(approving)
    await assert.rejects(pairing)
    await pc.rpc({ method: 'access.sync' })
    await pc.rpc({ method: 'access.sync' })
    assert.deepEqual(await pc.rpc({ method: 'access.devices.list' }), [])
    assert.equal(stateOf(pc).include, 'selected')
    await nothingLeft(pc, ts, port)
  })

  test('an approval that fails changes back everything it changed', async (t) => {
    const { pc } = alone(t)
    for (const host of ['one', 'two']) pc.tailscale(host)
    await pc.up('first', 'one')
    await pc.up('second', 'two')
    const phone = await actor()
    const { invited, pairing, shown } = await atTheNumber(pc, phone)
    pairing.catch(() => {})
    // The directory cannot be written, so the approval fails after the phone was written down.
    const directory = join(pc.home, '.nodia', 'access', 'directory.json')
    rmSync(directory, { force: true })
    mkdirSync(directory)
    await assert.rejects(approve(pc, invited.invitation, shown))
    const { devices, enabled, include, nodes } = stateOf(pc)
    assert.deepEqual([devices, enabled, include, nodes], [[], false, 'selected', []])
    // Nothing is set up for a phone that is not there, in either workspace, whatever syncs. The
    // runtime they met in had heard of the phone, so the invitation ends and it goes too.
    await pc.rpc({ method: 'access.sync' })
    await eventually(() => !runtimes(pc, 'one').length && !runtimes(pc, 'two').length, 30_000)
    assert.deepEqual(await pc.rpc({ method: 'access.devices.list' }), [])
    assert.equal(
      (await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })).state,
      'failed'
    )
    rmSync(directory, { recursive: true })
  })

  test('a reset holds off every pass until it has forgotten', async (t) => {
    const { pc, ts } = await ready(t)
    await pairWith(pc, await actor())
    await settled(pc, 1)
    assert.equal(ts.served().length, 1)
    // Taking the address away takes a while, and a pass comes along in the middle of it.
    ts.set({ hang: 'after' })
    const reset = spawn(
      process.execPath,
      [process.env.NODIA_TEST_CLI!, 'access', 'reset', '--confirm'],
      {
        cwd: pc.home,
        env: pc.env,
        stdio: 'ignore'
      }
    )
    const resetting = new Promise<number | null>((resolve) => reset.once('close', resolve))
    await eventually(() => !ts.served().length)
    ts.set({ hang: '' })
    const access = join(pc.home, '.nodia', 'access')
    const before = readFileSync(join(access, 'state.json'), 'utf8')
    let passed = false
    const passing = pc.nodia(['access', 'sync']).then((ran) => ((passed = true), ran))
    // The turn is the reset's, and stays it: two and a half seconds on the pass has not ended,
    // and nothing was written or signed meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal(readFileSync(join(access, 'sync.lock'), 'utf8'), String(reset.pid))
    assert.equal(passed, false)
    assert.equal(readFileSync(join(access, 'state.json'), 'utf8'), before)
    assert.equal(await resetting, 0)
    // The pass waited its turn and then found nothing to do. Nothing is served that nothing
    // remembers.
    assert.notEqual((await passing).code, 0)
    assert.deepEqual(ts.served(), [])
    assert.equal(existsSync(join(access, 'state.json')), false)
  })

  test('a workspace made while a person is walked through pairing is not taken for deleted', async (t) => {
    const { pc } = alone(t)
    pc.tailscale('two')
    await pc.up('first', 'two')
    const one = await actor()
    await pairWith(pc, one)
    await settled(pc, 1)
    // A second machine has no Tailscale, so pairing the next phone stops to ask about it.
    await pc.up('attic', 'three')
    const child = spawn(
      'script',
      ['-qec', `${process.execPath} ${process.env.NODIA_TEST_CLI} pair`, '/dev/null'],
      { cwd: pc.home, env: pc.env, stdio: ['pipe', 'pipe', 'ignore'] }
    )
    t.after(() => child.kill('SIGKILL'))
    let screen = ''
    child.stdout.on('data', (chunk) => (screen += chunk))
    await eventually(() => /three has no Tailscale/.test(screen), 30_000)
    // While it waits for an answer, a workspace is created and phones are told of it.
    const late = await pc.up('late', 'two')
    const listed = () => pc.rpc({ method: 'access.list' })
    await eventually(
      async () => (await listed()).rows.find((r) => r.workspace === late.workspaceId)?.direct,
      30_000
    )
    child.stdin.write('n\n')
    await eventually(() => /scan this code inside the app/.test(screen), 30_000)
    // What pairing knew from before the question is not what it goes by afterwards.
    const { rows, tombstones } = await listed()
    assert.ok(rows.find((r) => r.workspace === late.workspaceId)?.node)
    assert.deepEqual(
      tombstones.filter((d) => d.workspace === late.workspaceId),
      []
    )
    child.stdin.write('\x03')
    await new Promise((resolve) => child.once('close', resolve))
  })

  test('what this computer serves for an invitation is on record first and goes with it', async (t) => {
    const killed = async () => {
      const { pc } = alone(t)
      // The address is made, and the process that asked for it is gone before it hears so.
      const ts = pc.tailscale(undefined, { hang: 'after' })
      pc.rpc({ method: 'access.pair.start', include: 'all' }).catch(() => {})
      const [port] = await eventually(() => (ts.served().length ? ts.served() : undefined))
      pc.cut()
      assert.equal(stateOf(pc).pairings[0].here, port)
      ts.set({ hang: '' })
      await pc.rpc({ method: 'access.sync' })
      assert.deepEqual(ts.served(), [])
    }
    const cancelled = async () => {
      const { pc } = alone(t)
      const ts = pc.tailscale()
      const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      assert.equal(ts.served().length, 1)
      await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
      await eventually(() => !ts.served().length, 30_000)
    }
    const used = async () => {
      const { pc } = alone(t)
      const ts = pc.tailscale()
      await pairWith(pc, await actor())
      // It stays a while for a reply that got lost. Then its process is gone, and so is this.
      assert.equal(ts.served().length, 1)
      pc.cut()
      await pc.rpc({ method: 'access.sync' })
      assert.deepEqual(ts.served(), [])
    }
    await Promise.all([killed(), cancelled(), used()])
  })

  test('the shared address is on record before it is made, and a moved workspace gives back the old ones', async (t) => {
    const begun = async () => {
      const { pc, cloud, machines } = await withCloud(t)
      machines.add('cloud', 'a')
      // The provider makes the second address, the shared one, and never says so.
      cloud.settings.lose = { call: 'expose', from: 2 }
      pc.rpc({ method: 'access.pair.start', include: 'all' }).catch(() => {})
      await eventually(() => cloud.addresses().length === 2, 30_000)
      pc.cut()
      cloud.settings.lose = undefined
      assert.match(stateOf(pc).home.slug, /^[a-z0-9]{20,}$/)
      await pc.rpc({ method: 'access.sync' })
      assert.deepEqual(cloud.addresses(), [])
    }
    const moved = async () => {
      const { pc, cloud, machines } = await withCloud(t)
      machines.add('cloud', 'a')
      await pairWith(pc, await actor())
      await settled(pc, 1)
      assert.deepEqual(
        cloud.addresses().map((a) => a.session),
        ['sba', 'sba']
      )
      // The workspace is on another machine now, which does not run. Nothing will ask for an
      // address there, and the ones of the machine it left are not kept for it.
      machines.replace('cloud', 'a', 'z', 'paused')
      await pc.rpc({ method: 'access.sync' })
      assert.deepEqual(cloud.addresses(), [])
      assert.deepEqual(stateOf(pc).leaving ?? [], [])
    }
    await Promise.all([begun(), moved()])
  })

  test('an invitation outlasts a restart of the runtime it waits in, and a workspace holds two at a time', async (t) => {
    const { pc, workspaceId } = await ready(t)
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    await runtime(pc, 'first', workspaceId, 'stop')
    await runtime(pc, 'first', workspaceId, 'start')
    // The mailbox is taken up again there, and a phone that comes afterwards finds it.
    const [first, second] = await Promise.all([actor(), actor()])
    const paired = await eventually(async () => {
      const digits = Promise.withResolvers<string>()
      const pairing = pairPhone(first, invited, digits.resolve)
      pairing.catch(digits.reject)
      const shown = await digits.promise.catch(() => undefined)
      if (!shown) return
      await approve(pc, invited.invitation, shown)
      return pairing
    }, 30_000)
    assert.equal(paired.view.rows.length, 1)
    // An invitation stays for two minutes after its phone came in, for a reply that got lost.
    // Two of those make room when a third phone is paired within that time.
    const [third, fourth] = await Promise.all([actor(), actor()])
    await pairWith(pc, second)
    await pairWith(pc, third)
    // Two that still wait for their phones do not. The one after them is told why, and not to
    // check a network that is fine.
    await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const last = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    await assert.rejects(
      pc.rpc({ method: 'access.pair.start', include: 'all' }),
      /Two invitations are open at that workspace/
    )
    // One of them is cancelled, and there is room again.
    await pc.rpc({ method: 'access.pair.cancel', invitation: last.invitation })
    await eventually(async () => (await pairWith(pc, fourth).catch(() => undefined)) !== undefined)
    assert.equal((await pc.rpc({ method: 'access.devices.list' })).length, 4)
  })

  test('a workspace that is busy for a moment is asked again, and --via asks no machine but its own', async (t) => {
    const busy = async () => {
      const { pc, ts } = await ready(t)
      // Somebody else is using the workspace: its lock is held for a second and a half.
      const lock = join(pc.home, '.nodia', 'workspaces', 'first.json.lock')
      writeFileSync(lock, String(process.pid))
      const held = setTimeout(() => rmSync(lock, { force: true }), 1500)
      t.after(() => clearTimeout(held))
      // That is no reason to say that nothing can be paired through.
      const { invitation } = await pc.rpc({ method: 'access.pair.start', include: 'all' })
      assert.equal(ts.served().length, 1)
      await pc.rpc({ method: 'access.pair.cancel', invitation })
    }
    const named = async () => {
      const { pc } = alone(t)
      for (const host of ['one', 'two']) pc.tailscale(host)
      await pc.up('first', 'one')
      await pc.up('second', 'two')
      // The other machine is off: it takes the connection and says nothing for half a minute.
      pc.silent('two', 30)
      const began = Date.now()
      const pairing = pc.nodia(['pair', '--via', 'first'])
      const file = join(pc.home, '.nodia', 'access', 'state.json')
      const [{ invitation }] = await eventually(() => existsSync(file) && stateOf(pc).pairings)
      await eventually(
        async () => (await pc.rpc({ method: 'access.pair.status', invitation })).state === 'waiting'
      )
      const took = Date.now() - began
      // Less than the other machine stays silent, on any machine.
      assert.ok(took < (patient > 1 ? 27_000 : 12_000), `the invitation was out after ${took} ms`)
      // Nobody asked that machine about its Tailscale on the way.
      assert.doesNotMatch(pc.asked('two'), /tailscale/)
      await pc.rpc({ method: 'access.pair.cancel', invitation })
      await pairing
    }
    // Both to their end, so that neither is left running when the other one fails.
    for (const ended of await Promise.allSettled([busy(), named()]))
      if (ended.status === 'rejected') throw ended.reason
  })

  test('one phone is let in at a time, and an undo takes back no more than its approval wrote', async (t) => {
    const { pc, workspaceId } = await ready(t)
    const daemon = () => daemonPid(join(pc.hosts, 'one'), { workspace: workspaceId } as never)
    // Lets a phone in as far as writing it down, and then ends everybody who could finish that
    // or take it back: the process that asked, and the one of the invitation.
    const cutOff = async (invitation: string, verification: string) => {
      process.kill(daemon(), 'SIGSTOP')
      const asking = spawn(process.execPath, [process.env.NODIA_TEST_CLI!, 'rpc'], {
        cwd: pc.home,
        env: pc.env,
        stdio: ['pipe', 'ignore', 'ignore']
      })
      asking.stdin.end(
        JSON.stringify({
          version: 1,
          method: 'access.pair.approve',
          invitation,
          verification,
          scopes: ['inventory', 'attach'],
          acceptShellAccess: true
        })
      )
      const holding = await eventually(() =>
        stateOf(pc).pairings?.find(
          (p: { invitation: string; approving?: object }) =>
            p.invitation === invitation && p.approving
        )
      )
      asking.kill('SIGKILL')
      process.kill(holding.pid, 'SIGKILL')
      process.kill(daemon(), 'SIGCONT')
    }
    const members = async () =>
      (await pc.rpc({ method: 'access.devices.list' })).flatMap((d) =>
        d.revocation ? [] : [d.device]
      )

    // Two invitations are out, with a phone at each. The first is cut off while it is let in.
    const [x, y] = await Promise.all([actor(), actor()])
    const a = await atTheNumber(pc, x)
    a.pairing.catch(() => {})
    const b = await atTheNumber(pc, y)
    await cutOff(a.invited.invitation, a.shown)
    assert.equal(stateOf(pc).devices.length, 1)
    // The second comes in after it. It was promised every workspace, and what the first one
    // wrote is not what it has that from.
    await approve(pc, b.invited.invitation, b.shown)
    const second = await b.pairing
    assert.equal(second.view.rows.length, 1)
    await pc.rpc({ method: 'access.sync' })
    await pc.rpc({ method: 'access.sync' })
    assert.deepEqual(await members(), [y.me.key])
    assert.equal(stateOf(pc).include, 'all')
    await settled(pc, 1)
    assert.equal((await ask(y, second)).view.rows.length, 1)

    // That phone is approved once more with the keys it has, cut off again, and then revoked.
    // Taking the approval back does not bring back the phone as it was before.
    const c = await atTheNumber(pc, y)
    c.pairing.catch(() => {})
    await cutOff(c.invited.invitation, c.shown)
    await pc.rpc({ method: 'access.devices.revoke', device: y.me.key })
    await pc.rpc({ method: 'access.sync' })
    assert.deepEqual(await members(), [])
    assert.deepEqual(stateOf(pc).devices, [])
  })

  test('a reset waits for an address that pairing is making, and takes it along', async (t) => {
    const { pc, cloud, machines } = await withCloud(t)
    machines.add('cloud', 'a')
    // The provider takes the request for an address and does not begin with it yet.
    cloud.settings.hold = 'expose'
    const starting = pc.rpc({ method: 'access.pair.start', include: 'all' })
    starting.catch(() => {})
    await eventually(() => cloud.calls.includes('expose'))
    const file = join(pc.home, '.nodia', 'access', 'state.json')
    let over = false
    const resetting = pc.nodia(['access', 'reset', '--confirm']).then((ran) => ((over = true), ran))
    // The reset ends the invitation, and then waits for whoever is still making something for
    // it: two seconds on it has not ended and no record is gone.
    await eventually(() => !stateOf(pc).pairings?.length)
    await new Promise((resolve) => setTimeout(resolve, 2000))
    assert.equal(over, false)
    assert.equal(existsSync(file), true)
    cloud.settings.hold = undefined
    const reset = await resetting
    assert.equal(reset.code, 0, reset.stderr)
    await assert.rejects(starting)
    // The address was made after all, and went with the reset. None is left that nothing
    // remembers.
    assert.ok(cloud.calls.includes('delete'))
    assert.deepEqual(cloud.addresses(), [])
    assert.equal(existsSync(file), false)
  })

  test('a pairing that loses its process half way is undone by the next command that syncs', async (t) => {
    const { pc, ts, workspaceId } = await ready(t)
    // The address is made, and the command that made it never comes back.
    ts.set({ hang: 'after' })
    const starting = pc.rpc({ method: 'access.pair.start', include: 'all' })
    starting.catch(() => {})
    const [port] = await eventually(() => (ts.served().length ? ts.served() : undefined))
    pc.cut()
    assert.deepEqual(runtimes(pc, 'one'), [workspaceId])
    assert.deepEqual(await pc.rpc({ method: 'access.devices.list' }), [])
    ts.set({ hang: '' })
    await pc.nodia(['ls'])
    // That was a command that does not sync. This one does.
    assert.deepEqual(ts.served(), [port])
    await pc.rpc({ method: 'access.sync' })
    await nothingLeft(pc, ts, port)

    // The other half way: the program is copied into the workspace, and the command is gone
    // before it has written down that it did so.
    const other = await ready(t)
    const node = join(other.pc.hosts, 'one', 'bin', 'node')
    writeFileSync(
      node,
      `#!/bin/sh\ncase " $* " in *" enroll "*) sleep 60;; esac\nexec "${process.execPath}" "$@"\n`
    )
    chmodSync(node, 0o755)
    other.pc.rpc({ method: 'access.pair.start', include: 'all' }).catch(() => {})
    await eventually(() =>
      existsSync(join(other.pc.hosts, 'one', '.nodia-runtime', other.workspaceId, 'runtime.cjs'))
    )
    other.pc.cut()
    rmSync(node)
    assert.deepEqual(stateOf(other.pc).nodes, [])
    // The machine is away when that is first noticed. What is left there stays on record, and
    // is taken away by the pass that finds the machine back.
    writeFileSync(join(other.pc.root, 'offline-one'), '')
    await other.pc.rpc({ method: 'access.sync' })
    assert.deepEqual(runtimes(other.pc, 'one'), [other.workspaceId])
    assert.deepEqual(stateOf(other.pc).strays, [other.workspaceId])
    rmSync(join(other.pc.root, 'offline-one'))
    await other.pc.rpc({ method: 'access.sync' })
    assert.deepEqual(runtimes(other.pc, 'one'), [])
    const { pairings, strays } = stateOf(other.pc)
    assert.deepEqual([pairings ?? [], strays ?? []], [[], []])
  })
})
