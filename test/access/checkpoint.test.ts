import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  Object.assign(LuxorSandbox.prototype as object, {
    async get(id: string) {
      const state = JSON.parse(readFileSync(process.env.NODIA_STANDIN_CLOUD!, 'utf8'))[id]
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
    const cloud = join(pc.root, 'cloud.json')
    const log = join(pc.root, 'sdk.log')
    const boxes: Box[] = []
    const stored: { name: string; sourceBoxName: string; project: string }[] = []
    const projects: string[] = []
    const requests: string[] = []
    const submitted: { name: string; snapshot?: string }[] = []
    const control = { loseNextSubmission: false }
    const publish = () =>
      writeFileSync(
        cloud,
        JSON.stringify(Object.fromEntries(boxes.map((b) => [b.sandboxId, b.state])))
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
        if (!id) return reply({ boxes: boxes.map((b) => ({ ...b, provider: 'tenki' })) })
        return box ? reply({ ...box, provider: 'tenki' }) : reply({}, 404)
      }
      if (!id) {
        // A new VM. It exists from here on, whether or not the caller ever hears about it.
        const n = boxes.length + 1
        const projectRoot = projects[Number(body.projectId.slice(1))]
        boxes.push({
          id: 'box' + n,
          sandboxId: 'sb' + n,
          name: body.name,
          projectRoot,
          state: 'RUNNING'
        })
        submitted.push({ name: body.name, snapshot: body.opts.snapshot })
        publish()
        if (control.loseNextSubmission) {
          control.loseNextSubmission = false
          return void request.socket.destroy()
        }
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
      vm(letter: string, projectRoot: string) {
        const n = boxes.length + 1
        const name = 'nodia-' + letter.repeat(24)
        boxes.push({ id: 'box' + n, sandboxId: 'sb' + n, name, projectRoot, state: 'RUNNING' })
        publish()
        mkdirSync(join(pc.home, '.nodia', name), { recursive: true })
        const at = Date.now() + 600_000
        writeFileSync(
          join(pc.home, '.nodia', name, 'state.json'),
          JSON.stringify({ boxId: 'box' + n, sandboxId: 'sb' + n, limitAt: at, idleAt: at })
        )
        return { workspace: 'ws-' + letter.repeat(24), box: boxes[n - 1] }
      },
      async nodia(args: string[], cwd = pc.home) {
        const child = spawn(
          process.execPath,
          ['--enable-source-maps', fileURLToPath(import.meta.url), 'checkpoint', ...args],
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

    // The hub starts the VM and its reply is lost. Asking again must not start another.
    w.control.loseNextSubmission = true
    assert.equal((await restore(one)).code, 1)
    assert.equal((await restore(one)).code, 1)
    assert.equal(w.submitted.length, 1)

    // Having looked, the person asks for another one. That answer never reaches them either.
    const done = await restore(one, '--again')
    assert.equal(done.code, 0)
    const made = done.json()
    assert.deepEqual(
      [made.instanceId, made.previousInstance, made.started],
      ['box3.sb3', 'box1.sb1', true]
    )
    const repeated = await restore(one, '--again')
    assert.equal(repeated.code, 0)
    assert.deepEqual(repeated.json(), { ...made, started: false })
    // The same words still mean the same VM after it sat idle and was paused.
    w.boxes[2].state = 'PAUSED'
    w.publish()
    assert.deepEqual((await restore(one, '--again')).json(), repeated.json())
    assert.equal(w.submitted.length, 2)

    // Another checkpoint is another request. It replaces the VM that is current and paused now.
    const next = await restore(two)
    assert.equal(next.code, 0)
    assert.equal(next.json().previousInstance, 'box3.sb3')
    assert.deepEqual(
      w.submitted.map((s) => s.snapshot),
      [one.ref, one.ref, two.ref]
    )
    assert.equal(new Set(w.submitted.map((s) => s.name)).size, 3)

    // Nothing ever touched a VM that was replaced, and everything else names the newest one.
    assert.equal(w.requests.filter((r) => /box[13]\/(pause|resume|destroy)/.test(r)).length, 0)
    assert.equal(
      JSON.parse(readFileSync(join(registry, 'demo.json'), 'utf8')).target.instance,
      'box4.sb4'
    )
    await eventually(() => w.sdk().includes('sync'))
  })
}
