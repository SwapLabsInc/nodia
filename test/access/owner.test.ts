import { relayed } from '../../src/access/protocol/schema'
import assert from 'node:assert/strict'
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
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { AccessFault } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { eventually, Phone } from './guest'
import { computer, pairPhone, type Computer, type Paired } from './owner-computer'
import { actor, type Actor } from './network'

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
// What the phone does later, with nothing but what it stored when it paired.
async function refresh(t: TestContext, who: Actor, paired: Paired, version = 1) {
  return eventually(async () => {
    for (const { relay, ticket } of relayed(paired.view.routes)) {
      const { connectRelay } = await import('../../src/access/protocol/relay-client')
      const { openEnvelope, supersedes, verifySnapshot } = await import(
        '../../src/access/protocol/snapshot'
      )
      const link = await connectRelay({ url: relay, identity: who.me, ticket })
      const peers = (await link.peers()).filter((p) => p.role === 'node')
      link.close()
      for (const { peer } of peers) {
        const p = await new Phone(who).connect({ url: relay, ticket }, peer)
        t.after(() => p.close())
        const { snapshot } = await p.channel
          .call('directory.fetch', { have: paired.view })
          .catch(() => p.channel.call('directory.fetch', {}))
        if (!snapshot) continue
        const next = await verifySnapshot(snapshot, paired.owner, who.me.key)
        if (!supersedes(paired.verified, next) || next.manifest.revision < version) continue
        return {
          owner: paired.owner,
          verified: next,
          view: await openEnvelope('device', next, who.me.key, who.keys.seal)
        }
      }
    }
  }, 20_000)
}

test('one pairing before any workspace exists also covers the ones created later', async (t) => {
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
})

test('two phones race for one invitation, and the winner survives a lost reply', async (t) => {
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
})

test('a typed code pairs too, and a phone cannot search for a number that matches', async (t) => {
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
})

test('a revocation is pending until every workspace has confirmed it', async (t) => {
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
})

test('destroying, recreating and failing to list never merge or lose the wrong workspace', async (t) => {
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
})

test('two processes changing state at once lose nothing, and no revision is signed twice', async (t) => {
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
})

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
test('one lying workspace fails alone and cannot hold up a revocation', async (t) => {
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
})

test('a workspace that was excluded still has to hear about a revocation', async (t) => {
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
})

test('members cannot see a pairing in progress, and a failed approval lets nobody in', async (t) => {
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
})

test('without phone access nothing is written, started or asked for', async (t) => {
  const pc = computer()
  t.after(() => pc.close())
  await pc.up('plain', 'one')
  await pc.nodia(['destroy', '--name', 'plain', '--confirm'])
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
  assert.equal(existsSync(join(pc.hosts, 'one', '.nodia-runtime')), false)
  assert.deepEqual(await pc.rpc({ method: 'access.capabilities' }), {
    protocol: 1,
    enabled: false,
    pairing: 'needs_app',
    wake: false,
    idle: false
  })
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
  await assert.rejects(start(pc), /needs a relay and an app address/)
  assert.equal(existsSync(join(pc.home, '.nodia', 'access')), false)
})

test('secrets stay out of output, files that outlive pairing, and process lists', async (t) => {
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
})
