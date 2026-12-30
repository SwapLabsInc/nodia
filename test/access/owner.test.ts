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
import { connect as dial, createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { exportKeys, generateKeys, identity, networkId } from '../../src/access/protocol/keys'
import { AccessFault } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { daemonPid, eventually, freePort, Phone } from './guest'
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

// From here on nobody runs a relay. A phone knows the addresses in its directory and nothing else.
describe('without a relay', { concurrency: true }, () => {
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
    assert.equal(await listening(port), false)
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
    const { paired } = await pairWith(pc, lost)
    await pairWith(pc, kept)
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
    assert.ok(took < 12_000, `one pass took ${took} ms`)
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
    await Promise.all([configured(), ownAddress(), machineWithTailscale(), givenBack()])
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
    await Promise.all([here(true), here(false), nowhere()])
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
    await eventually(() => existsSync(join(pc.home, '.nodia', 'access', 'invitations')))
    const { stdout } = await eventually(async () => {
      const [id] = stateOf(pc).pairings.map((p: { invitation: string }) => p.invitation)
      await pc.rpc({ method: 'access.pair.cancel', invitation: id })
      return pairing
    })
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
      // What it could not take away it says, because after this nothing remembers it.
      assert.equal(/1 address\(es\) could not be taken away/.test(stdout), !reachable, stdout)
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
    ts.set({ backend: 'Running', authUrl: '', https: false, consent: allow })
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
    await other.pc.rpc({ method: 'access.sync' })
    assert.deepEqual(runtimes(other.pc, 'one'), [])
    assert.deepEqual(stateOf(other.pc).pairings ?? [], [])
  })
})
