import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import http2 from 'node:http2'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LuxorSandbox } from '@tenkicloud/sandbox'
import { eventually } from './guest'
import { computer } from './owner-computer'

// Run as a command, this file is `nodia` with a stand-in for the provider's SDK: each VM is running
// or paused as the file named here says, and every use of the SDK is written down.
if (process.env.NODIA_STANDIN_CLOUD) {
  const note = (line: string) => appendFileSync(process.env.NODIA_STANDIN_LOG!, line + '\n')
  // The constructor of the real client dials out. Nothing may, and an attempt is on the record.
  Object.assign(http2, {
    connect() {
      note('dial')
      throw new Error('A test tried to reach the provider')
    }
  })
  syncBuiltinESMExports()
  Object.assign(globalThis, { NODIA_GIT_SHIM: '' })
  const answers: [string, string][] = [
    ['sha256sum "/var/tmp/$1/repo.tar"', 'c'.repeat(64)],
    ['ssh-keygen -q -t ed25519 -N "" -f host', 'ssh-ed25519 ' + 'A'.repeat(68)],
    ['tar --extract', ''],
    ['rm -rf -- "/var/tmp/$1"', ''],
    ['agentbox-git', '']
  ]
  const cloud = (): Record<string, { state: string; name: string }> =>
    JSON.parse(readFileSync(process.env.NODIA_STANDIN_CLOUD!, 'utf8'))
  Object.assign(LuxorSandbox.prototype as object, {
    async list() {
      note('list')
      return Object.entries(cloud()).map(([id, { state, name }]) => ({
        id,
        state,
        metadata: { agentbox: 'true', 'agentbox.name': name },
        release() {}
      }))
    },
    async get(id: string) {
      const { state } = cloud()[id] ?? {}
      if (!state) throw new Error('No such VM')
      note('get ' + id)
      const view = {
        id,
        state,
        sticky: false,
        timeoutAt: new Date(Date.now() + 600_000),
        networkMode: 'OPEN',
        release() {},
        async refresh() {},
        async update(options: { maxDurationMs: number }) {
          view.timeoutAt = new Date(Date.now() + options.maxDurationMs)
        },
        async exec(command: string[]) {
          const answer = answers.find(([part]) => command.join(' ').includes(part))
          return {
            exitCode: answer ? 0 : 1,
            status: answer ? 'SUCCEEDED' : 'FAILED',
            stdout: Buffer.from(answer?.[1] ?? '')
          }
        }
      }
      return view
    },
    close() {}
  })
  // Phone access publishes a change by starting this program again.
  if (process.argv[2] === 'access') note('sync')
  else {
    const { nodia } = await import('../../src/main')
    await nodia(process.argv.slice(2))
  }
} else {
  type Box = { id: string; sandboxId: string; name: string; projectRoot: string; state: string }

  // A person's computer with the local AgentBox hub and the provider behind it, both stand-ins.
  async function setup(t: TestContext) {
    const pc = computer()
    t.after(() => pc.close())
    // The real command line dials the provider as soon as it has any token. Nothing here may.
    const guard = join(pc.root, 'offline.cjs')
    writeFileSync(
      guard,
      `for (const name of ['http2', 'tls'])
  require('node:' + name).connect = () => {
    throw new Error('A test tried to reach the network')
  }`
    )
    pc.env.NODE_OPTIONS = '--require ' + guard
    const cloud = join(pc.root, 'cloud.json')
    const log = join(pc.root, 'sdk.log')
    const boxes: Box[] = []
    const stored: { name: string; sourceBoxName: string; project: string }[] = []
    const projects: string[] = []
    const requests: string[] = []
    const submitted: { name: string; snapshot?: string }[] = []
    // What the hub does with the next submission, and whether it can list what it has.
    const control = {
      next: 'accept' as 'accept' | 'refuse' | 'drop' | 'start late' | 'start and fail',
      lists: true
    }
    // VMs that were started and do not show anywhere yet.
    const hidden: Box[] = []
    let made = 0
    const publish = () =>
      writeFileSync(
        cloud,
        JSON.stringify(
          Object.fromEntries(boxes.map((b) => [b.sandboxId, { state: b.state, name: b.name }]))
        )
      )
    const hub = createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://hub')
      const [, , , kind, id, action] = url.pathname.split('/')
      requests.push(request.method + ' ' + url.pathname)
      let text = ''
      for await (const chunk of request) text += chunk
      const body = text ? JSON.parse(text) : {}
      const box = boxes.find((b) => b.id === id)
      const reply = (value: object, status = 200) =>
        response.writeHead(status).end(JSON.stringify(value))
      if (kind === 'providers') return reply({ providers: [{ id: 'tenki', configured: true }] })
      if (kind === 'projects') {
        if (!projects.includes(body.path)) projects.push(body.path)
        return reply({ id: 'p' + projects.indexOf(body.path), path: body.path })
      }
      if (kind === 'jobs')
        return reply(
          id
            ? { id, status: 'done', boxId: id.replace('job', 'box'), provider: 'tenki' }
            : { jobs: [] }
        )
      if (kind === 'checkpoints') {
        const project = url.searchParams.get('project')!
        if (request.method === 'DELETE') {
          const ref = url.searchParams.get('ref')
          stored.splice(0, stored.length, ...stored.filter((s) => s.name !== ref))
          return reply({ ok: true, removed: ['tenki'] })
        }
        const items = stored
          .filter((s) => s.project === project)
          .map((s) => ({ ...s, provider: 'tenki', kind: 'snapshot' }))
        return reply({ projects: [{ projectRoot: project, items }] })
      }
      if (kind !== 'boxes') return reply({}, 404)
      if (request.method === 'GET') {
        if (!id && !control.lists) return reply({}, 500)
        if (!id) return reply({ boxes: boxes.map((b) => ({ ...b, provider: 'tenki' })) })
        return box ? reply({ ...box, provider: 'tenki' }) : reply({}, 404)
      }
      if (!id) {
        const how = control.next
        control.next = 'accept'
        if (how === 'refuse') return reply({ error: 'No capacity' }, 400)
        if (how === 'drop') return void request.socket.destroy()
        // A new VM. It exists from here on, whether or not the caller ever hears about it.
        const n = ++made
        const projectRoot = projects[Number(body.projectId.slice(1))]
        const started = {
          id: 'box' + n,
          sandboxId: 'sb' + n,
          name: body.name,
          projectRoot,
          state: 'RUNNING'
        }
        ;(how === 'start late' ? hidden : boxes).push(started)
        submitted.push({ name: body.name, snapshot: body.opts.snapshot })
        publish()
        if (how === 'start late') return void request.socket.destroy()
        if (how === 'start and fail') return reply({ error: 'Something broke' }, 500)
        return reply({ jobId: 'job' + n })
      }
      if (!box) return reply({}, 404)
      if (action === 'checkpoint') {
        stored.push({ name: body.name, sourceBoxName: box.name, project: box.projectRoot })
        return reply({ ok: true, ref: body.name, kind: 'snapshot', provider: 'tenki' })
      }
      return reply({ ok: true })
    })
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      hub.closeAllConnections()
      hub.close()
    })
    mkdirSync(join(pc.home, '.agentbox', 'hub'), { recursive: true })
    writeFileSync(join(pc.home, '.agentbox', 'hub', 'token'), 'local')
    writeFileSync(log, '')
    publish()
    const env = {
      ...pc.env,
      AGENTBOX_RELAY_PORT: String((hub.address() as AddressInfo).port),
      LUXOR_AUTH_TOKEN: 'lx_unused',
      NODIA_STANDIN_CLOUD: cloud,
      NODIA_STANDIN_LOG: log
    }
    return {
      pc,
      boxes,
      requests,
      submitted,
      control,
      publish,
      sdk: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
      stop() {
        hub.closeAllConnections()
        hub.close()
      },
      // A VM that already exists, as Orca or `nodia up` would have left it.
      vm(letter: string, projectRoot: string, at = Date.now() + 600_000) {
        const n = ++made
        const name = 'nodia-' + letter.padEnd(24, letter)
        const box = { id: 'box' + n, sandboxId: 'sb' + n, name, projectRoot, state: 'RUNNING' }
        boxes.push(box)
        publish()
        mkdirSync(join(pc.home, '.nodia', name), { recursive: true })
        writeFileSync(
          join(pc.home, '.nodia', name, 'state.json'),
          JSON.stringify({ boxId: 'box' + n, sandboxId: 'sb' + n, limitAt: at, idleAt: at })
        )
        return { workspace: 'ws-' + name.slice(6), box, state: join(pc.home, '.nodia', name) }
      },
      // The person destroys a VM where the hub shows it.
      remove(name: string) {
        boxes.splice(0, boxes.length, ...boxes.filter((b) => b.name !== name))
        publish()
      },
      // What was started shows at last.
      appear() {
        boxes.push(...hidden.splice(0))
        publish()
      },
      // Six minutes go by for every submission whose outcome is still unknown.
      later() {
        for (const name of readdirSync(join(pc.home, '.nodia'))) {
          const file = join(pc.home, '.nodia', name, 'state.json')
          const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
          if (saved.pendingAt && !saved.jobId)
            writeFileSync(file, JSON.stringify({ pendingAt: saved.pendingAt - 6 * 60_000 }))
        }
      },
      nodia(args: string[], cwd = pc.home) {
        return this.run(['checkpoint', ...args], cwd)
      },
      async run(args: string[], cwd = pc.home) {
        const child = spawn(
          process.execPath,
          ['--enable-source-maps', fileURLToPath(import.meta.url), ...args],
          { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d) => (stdout += d))
        child.stderr.on('data', (d) => (stderr += d))
        const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
        return { code, stdout, stderr, json: () => JSON.parse(stdout) }
      }
    }
  }
  const ref = 'cp-' + 'a'.repeat(32)

  test('a checkpoint command without its consent explains and contacts nothing', async (t) => {
    const w = await setup(t)
    const { workspace } = w.vm('a', w.pc.project('demo'))
    w.requests.length = 0
    for (const args of [['create'], ['create', '--json'], ['restore', ref], ['delete', ref]]) {
      const refused = await w.nodia([...args, '--workspace', workspace])
      assert.equal(refused.code, 2)
      assert.equal(refused.stdout, '')
      assert.notEqual(refused.stderr, '')
    }
    assert.deepEqual(w.requests, [])
    assert.deepEqual(w.sdk(), [])
    // What is wrong with the command itself is exit 1, and equally quiet.
    for (const args of [
      ['restore', 'cp-1', '--accept-charges'],
      ['list', '--all', '--name', 'x'],
      ['keep'],
      ['constructor', ref, '--workspace', workspace]
    ])
      assert.equal((await w.nodia(args)).code, 1)
    assert.deepEqual(w.requests, [])
    assert.deepEqual(w.sdk(), [])
  })

  test('checkpoints are made, listed and deleted, and --all finds an unlisted VM', async (t) => {
    const w = await setup(t)
    const { workspace } = w.vm('a', w.pc.project('demo'))
    const select = ['--workspace', workspace, '--json']
    const first = (await w.nodia(['create', '--accept-snapshot', ...select])).json()
    const made = await w.nodia(['create', '--accept-snapshot', ...select])
    assert.equal(made.code, 0)
    const second = made.json()
    assert.equal(second.workspaceId, workspace)
    assert.match(second.ref, /^cp-[a-f0-9]{32}$/)

    const listed = (await w.nodia(['list', ...select])).json()
    assert.deepEqual(
      listed.checkpoints.map((c: { ref: string; available: boolean }) => [c.ref, c.available]),
      [
        [second.ref, true],
        [first.ref, true]
      ]
    )
    const table = await w.nodia(['list', '--workspace', workspace])
    assert.equal(table.code, 0)
    assert(table.stdout.indexOf(second.ref) < table.stdout.indexOf(first.ref))

    // This machine was never registered by name. Its checkpoints are still found, with its ID.
    assert.deepEqual(JSON.parse((await w.pc.nodia(['ls', '--json'])).stdout), [])
    const all = (await w.nodia(['list', '--all', '--json'])).json()
    assert.deepEqual(
      all.workspaces.map((x: { workspaceId: string }) => x.workspaceId),
      [workspace]
    )
    assert.deepEqual(
      all.workspaces[0].checkpoints.map((c: { ref: string; available: boolean }) => [
        c.ref,
        c.available
      ]),
      [
        [second.ref, true],
        [first.ref, true]
      ]
    )

    const deleted = await w.nodia(['delete', first.ref, '--confirm', ...select])
    assert.equal(deleted.code, 0)
    assert.deepEqual(
      deleted.json().checkpoints.map((c: { ref: string }) => c.ref),
      [second.ref]
    )
    assert(w.requests.includes('DELETE /api/v1/checkpoints'))
    assert.equal((await w.nodia(['delete', first.ref, '--confirm', ...select])).code, 1)

    // A hub that cannot be asked leaves "unknown", which is neither stored nor gone.
    w.stop()
    const blind = await w.nodia(['list', '--all', '--json'])
    assert.equal(blind.code, 0)
    assert.deepEqual(blind.json().workspaces[0].checkpoints, [
      { ref: second.ref, createdAt: second.createdAt, instance: 'box1.sb1', available: null }
    ])
    assert.equal((await w.nodia(['list', ...select])).code, 1)
  })

  test('restoring twice after a lost reply starts one VM and keeps the old one', async (t) => {
    const w = await setup(t)
    const project = w.pc.project('demo')
    const { workspace, box } = w.vm('b', project)
    // Registered by name, with phone access set up.
    const registry = join(w.pc.home, '.nodia', 'workspaces')
    mkdirSync(registry, { recursive: true })
    const target = { provider: 'luxor', instance: 'box1.sb1' }
    writeFileSync(
      join(registry, 'demo.json'),
      JSON.stringify({
        version: 1,
        name: 'demo',
        workspaceId: workspace,
        project,
        createdAt: 1,
        state: 'paused',
        target
      })
    )
    mkdirSync(join(w.pc.home, '.nodia', 'access'), { recursive: true })
    writeFileSync(join(w.pc.home, '.nodia', 'access', 'state.json'), '{}')
    const one = (await w.nodia(['create', '--accept-snapshot', '--name', 'demo', '--json'])).json()
    // Without a name the workspace is the one of the project that the command runs in.
    const two = (await w.nodia(['create', '--accept-snapshot', '--json'], project)).json()
    assert.equal(two.workspaceId, workspace)
    const restore = (point: { ref: string }, ...more: string[]) =>
      w.nodia(['restore', point.ref, '--accept-charges', '--name', 'demo', '--json', ...more])

    // Only a paused VM is replaced, and no VM is started that could not be given a deadline.
    assert.equal((await restore(one)).code, 1)
    box.state = 'PAUSED'
    w.publish()
    const choice = join(w.pc.home, '.nodia', 'power.json')
    writeFileSync(choice, 'damaged')
    assert.equal((await restore(one)).code, 1)
    rmSync(choice)
    // A word that every object knows is not a command, and so needs no consent to be refused.
    assert.equal((await w.nodia(['constructor', one.ref], project)).code, 1)
    assert.equal(w.submitted.length, 0)

    const attempts = () => w.requests.filter((r) => r === 'POST /api/v1/boxes').length

    // The hub says no. Nothing was started, so nothing stands in the way of the same command, not
    // even a hub that cannot list its VMs just then.
    w.control.next = 'refuse'
    assert.equal((await restore(one)).code, 1)
    // That next request is lost before the hub starts anything.
    Object.assign(w.control, { next: 'drop', lists: false })
    assert.equal((await restore(one)).code, 1)
    assert.equal(attempts(), 2)
    w.control.lists = true

    // Nobody knows what became of it. A VM that it started can take a while to show, so for a few
    // minutes the command neither looks nor submits, and says how long that is.
    const early = await restore(one)
    assert.equal(early.code, 1)
    assert.match(early.stderr, /minute/)
    assert.equal(attempts(), 2)

    // After that time it looks, finds nothing and tries again. Now a VM is started, the reply is
    // lost, and the VM does not show at once. A repeat straight away would find nothing either,
    // and must not start a second one.
    w.later()
    w.control.next = 'start late'
    assert.equal((await restore(one)).code, 1)
    assert.deepEqual([attempts(), w.submitted.length], [3, 1])
    assert.equal((await restore(one)).code, 1)
    assert.equal(attempts(), 3)

    // The VM shows. No run starts another: not while it is there, and not while the hub cannot say
    // whether it is. Each time the person is told which VM this is about.
    w.appear()
    w.later()
    const found = await restore(one)
    w.control.lists = false
    const blind = await restore(one)
    w.control.lists = true
    for (const refused of [found, blind]) {
      assert.equal(refused.code, 1)
      assert(refused.stderr.includes(w.submitted[0].name))
    }
    assert.notEqual(found.stderr, blind.stderr)
    assert.equal(attempts(), 3)

    // The person destroys it. The next submission fails with an error of the hub's own, which has
    // started a VM all the same: that is not a refusal, and the next run finds what it left.
    w.remove(w.submitted[0].name)
    w.control.next = 'start and fail'
    assert.equal((await restore(one)).code, 1)
    assert.deepEqual([attempts(), w.submitted.length], [4, 2])
    w.later()
    const left = await restore(one)
    assert.equal(left.code, 1)
    assert(left.stderr.includes(w.submitted[1].name))
    assert.equal(attempts(), 4)

    // That one is destroyed too, and the same command works at last. Its answer is lost as well.
    w.remove(w.submitted[1].name)
    const done = await restore(one)
    assert.equal(done.code, 0)
    const made = done.json()
    assert.deepEqual(
      [made.instanceId, made.previousInstance, made.started],
      ['box4.sb4', 'box1.sb1', true]
    )
    // The run that made it may have ended before the registry heard: a repeat puts that right.
    const demo = join(registry, 'demo.json')
    const entry = JSON.parse(readFileSync(demo, 'utf8'))
    writeFileSync(
      demo,
      JSON.stringify({
        ...entry,
        state: 'paused',
        target: { ...entry.target, instance: 'box1.sb1' }
      })
    )
    const repeated = await restore(one)
    assert.equal(repeated.code, 0)
    assert.deepEqual(repeated.json(), { ...made, started: false })
    assert.deepEqual(JSON.parse(readFileSync(demo, 'utf8')), { ...entry, state: 'running' })
    // The same words still mean the same VM after it sat idle and was paused.
    w.boxes.find((b) => b.id === 'box4')!.state = 'PAUSED'
    w.publish()
    writeFileSync(demo, JSON.stringify({ ...entry, state: 'paused' }))
    assert.deepEqual((await restore(one)).json(), repeated.json())
    assert.equal(JSON.parse(readFileSync(demo, 'utf8')).state, 'paused')
    assert.equal(attempts(), 5)

    // Only --again asks for another VM from the same checkpoint.
    const next = await restore(one, '--again')
    assert.equal(next.code, 0)
    assert.deepEqual(
      [next.json().instanceId, next.json().previousInstance, next.json().started],
      ['box5.sb5', 'box4.sb4', true]
    )
    assert.deepEqual(
      w.submitted.map((s) => s.snapshot),
      [one.ref, one.ref, one.ref, one.ref]
    )
    assert.equal(new Set(w.submitted.map((s) => s.name)).size, 2)

    // Nothing ever touched a VM that was replaced, and everything else names the newest one.
    assert.equal(w.requests.filter((r) => /box[14]\/(pause|resume|destroy)/.test(r)).length, 0)
    assert.equal(
      JSON.parse(readFileSync(join(registry, 'demo.json'), 'utf8')).target.instance,
      'box5.sb5'
    )
    await eventually(() => w.sdk().includes('sync'))
  })

  test('a person who resumes a VM that ran past its window starts a new one', async (t) => {
    const w = await setup(t)
    // `nodia resume old` means the machine that is named after the hash of "old". Its window ran
    // out a minute ago and the provider, with a longer deadline, has kept it running.
    const hash = createHash('sha256').update('old').digest('hex').slice(0, 24)
    const { state } = w.vm(hash, w.pc.project('demo'), Date.now() - 60_000)
    const resumed = await w.run(['resume', 'old', '--expect', 'box1.sb1'])
    assert.equal(resumed.code, 0, resumed.stderr)
    const lease = JSON.parse(readFileSync(join(state, 'state.json'), 'utf8'))
    assert(lease.limitAt > Date.now() + 3 * 60 * 60_000)
    assert.equal(w.requests.filter((r) => r.endsWith('/resume')).length, 0)
  })
}
