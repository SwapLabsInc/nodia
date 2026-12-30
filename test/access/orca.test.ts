import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import http2 from 'node:http2'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  LuxorSandbox,
  RegistryImageNotFoundError,
  SnapshotNotFoundError
} from '@tenkicloud/sandbox'
import { z } from 'zod'
import { startRelay } from '../../src/access/relay/server'
import { eventually, scratch } from './guest'
import { computer } from './owner-computer'

const minute = 60_000
const hour = 60 * minute
// What only the provider's own code would write or throw. None of it is for a person.
const noise = 'PROVIDER SAID quota exceeded at /srv/luxor/internal.go'
const release = {
  ref: 'team/nodia-base@sha256:' + 'a'.repeat(64),
  owner: 'luxor',
  imageId: 'image-1',
  snapshotId: 'snap-release'
}

type Snapshot = {
  id: string
  workspaceId: string
  state: string
  sessionId: string
  createdAt: number
  type?: string
  name?: string
  baseImageId?: string
}
// The account and its VMs as the provider knows them.
type Cloud = {
  account: {
    workspace: string
    versions: string[]
    warnings: string[]
    usage: { key: string; current: number; max: number; unit: string }[]
    snapshots: Snapshot[]
    registry?: object
    // The provider answers nothing, and says so in its own words.
    down?: boolean
    // The provider does not answer at all.
    silent?: boolean
  }
  sessions: Record<string, { state: string; name: string; network?: string; builder?: boolean }>
}

// Run as a command, this file is `nodia` with a stand-in for the provider's SDK: the account and
// each VM are as the file named here says, and every use of the SDK is written down.
if (process.env.NODIA_ORCA_STANDIN) {
  const file = process.env.NODIA_ORCA_STANDIN
  const note = (line: string) => appendFileSync(process.env.NODIA_ORCA_LOG!, line + '\n')
  // The constructor of the real client dials out. Nothing may, and an attempt is on the record.
  Object.assign(http2, {
    connect() {
      note('dial')
      throw new Error('A test tried to reach the provider')
    }
  })
  syncBuiltinESMExports()
  Object.assign(globalThis, {
    NODIA_GIT_SHIM: '',
    ...(process.env.NODIA_ORCA_RELEASE ? { NODIA_RELEASE_IMAGE: release } : {})
  })
  const read = (): Cloud => JSON.parse(readFileSync(file, 'utf8'))
  // Calls that a silent provider leaves open. As with the real client, they end when their
  // client is closed.
  const open = new Map<object, (() => void)[]>()
  const ask = async (client: object, what: string) => {
    note(what)
    const cloud = read()
    if (cloud.account.silent) {
      // A connection that stays open keeps its process alive.
      const connection = setInterval(() => {}, 1000)
      await new Promise((_, reject) =>
        open.set(client, [
          ...(open.get(client) ?? []),
          () => {
            clearInterval(connection)
            reject(new Error(noise))
          }
        ])
      )
    }
    if (cloud.account.down) {
      console.error(noise)
      throw new Error(noise)
    }
    return cloud
  }
  const missing = (kind: { prototype: object }) =>
    Object.assign(Object.create(kind.prototype), { message: noise })
  const stored = (s: Snapshot) => ({
    ...s,
    createdAt: new Date(s.createdAt),
    hasRuntimeSecrets: false
  })
  const session = (id: string, cloud: Cloud) => {
    const s = cloud.sessions[id]
    const view = {
      id,
      state: s.state,
      name: s.name,
      sticky: false,
      timeoutAt: new Date(Date.now() + 10 * minute),
      workspaceId: cloud.account.workspace,
      networkMode: s.network ?? 'FULL',
      metadata: s.builder
        ? { 'agentbox.role': 'prepare' }
        : { agentbox: 'true', 'agentbox.name': s.name },
      cpuCores: 2,
      memoryMb: 4096,
      diskSizeGb: 20,
      release() {},
      async refresh() {},
      async update(options: { maxDurationMs: number }) {
        note(`update ${id} ${options.maxDurationMs}`)
        view.timeoutAt = new Date(Date.now() + options.maxDurationMs)
      },
      async exec(command: string[]) {
        const script = command.join(' ')
        // The provider's own code is not quiet either.
        console.error(noise)
        const answers: [string, string, string][] = [
          ['ssh-keygen -q -t ed25519', 'key', 'ssh-ed25519 ' + 'A'.repeat(68)],
          ['nodia-doctor', 'relay', ''],
          ['git worktree list --porcelain', 'inspect', '0 0']
        ]
        const [, name, stdout] = answers.find(([part]) => script.includes(part)) ?? []
        note(`exec ${id} ${name ?? 'unknown'}`)
        return {
          exitCode: name ? 0 : 1,
          status: name ? 'SUCCEEDED' : 'FAILED',
          stdout: Buffer.from(stdout ?? '')
        }
      }
    }
    return view
  }
  Object.assign(LuxorSandbox.prototype as object, {
    async getBaseImageDefaults(this: object) {
      const { account } = await ask(this, 'defaults')
      return {
        workspaceId: account.workspace,
        warnings: account.warnings.map((code) => ({ code })),
        availableBaseImageVersions: account.versions
      }
    },
    async getUsage(this: object) {
      return (await ask(this, 'usage')).account.usage
    },
    async list(this: object) {
      const cloud = await ask(this, 'list')
      return Object.keys(cloud.sessions).map((id) => session(id, cloud))
    },
    async getSnapshot(this: object, id: string) {
      const found = (await ask(this, 'snapshot')).account.snapshots.find((s) => s.id === id)
      if (!found) throw missing(SnapshotNotFoundError)
      return stored(found)
    },
    async listSnapshots(this: object) {
      return (await ask(this, 'snapshots')).account.snapshots.map(stored)
    },
    async resolveRegistryRef(this: object) {
      const { registry } = (await ask(this, 'registry')).account
      if (!registry) throw missing(RegistryImageNotFoundError)
      return registry
    },
    async get(this: object, id: string) {
      const cloud = await ask(this, 'get ' + id)
      if (!cloud.sessions[id]) throw new Error(noise)
      return session(id, cloud)
    },
    async batchGetSessionCosts() {
      return { costs: [] }
    },
    close(this: object) {
      for (const end of open.get(this) ?? []) end()
    }
  })

  // Every state that a person can be left in, each with what they are told about it.
  const sentences = async () => {
    const { discovery } = await import('../../src/setup')
    const { planLaunch } = await import('../../src/launch')
    const { Fault } = await import('../../src/errors')
    const old = /agentbox|tenki/i
    const facts = { ready: false, github: false, claude: false, codex: false }
    type Told = { nextAction: string; remediation?: string }
    const told = (status: object, unplanned?: unknown): Told =>
      discovery({ ...facts, ...status } as never, unplanned)
    const reasons = [new Fault('power'), new Fault('image'), new Error(noise)]
    for (const hub of ['managed', 'external', 'unavailable', 'stopped'])
      for (const source of ['environment', 'agentbox', 'keychain', 'none'])
        for (const tenki of source === 'none' ? ['missing'] : ['verified', 'unverified'])
          for (const image of tenki === 'verified'
            ? ['missing', 'ready', 'unavailable']
            : ['unchecked'])
            for (const reauthRequired of tenki === 'unverified' ? [false, true] : [false]) {
              const status = { hub, source, tenki, image, reauthRequired }
              const where = JSON.stringify(status)
              const { nextAction, remediation } = told(status)
              const planned = tenki === 'verified' && nextAction !== 'retry'
              // Whoever is asked to sign in, or is shown a plan next, needs no other advice.
              if (nextAction === 'login' || planned) assert.equal(remediation, undefined, where)
              else {
                assert(remediation && remediation.length > 20, where)
                assert(!/tenki/i.test(remediation), where)
                // Only a person who has to act in AgentBox itself is given that word.
                if (old.test(remediation))
                  assert(hub === 'external' || source === 'agentbox', where)
              }
              if (!planned) continue
              for (const reason of reasons) {
                const failed = told({ ...status, image: 'unavailable' }, reason)
                assert.equal(failed.nextAction, 'retry')
                assert(failed.remediation && !old.test(failed.remediation), where)
                assert(!failed.remediation.includes('PROVIDER'))
              }
            }
    // What a person has to do differs between these, so what they are told does too.
    const usable = {
      hub: 'managed',
      source: 'environment',
      tenki: 'verified',
      image: 'unavailable'
    }
    const apart = [
      told({ hub: 'external', source: 'keychain', tenki: 'verified', image: 'ready' }),
      told({ hub: 'managed', source: 'none', tenki: 'missing', image: 'unchecked' }),
      told({ hub: 'unavailable', source: 'keychain', tenki: 'verified', image: 'ready' }),
      told({ hub: 'managed', source: 'keychain', tenki: 'unverified', image: 'unchecked' }),
      told(usable),
      ...reasons.map((reason) => told(usable, reason))
    ].map((answer) => answer.remediation)
    assert.equal(new Set(apart).size, apart.length)

    const home = homedir()
    const first = read()
    const texts: string[] = []
    const plan = async (change: (cloud: Cloud) => void = () => {}, hub = 'managed') => {
      const cloud = structuredClone(first)
      change(cloud)
      writeFileSync(file, JSON.stringify(cloud))
      const made = await planLaunch('lx_unused', hub as never)
      assert(made.notes.length >= 2 && made.notes.every((n) => typeof n === 'string' && n))
      texts.push(
        ...made.notes,
        made.consent ?? '',
        made.blocked?.text ?? '',
        made.blocked?.label ?? ''
      )
      return made
    }
    const running = (network: string) => (cloud: Cloud) => {
      cloud.sessions.sb9 = { state: 'RUNNING', name: 'nodia-' + '9'.repeat(24), network }
    }
    // The image that this computer prepared, on a network that was seen to work: nothing to ask.
    const plain = await plan(running('FULL'))
    assert.deepEqual(
      [plain.image.kind, plain.consent, plain.blocked],
      ['local', undefined, undefined]
    )
    assert.equal(plain.awayMs, 4 * hour)
    // A network that nobody has seen working, or that the account restricts, is said.
    const unknown = await plan()
    const restricted = await plan((cloud) => cloud.account.warnings.push('RESTRICTED_NETWORK'))
    const cut = await plan(running('RESTRICTED'))
    assert.equal(unknown.notes.length, plain.notes.length + 1)
    assert.equal(restricted.notes.length, plain.notes.length + 1)
    assert.notEqual(restricted.notes.at(-1), unknown.notes.at(-1))
    assert.deepEqual(cut.notes, restricted.notes)
    // Installing the local tools asks for consent. So does every image that is not there yet.
    const install = await plan(running('FULL'), 'stopped')
    assert(install.install && install.consent)
    const full = (cloud: Cloud) => {
      cloud.account.usage.push({ key: 'max_concurrent_jobs', current: 5, max: 5, unit: 'count' })
    }
    const crowded = await plan(full)
    assert.deepEqual([crowded.issue, crowded.blocked?.method], ['quota', 'setup.status'])
    rmSync(join(home, '.nodia', 'git-relay.pid'))
    const outdated = await plan()
    assert.deepEqual([outdated.relayUpdate, outdated.blocked?.method], [true, 'setup.updateRelay'])
    writeFileSync(
      join(home, '.nodia', 'git-relay.pid'),
      readFileSync(join(home, '.nodia', 'hub.pid'))
    )

    rmSync(join(home, '.agentbox', 'tenki-prepared.json'))
    const found = (cloud: Cloud) => {
      cloud.sessions.builder = { state: 'PAUSED', name: 'agentbox-prepare', builder: true }
      cloud.account.snapshots = [
        {
          id: 'snap-found',
          workspaceId: cloud.account.workspace,
          state: 'READY',
          sessionId: 'builder',
          createdAt: Date.UTC(2026, 0, 2),
          type: 'USER',
          name: 'agentbox-base-2026-01-02_00-00-00-000',
          baseImageId: 'sandbox'
        }
      ]
    }
    const recovered = await plan(found)
    assert.equal(recovered.image.kind, 'recover')
    // Trusting an image that was found means knowing which one, and from when.
    assert(recovered.consent?.includes('snap-found') && recovered.consent.includes('2026'))
    const built = await plan((cloud) => (cloud.account.snapshots = []))
    assert(built.image.kind === 'build' && built.consent && !built.blocked)
    assert.notEqual(built.consent, recovered.consent)
    const baseless = await plan((cloud) => {
      cloud.account.snapshots = []
      cloud.account.versions = []
    })
    assert.deepEqual([baseless.issue, baseless.blocked?.method], ['base', 'setup.status'])
    assert.notEqual(baseless.blocked?.text, crowded.blocked?.text)
    const prebuilt = await plan((cloud) => {
      cloud.account.snapshots = []
      cloud.account.registry = {
        kind: 'snapshot',
        owningWorkspaceId: release.owner,
        imageId: release.imageId,
        snapshotId: release.snapshotId
      }
    })
    assert.deepEqual([prebuilt.image.kind, prebuilt.consent], ['prebuilt', undefined])
    assert.equal(prebuilt.notes.length, unknown.notes.length + 1)

    // The running time is part of every plan, and of what an approval approves.
    writeFileSync(join(home, '.nodia', 'power.json'), JSON.stringify({ version: 1, awayMs: hour }))
    const shorter = await plan()
    const again = await plan()
    assert.equal(shorter.awayMs, hour)
    assert.equal(again.approval, shorter.approval)
    assert.notEqual(shorter.notes[1], built.notes[1])
    writeFileSync(
      join(home, '.nodia', 'power.json'),
      JSON.stringify({ version: 1, awayMs: 4 * hour })
    )
    assert.equal((await plan((cloud) => (cloud.account.snapshots = []))).approval, built.approval)
    assert.notEqual(shorter.approval, (await plan()).approval)
    // Without a running time that can be read there is no plan, and the provider is not asked.
    writeFileSync(join(home, '.nodia', 'power.json'), 'damaged')
    const asked = readFileSync(process.env.NODIA_ORCA_LOG!, 'utf8')
    await assert.rejects(plan(), (error) => error instanceof Fault && error.code === 'power')
    assert.equal(readFileSync(process.env.NODIA_ORCA_LOG!, 'utf8'), asked)
    for (const text of texts) assert(!old.test(text), text)
  }

  if (process.env.NODIA_ORCA_CASE) {
    await sentences()
    process.exit(0)
  }
  // Phone access publishes a change by starting this program again. There is none here.
  if (process.argv[2] !== 'access') {
    // A test does not wait as long as a person would for a create that was told to stop.
    if (process.env.NODIA_ORCA_STOP_MS)
      (await import('../../src/policy')).stopping.limitMs = Number(process.env.NODIA_ORCA_STOP_MS)
    const { nodia } = await import('../../src/main')
    await nodia(process.argv.slice(2))
  }
} else {
  type Box = { id: string; sandboxId: string; name: string; projectRoot: string; state: string }
  type Ran = { code: number | null; stdout: string; stderr: string }
  type Recipe = {
    instance?: string
    name?: string
    launch?: object
    payload?: object
    cwd?: string
    env?: NodeJS.ProcessEnv
  }
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  // The machine that Nodia keeps for one instance of Orca's.
  const machineOf = (instance: string) => 'nodia-' + sha('orca-' + sha(instance)).slice(0, 24)

  // A person's computer where Luxor is set up: the local service runs and is Nodia's own, the
  // image is prepared, and the provider behind both is a stand-in.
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
    // Nodia asks the GitHub CLI whether somebody is signed in. This one never is, and asks nobody.
    writeFileSync(join(pc.root, 'bin', 'gh'), '#!/bin/sh\nexit 1\n')
    chmodSync(join(pc.root, 'bin', 'gh'), 0o755)
    const file = join(pc.root, 'cloud.json')
    const log = join(pc.root, 'sdk.log')
    const cloud: Cloud = {
      account: {
        workspace: 'team',
        versions: ['v1'],
        warnings: [],
        usage: [],
        snapshots: [
          {
            id: 'snap-local',
            workspaceId: 'team',
            state: 'READY',
            sessionId: 'builder',
            createdAt: 1
          }
        ]
      },
      sessions: {}
    }
    const boxes: Box[] = []
    const publish = () => {
      for (const box of boxes) cloud.sessions[box.sandboxId] = { state: box.state, name: box.name }
      writeFileSync(file, JSON.stringify(cloud))
    }
    const requests: string[] = []
    const submitted: { name: string; size: string }[] = []
    // Whether the job that makes a VM ever ends, how long a cancel takes to be answered, and what
    // else happens when the service is asked.
    const control = {
      jobs: 'done' as 'done' | 'running',
      cancelMs: 0,
      heard: (_request: string) => {}
    }
    let made = 0
    const hub = createServer(async (request, response) => {
      const [, , , kind, id, action] = new URL(request.url!, 'http://hub').pathname.split('/')
      const asked = request.method + ' ' + request.url
      requests.push(asked)
      control.heard(asked)
      let text = ''
      for await (const chunk of request) text += chunk
      const body = text ? JSON.parse(text) : {}
      const reply = (value: object, status = 200) =>
        response.writeHead(status).end(JSON.stringify(value))
      if (kind === 'providers') return reply({ providers: [{ id: 'tenki', configured: true }] })
      if (kind === 'projects') return reply({ id: 'p0', path: body.path })
      if (kind === 'jobs') {
        if (!id) return reply({ jobs: [] })
        if (action === 'cancel') {
          await new Promise((resolve) => setTimeout(resolve, control.cancelMs))
          // A job that has made its VM is done, and cancelling it says which VM that is.
          const boxId = id.replace('job', 'box')
          return control.jobs === 'done' && boxes.some((b) => b.id === boxId)
            ? reply({ id, status: 'done', boxId })
            : reply({ id, status: 'cancelled' })
        }
        return reply({
          id,
          status: control.jobs,
          provider: 'tenki',
          ...(control.jobs === 'done' ? { boxId: id.replace('job', 'box') } : {})
        })
      }
      if (kind !== 'boxes') return reply({ error: noise }, 404)
      const box = boxes.find((b) => b.id === id)
      if (request.method === 'GET') {
        if (!id) return reply({ boxes: boxes.map((b) => ({ ...b, provider: 'tenki' })) })
        return box ? reply({ ...box, provider: 'tenki' }) : reply({ error: noise }, 404)
      }
      if (!id) {
        const n = ++made
        submitted.push({ name: body.name, size: body.opts.size })
        // The VM is up at once. Its job may go on all the same.
        boxes.push({
          id: 'box' + n,
          sandboxId: 'sb' + n,
          name: body.name,
          projectRoot: body.projectId,
          state: 'RUNNING'
        })
        publish()
        return reply({ jobId: 'job' + n })
      }
      if (!box) return reply({ error: noise }, 404)
      if (action === 'destroy') {
        boxes.splice(boxes.indexOf(box), 1)
        delete cloud.sessions[box.sandboxId]
      } else box.state = action === 'pause' ? 'PAUSED' : 'RUNNING'
      publish()
      return reply({ ok: true })
    })
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      hub.closeAllConnections()
      hub.close()
    })
    const nodiaHome = join(pc.home, '.nodia')
    const service = join(pc.home, '.agentbox')
    mkdirSync(join(service, 'hub'), { recursive: true })
    mkdirSync(nodiaHome, { recursive: true })
    writeFileSync(join(service, 'hub', 'token'), 'local')
    // A process that is alive, as the service would be.
    for (const marker of [join(service, 'hub.pid'), join(nodiaHome, 'hub.pid')])
      writeFileSync(marker, String(process.pid))
    writeFileSync(join(nodiaHome, 'git-relay.pid'), String(process.pid))
    const prepared = join(service, 'tenki-prepared.json')
    writeFileSync(prepared, JSON.stringify({ schema: 2, base: { snapshotId: 'snap-local' } }))
    writeFileSync(log, '')
    publish()
    const env: NodeJS.ProcessEnv = {
      ...pc.env,
      AGENTBOX_RELAY_PORT: String((hub.address() as AddressInfo).port),
      LUXOR_AUTH_TOKEN: 'lx_unused'
    }
    const standIn = { NODIA_ORCA_STANDIN: file, NODIA_ORCA_LOG: log }
    const start = (
      args: string[],
      options: { cwd?: string; input?: string; env?: object; group?: boolean } = {}
    ) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], {
        cwd: options.cwd ?? pc.home,
        env: { ...env, ...standIn, ...options.env },
        // At the head of a group of its own, as a program is that an app starts and stops.
        detached: options.group
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => (stdout += d))
      child.stderr.on('data', (d) => (stderr += d))
      child.stdin.on('error', () => {})
      child.stdin.end(options.input ?? '')
      const done = new Promise<Ran>((resolve) =>
        child.on('close', (code) => resolve({ code, stdout, stderr }))
      )
      return { child, done }
    }
    const context = (mode: string, r: Recipe) => ({
      env: {
        ORCA_VM_MODE: mode,
        ORCA_VM_INSTANCE_ID: r.instance ?? 'one',
        ...(r.name === undefined ? {} : { ORCA_WORKSPACE_NAME: r.name }),
        ...(r.launch ? { ORCA_NODIA_LAUNCH: JSON.stringify(r.launch) } : {}),
        ...r.env
      },
      input: r.payload ? JSON.stringify(r.payload) : '',
      cwd: r.cwd
    })
    return {
      pc,
      env,
      cloud,
      boxes,
      publish,
      requests,
      submitted,
      control,
      prepared,
      start,
      context,
      sdk: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
      // How long the provider was told to let each VM run, in the order it was told.
      bounds: () =>
        readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.startsWith('update '))
          .map((line) => Number(line.split(' ')[2])),
      started: () => requests.filter((r) => r === 'POST /api/v1/boxes').length,
      // Orca runs the recipe of a VM: here from the same sources, with the stand-in provider.
      recipe: (mode: string, r: Recipe = {}) => start([], context(mode, r)).done,
      // The same through the file that is shipped, for everything that needs no provider.
      shipped: (mode: string, r: Recipe = {}) => {
        const { env: more, input, cwd } = context(mode, r)
        return pc.nodia([], { env: { ...env, ...more }, input, cwd })
      },
      async rpc(request: object, more: NodeJS.ProcessEnv = {}) {
        const { stdout } = await start(['rpc'], {
          input: JSON.stringify({ version: 1, ...request }),
          env: more
        }).done
        return JSON.parse(stdout)
      },
      // A VM that an earlier create of this instance left on this computer.
      record(instance: string, state: object) {
        const dir = join(nodiaHome, machineOf(instance))
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'state.json'), JSON.stringify(state))
        writeFileSync(join(dir, 'create-operation'), 'orca-' + sha(instance))
        return dir
      },
      records: () => readdirSync(nodiaHome).filter((name) => /^nodia-[a-f0-9]{24}$/.test(name))
    }
  }

  // Nothing was made, and what is said about it are plain sentences of Nodia's own: no path, no
  // stack, and nothing that the provider said.
  const refused = (ran: Ran) => {
    assert.deepEqual([ran.code, ran.stdout], [1, ''])
    const lines = ran.stderr.split('\n').filter(Boolean)
    assert(lines.length >= 1, ran.stderr)
    for (const line of lines) assert.match(line, /^[A-Za-z0-9 ,.()]+$/)
  }

  test('the recipe makes, pauses, resumes and destroys a VM, and speaks only for itself', async (t) => {
    const w = await setup(t)
    const { result: status } = await w.rpc({ method: 'setup.status' })
    const { launch } = status
    assert.deepEqual(
      [launch.awayMs, launch.consent, launch.blocked],
      [4 * hour, undefined, undefined]
    )
    for (const size of status.capabilities.sizes)
      assert(size.label && size.summary.includes(size.cpu))

    const made = await w.recipe('create', {
      name: ' My\u0007 project\n' + '🙂'.repeat(100),
      launch: { size: 'small', approval: launch.approval, awayMs: launch.awayMs },
      cwd: w.pc.project('demo')
    })
    assert.equal(made.code, 0, made.stderr)
    // One line of JSON, and beside it nothing but progress in plain words.
    assert.match(made.stdout, /^\{.*\}\n$/)
    assert(made.stderr.split('\n').filter(Boolean).length >= 3)
    for (const line of made.stderr.split('\n')) assert.match(line, /^[A-Za-z0-9 ,.()]*$/)
    const created = JSON.parse(made.stdout)
    const { connection, userData } = created
    assert.deepEqual(
      [created.schemaVersion, connection.type, connection.projectRoot, connection.target.label],
      [1, 'ssh', '/workspace', 'orca-' + sha('one')]
    )
    assert.equal(userData.id, 'box1.sb1')
    assert.equal(userData.workspaceId, 'ws-' + machineOf('one').slice(6))
    assert.match(userData.accessScope, /^[a-f0-9]{64}$/)
    assert(existsSync(connection.target.identityFile) && connection.target.identitiesOnly)
    assert(connection.target.proxyCommand.endsWith(' proxy sb1'))
    // The VM has the size that was asked for, the running time that was approved, and the check
    // that a client runs inside it.
    assert.deepEqual(w.submitted, [{ name: machineOf('one'), size: '2-4-20' }])
    assert(Math.abs(w.bounds()[0] - 4 * hour) < minute)
    assert(w.sdk().includes('exec sb1 relay'))

    // Wherever the VM is listed it goes by the name the person gave it, made fit to show.
    const row = async () =>
      (await w.rpc({ method: 'workspace.list', known: true })).result.machines[0]
    const running = await row()
    assert(running.label.startsWith('My project 🙂') && running.label.endsWith('🙂'))
    assert(running.label.length > 70 && running.label.length <= 80 && running.label.isWellFormed())
    assert.equal(running.instanceId, userData.id)
    assert(running.sshCommand.includes(running.name) && running.stateLabel)

    const record = { schemaVersion: 1, instanceId: 'one', recipeResult: created }
    const paused = await w.recipe('suspend', { payload: { ...record, mode: 'suspend' } })
    assert.deepEqual(paused, { code: 0, stdout: '', stderr: '' })
    assert.equal(w.requests.at(-1), 'POST /api/v1/boxes/box1/pause')
    const asleep = await row()
    assert.equal(asleep.sshCommand, undefined)
    assert.notEqual(asleep.stateLabel, running.stateLabel)

    // A record from before workspaces had IDs still names its VM, and a new name is kept.
    const older = { ...record, recipeResult: { userData: { id: userData.id } } }
    const resumed = await w.recipe('resume', {
      name: 'Renamed',
      payload: { ...older, mode: 'resume' }
    })
    assert.equal(resumed.code, 0, resumed.stderr)
    assert.deepEqual(JSON.parse(resumed.stdout).userData, {
      id: userData.id,
      workspaceId: userData.workspaceId
    })
    assert(w.requests.includes('POST /api/v1/boxes/box1/resume'))
    assert.equal((await row()).label, 'Renamed')

    const destroyed = await w.recipe('destroy', { payload: { ...record, mode: 'destroy' } })
    assert.deepEqual(destroyed, { code: 0, stdout: '', stderr: '' })
    assert.equal(w.requests.at(-1), 'POST /api/v1/boxes/box1/destroy')
    assert.deepEqual(w.records(), [])
  })

  test('a create is refused before anything starts unless what was shown still holds', async (t) => {
    const w = await setup(t)
    const cwd = w.pc.project('demo')
    const shown = async () => (await w.rpc({ method: 'setup.status' })).result.launch
    const create = (launch: object) => w.recipe('create', { launch, cwd })

    // An image that was found in the account has to be trusted first. Without the approval of
    // exactly this plan nothing is started.
    rmSync(w.prepared)
    w.cloud.sessions.builder = { state: 'PAUSED', name: 'agentbox-prepare', builder: true }
    w.cloud.account.snapshots = [
      {
        id: 'snap-found',
        workspaceId: 'team',
        state: 'READY',
        sessionId: 'builder',
        createdAt: Date.UTC(2026, 0, 2),
        type: 'USER',
        name: 'agentbox-base-2026-01-02_00-00-00-000',
        baseImageId: 'sandbox'
      }
    ]
    w.publish()
    const found = await shown()
    assert(found.consent)
    refused(await create({ size: 'small' }))
    refused(await create({ size: 'small', approval: '0'.repeat(64) }))
    assert(!existsSync(w.prepared))

    // The image that this computer prepared asks for nothing.
    writeFileSync(w.prepared, JSON.stringify({ schema: 2, base: { snapshotId: 'snap-local' } }))
    w.cloud.account.snapshots[0] = { ...w.cloud.account.snapshots[0], id: 'snap-local' }
    w.publish()
    const first = await shown()
    assert.deepEqual([first.consent, first.awayMs], [undefined, 4 * hour])
    // The provider is down: its words stay with it.
    w.cloud.account.down = true
    w.publish()
    refused(await create({ approval: first.approval }))
    w.cloud.account.down = false
    w.publish()

    // The person changes how long a VM may run unattended. What was approved before said
    // something else, so it starts nothing: with the approval, or with the time alone.
    assert((await w.rpc({ method: 'power.set', awayMs: hour })).ok)
    refused(await create({ approval: first.approval }))
    refused(await create({ awayMs: first.awayMs }))
    const second = await shown()
    assert.equal(second.awayMs, hour)
    refused(await create({ approval: second.approval, awayMs: first.awayMs }))
    assert.deepEqual([w.started(), w.records(), w.bounds()], [0, [], []])

    // The setting changes once more while the approved plan is already being carried out. The
    // VM gets the time that was approved, and not what the setting says by then.
    const power = join(w.pc.home, '.nodia', 'power.json')
    let asked = 0
    w.control.heard = (request) => {
      if (request === 'GET /api/v1/providers' && ++asked === 2)
        writeFileSync(power, JSON.stringify({ version: 1, awayMs: 8 * hour }))
    }
    const made = await create({ approval: second.approval, awayMs: second.awayMs })
    assert.equal(made.code, 0, made.stderr)
    assert.equal((await w.rpc({ method: 'power.get' })).result.awayMs, 8 * hour)
    assert.equal(w.started(), 1)
    assert(Math.abs(w.bounds()[0] - hour) < minute)
  })

  test('a create that is stopped takes back what it began, however often it is told', async (t) => {
    const w = await setup(t)
    const { approval } = (await w.rpc({ method: 'setup.status' })).result.launch
    Object.assign(w.control, { jobs: 'running', cancelMs: 800 })
    const going = w.start([], {
      ...w.context('create', { launch: { approval }, cwd: w.pc.project('demo') }),
      group: true
    })
    await eventually(() => w.requests.includes('GET /api/v1/jobs/job1'))
    assert.equal(w.records().length, 1)
    // The provider already shows the VM. It is neither running for anybody nor left over.
    const [making] = (await w.rpc({ method: 'workspace.list', known: true })).result.machines
    assert(making.stateLabel && !/running|unattached/i.test(making.stateLabel))

    // The app stops the whole group, so the request hears it from the app and again from the
    // recipe, and once more while it is taking back its job. None of that may cut it short.
    const group = -going.child.pid!
    process.kill(group, 'SIGTERM')
    refused(await going.done)
    await eventually(() => w.requests.includes('POST /api/v1/jobs/job1/cancel'))
    process.kill(group, 'SIGTERM')
    await eventually(() => !w.records().length, 5000)
  })

  test('a create that cannot finish stopping ends by itself, and a destroy then finds its VM', async (t) => {
    const w = await setup(t)
    const { approval } = (await w.rpc({ method: 'setup.status' })).result.launch
    // Luxor goes silent as soon as the VM is asked for, and keeps its connections open.
    w.control.heard = (request) => {
      if (request === 'POST /api/v1/boxes') w.cloud.account.silent = true
    }
    const create = {
      version: 1,
      method: 'workspace.create',
      target: { name: 'stuck' },
      operationId: 'stuck-1',
      setup: { approval, acceptPlugin: true, acceptCharges: true }
    }
    const cancel = { method: 'workspace.cancel', target: create.target, operationId: 'stuck-1' }
    const going = w.start(['rpc'], {
      input: JSON.stringify(create),
      cwd: w.pc.project('demo'),
      env: { NODIA_ORCA_STOP_MS: '700' },
      group: true
    })
    // The VM exists, and the create waits for an answer about it that does not come. As long
    // as it does, the machine is its own, and nobody else can remove the VM.
    await eventually(() => w.sdk().includes('get sb1'))
    assert.equal((await w.rpc(cancel)).error.code, 'busy')

    // Told to stop, it cannot: nothing it waits for ends. So it ends itself, says so, and
    // leaves no lock behind.
    process.kill(-going.child.pid!, 'SIGTERM')
    const waited = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('The create is still running')), 10_000).unref()
    )
    const ended = await Promise.race([going.done, waited])
    assert.deepEqual([ended.code, ended.stdout], [1, ''])
    assert.match(ended.stderr.trim().split('\n').at(-1)!, /^Nodia: [A-Za-z ,.]+$/)
    assert(!ended.stderr.includes('PROVIDER'))
    const left = [join(w.pc.home, '.nodia'), join(w.pc.home, '.nodia', 'continuity')]
    assert.deepEqual(
      left.flatMap((dir) => readdirSync(dir)).filter((n) => n.includes('.lock')),
      []
    )
    assert.equal(w.records().length, 1)

    // Luxor answers again. The record that was left names the job, the job names the VM, and
    // destroying the workspace removes both.
    w.control.heard = () => {}
    w.cloud.account.silent = false
    w.publish()
    assert.equal((await w.rpc(cancel)).ok, true)
    assert.equal(w.requests.at(-1), 'POST /api/v1/boxes/box1/destroy')
    assert.deepEqual([w.records(), w.boxes], [[], []])

    // A record that knows only when something was submitted is settled by looking for the VM. One
    // that is there keeps its record, and without one the workspace can be destroyed.
    const lost = w.record('lost', { pendingAt: Date.now() - hour })
    const destroy = {
      instance: 'lost',
      payload: { schemaVersion: 1, mode: 'destroy', instanceId: 'lost' }
    }
    w.boxes.push({
      id: 'box7',
      sandboxId: 'sb7',
      name: machineOf('lost'),
      projectRoot: 'p0',
      state: 'RUNNING'
    })
    w.publish()
    refused(await w.recipe('destroy', destroy))
    assert(existsSync(lost))
    // Gone from the local service alone is not gone.
    w.boxes.pop()
    w.publish()
    refused(await w.recipe('destroy', destroy))
    delete w.cloud.sessions.sb7
    w.publish()
    const done = await w.recipe('destroy', destroy)
    assert.equal(done.code, 0, done.stderr)
    assert(!existsSync(lost))
  })

  test('the shipped file speaks the recipe protocol and refuses what is not its own', async (t) => {
    const w = await setup(t)
    // Without the variable, or with arguments, it is the command line it always was.
    const usage = await w.pc.nodia([])
    assert.equal(usage.code, 0)
    assert.notEqual(usage.stdout, '')
    assert.deepEqual(await w.pc.nodia(['--help'], { env: { ORCA_VM_MODE: 'create' } }), usage)
    assert.deepEqual(await w.pc.nodia([], { env: { ORCA_VM_MODE: '' } }), usage)

    const at = Date.now() + 10 * minute
    w.boxes.push({
      id: 'box9',
      sandboxId: 'sb9',
      name: machineOf('one'),
      projectRoot: 'p0',
      state: 'RUNNING'
    })
    w.publish()
    w.record('one', { boxId: 'box9', sandboxId: 'sb9', limitAt: at, idleAt: at })
    const payload = {
      schemaVersion: 1,
      mode: 'suspend',
      instanceId: 'one',
      recipeResult: { userData: { id: 'box9.sb9' } }
    }
    // Each of these is refused before the local service or the provider hears of it.
    for (const env of [
      { ORCA_VM_MODE: 'explode' },
      { ORCA_VM_INSTANCE_ID: '' },
      { ORCA_VM_MODE: 'create', ORCA_NODIA_LAUNCH: '{"size":' },
      { ORCA_VM_MODE: 'create', ORCA_NODIA_LAUNCH: '{"awayMs":1}' },
      { ORCA_VM_MODE: 'create', ORCA_NODIA_LAUNCH: '{"approval":"yes"}' },
      { ORCA_VM_MODE: 'create', ORCA_NODIA_LAUNCH: '{"anything":true}' }
    ])
      refused(await w.shipped('suspend', { payload, env }))
    for (const wrong of [
      { ...payload, mode: 'resume' },
      { ...payload, instanceId: 'two' },
      { ...payload, schemaVersion: 2 },
      { ...payload, recipeResult: undefined },
      { ...payload, recipeResult: { userData: {} } },
      { ...payload, mode: 'destroy', recipeResult: { userData: { id: '' } } }
    ])
      refused(await w.shipped(wrong.mode === 'destroy' ? 'destroy' : 'suspend', { payload: wrong }))
    refused(await w.shipped('suspend', { env: { ORCA_VM_INSTANCE_ID: 'one' } }))
    assert.equal(w.requests.join(), '')

    assert.deepEqual(await w.shipped('suspend', { payload }), { code: 0, stdout: '', stderr: '' })
    assert.equal(w.requests.at(-1), 'POST /api/v1/boxes/box9/pause')

    // A create that never said what it made may have left a job behind. Destroying that
    // instance cancels the job of this very create, and one that left nothing is done already.
    const left = w.record('two', { jobId: 'job7', pendingAt: Date.now() })
    const cancel = { schemaVersion: 1, mode: 'destroy', instanceId: 'two' }
    assert.equal((await w.shipped('destroy', { instance: 'two', payload: cancel })).code, 0)
    assert.equal(w.requests.at(-1), 'POST /api/v1/jobs/job7/cancel')
    assert(!existsSync(left))
    const nothing = await w.shipped('destroy', { instance: 'two', payload: cancel })
    assert.deepEqual(nothing, { code: 0, stdout: '', stderr: '' })
    assert.equal(w.requests.filter((r) => r.startsWith('POST')).length, 2)

    // Nor may a create whose submission nobody heard back from be stuck for ever. While its VM
    // could still show up, and while nobody can say, the record stays.
    const lost = w.record('two', { pendingAt: Date.now() })
    refused(await w.shipped('destroy', { instance: 'two', payload: cancel }))
    w.record('two', { pendingAt: Date.now() - hour })
    refused(await w.shipped('destroy', { instance: 'two', payload: cancel }))
    assert(existsSync(lost))
    rmSync(lost, { recursive: true })

    // With the way out closed the provider cannot be asked what a VM would need. The shipped
    // file then starts nothing, and what went wrong inside it stays inside.
    refused(await w.shipped('create', { instance: 'three', cwd: w.pc.project('demo') }))
    assert.equal(w.started(), 0)
  })

  test('every state a person can be left in has its own words, without the old names', async (t) => {
    const w = await setup(t)
    // Through the door that clients use, a plan that could not be made says why: here a running
    // time that cannot be read, and then an image that belongs to somebody else.
    const power = join(w.pc.home, '.nodia', 'power.json')
    writeFileSync(power, 'damaged')
    const unbounded = (await w.rpc({ method: 'setup.status' })).result
    assert.deepEqual([unbounded.nextAction, unbounded.launch], ['retry', undefined])
    rmSync(power)
    w.cloud.account.snapshots[0].workspaceId = 'somebody else'
    w.publish()
    const unsure = (await w.rpc({ method: 'setup.status' })).result
    assert.deepEqual([unsure.nextAction, unsure.launch], ['retry', undefined])
    assert(unbounded.remediation && unsure.remediation)
    assert.notEqual(unbounded.remediation, unsure.remediation)
    w.cloud.account.snapshots[0].workspaceId = 'team'
    w.publish()

    const options = { env: { NODIA_ORCA_CASE: 'sentences', NODIA_ORCA_RELEASE: '1' } }
    const ran = await w.start([], options).done
    assert.equal(ran.code, 0, ran.stderr)
  })

  type Setting = { id: string; value: string; revision: string; choices: { value: string }[] }
  type Listed = { settings: Setting[]; problem?: string }
  // Somebody at a settings screen, and how often Luxor was asked whose key this is.
  function person(w: Awaited<ReturnType<typeof setup>>) {
    const list = async (env?: NodeJS.ProcessEnv): Promise<Listed> =>
      (await w.rpc({ method: 'settings.list' }, env)).result
    const set = (id: string, value: string, revision: string) =>
      w.rpc({ method: 'settings.set', id, value, revision, accept: true })
    const pick = (answer: Listed, id: string) => answer.settings.find((s) => s.id === id)!
    const ids = (answer: Listed) => answer.settings.map((s) => s.id)
    const asked = () => w.sdk().filter((line) => line === 'defaults').length
    return { list, set, pick, ids, asked }
  }

  test('settings can be shown and saved by a client that does not know what they are', async (t) => {
    const w = await setup(t)
    const { list, set, pick, ids, asked } = person(w)

    // Signed out there is one thing to choose, and nobody is asked about it.
    const out = await list({ LUXOR_AUTH_TOKEN: '' })
    assert.deepEqual(
      out.settings.map((s) => [s.id, s.value]),
      [['away', '4h']]
    )
    assert.equal(out.problem, undefined)
    assert.equal(w.sdk().length + w.requests.length, 0)

    const first = await list()
    assert.deepEqual(ids(first), ['acceleration', 'away'])
    assert.deepEqual(
      pick(first, 'acceleration').choices.map((c) => c.value),
      ['on', 'off']
    )
    const away = pick(first, 'away')
    assert(away.choices.some((c) => c.value === '1h'))
    const saved = (await set('away', '1h', away.revision)).result
    assert.deepEqual(ids(saved), ['acceleration', 'away'])
    assert.equal(pick(saved, 'away').value, '1h')
    assert.equal((await w.rpc({ method: 'power.get' })).result.awayMs, hour)
    // Whoever still looks at the old value is told so, and changes nothing.
    assert.equal((await set('away', '8h', away.revision)).error.code, 'plan_changed')
    assert.equal(pick(await list(), 'away').value, '1h')
    for (const [id, value] of [
      ['away', '3h'],
      ['away', 'on'],
      ['acceleration', '1h'],
      ['other', 'on']
    ])
      assert.equal(
        (await set(id, value, pick(saved, 'away').revision)).error.code,
        'invalid_request'
      )
    // Luxor said once whose key this is. Neither a list nor a change of the running time asks
    // it again.
    assert.equal(asked(), 1)

    const faster = pick(saved, 'acceleration')
    assert.equal(faster.value, 'off')
    const on = (await set('acceleration', 'on', faster.revision)).result
    assert.deepEqual(ids(on), ['acceleration', 'away'])
    assert.equal(pick(on, 'acceleration').value, 'on')
    // Saving that choice does ask, once, and what it answers with needs no second question.
    assert.equal(asked(), 2)
    assert.equal((await set('acceleration', 'off', faster.revision)).error.code, 'plan_changed')
    assert.equal(pick(await list(), 'acceleration').value, 'on')

    // What is remembered can turn out wrong: Luxor now names another workspace for this key.
    // A look does not ask and so does not know. Saving does, is refused, and puts it right, so
    // that the next look shows the choice of that workspace, which is none, and can save one.
    w.cloud.account.workspace = 'moved'
    w.publish()
    const stale = pick(await list(), 'acceleration')
    assert.deepEqual([stale.value, asked()], ['on', 3])
    assert.equal((await set('acceleration', 'off', stale.revision)).error.code, 'plan_changed')
    const right = pick(await list(), 'acceleration')
    assert.deepEqual([right.value, asked()], ['off', 4])
    assert.equal(
      pick((await set('acceleration', 'on', right.revision)).result, 'acceleration').value,
      'on'
    )

    // It was remembered for that key. Somebody who signs in with another one is somebody else,
    // whose workspace Luxor has to name.
    w.cloud.account.workspace = 'elsewhere'
    w.publish()
    const other = await list({ LUXOR_AUTH_TOKEN: 'lx_another' })
    assert.deepEqual([pick(other, 'acceleration').value, asked()], ['off', 6])
  })

  test('settings stay usable while Luxor is silent or a saved file is damaged', async (t) => {
    const w = await setup(t)
    const { list, set, pick, ids, asked } = person(w)
    const quiet = (silent: boolean) => {
      w.cloud.account.silent = silent
      w.publish()
    }
    const timed = async () => {
      const started = performance.now()
      const answer = await list()
      return { answer, ms: performance.now() - started }
    }

    // Luxor does not answer, and nothing is known here about the account yet. The running time
    // is, and it is not kept waiting for long.
    quiet(true)
    const unknown = await timed()
    assert(unknown.ms < 6000, `${unknown.ms} ms`)
    assert.deepEqual(ids(unknown.answer), ['away'])
    assert(unknown.answer.problem)
    // Saving it answers with what is known here. Luxor is not asked about the rest again.
    const before = asked()
    const saved = (await set('away', '1h', pick(unknown.answer, 'away').revision)).result
    assert.deepEqual([ids(saved), pick(saved, 'away').value], [['away'], '1h'])
    assert.equal(saved.problem, unknown.answer.problem)
    assert.equal(asked(), before)

    // Once Luxor has said whose key this is, its silence costs nothing.
    quiet(false)
    assert.deepEqual(ids(await list()), ['acceleration', 'away'])
    quiet(true)
    const known = asked()
    const remembered = await timed()
    assert.deepEqual(
      [ids(remembered.answer), remembered.answer.problem],
      [['acceleration', 'away'], undefined]
    )
    assert.equal(asked(), known)
    quiet(false)

    // A damaged running time is offered with nothing chosen, and choosing repairs it.
    const power = join(w.pc.home, '.nodia', 'power.json')
    writeFileSync(power, '{"version":1,"awayMs":')
    const damaged = await list()
    assert.deepEqual(ids(damaged), ['acceleration', 'away'])
    assert.equal(pick(damaged, 'away').value, '')
    assert(damaged.problem && damaged.problem !== unknown.answer.problem)
    const repaired = (await set('away', '2h', pick(damaged, 'away').revision)).result
    assert.deepEqual([pick(repaired, 'away').value, repaired.problem], ['2h', undefined])
    assert.equal((await w.rpc({ method: 'power.get' })).result.awayMs, 2 * hour)
    // What a newer version saved is not offered, because it is not this version's to replace.
    const newer = JSON.stringify({ version: 2, awayMs: 99 * hour })
    writeFileSync(power, newer)
    const ahead = await list()
    assert.deepEqual(ids(ahead), ['acceleration'])
    assert(ahead.problem && ahead.problem !== damaged.problem)
    assert.equal((await set('away', '2h', pick(repaired, 'away').revision)).error.code, 'power')
    assert.equal(readFileSync(power, 'utf8'), newer)
    rmSync(power)

    // A damaged choice for faster starts counts as off and is said to be damaged, which is
    // neither the internet's fault nor a reason not to plan a VM. Choosing again repairs it.
    const choice = join(w.pc.home, '.nodia', 'seeds', 'acceleration.json')
    const on = await set('acceleration', 'on', pick(repaired, 'acceleration').revision)
    assert.equal(pick(on.result, 'acceleration').value, 'on')
    writeFileSync(choice, '{"workspace":')
    const broken = await list()
    assert.deepEqual(ids(broken), ['acceleration', 'away'])
    assert.equal(pick(broken, 'acceleration').value, 'off')
    assert(broken.problem)
    for (const other of [unknown.answer, damaged, ahead])
      assert.notEqual(broken.problem, other.problem)
    assert((await w.rpc({ method: 'setup.status' })).result.launch)
    const mended = (await set('acceleration', 'on', pick(broken, 'acceleration').revision)).result
    assert.deepEqual([pick(mended, 'acceleration').value, mended.problem], ['on', undefined])
  })

  test('a client that only shows the pairing code is not handed the link as text', async (t) => {
    const relay = await startRelay({ origins: ['https://app.example'] })
    t.after(() => relay.close())
    const pc = computer(`http://127.0.0.1:${relay.port}/`)
    t.after(() => pc.close())
    const start = async (more: object) => {
      const invited = await pc.rpc({
        ...more,
        method: 'access.pair.start' as const,
        include: 'all'
      })
      await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
      return invited
    }
    const whole = await start({})
    const shown = await start({ link: false })
    assert(whole.link.startsWith('https://') && whole.qr.path)
    // The code is still there to be shown. The secret is nowhere in the answer as text.
    assert.equal(Object.hasOwn(shown, 'link'), false)
    assert(shown.qr.path && !JSON.stringify(shown).includes('https://'))
  })

  test('the check inside a VM answers in finished sentences and repeats nothing it was told', async (t) => {
    const dir = scratch()
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const { guestDoctor } = await import('../../src/git-relay')
    const repo = join(dir, 'repo')
    const elsewhere = join(dir, 'elsewhere')
    for (const path of [repo, elsewhere]) execFileSync('git', ['init', '-q', path])
    const check = join(dir, 'check')
    const doctor = join(dir, 'doctor')
    // The same program as in a VM, pointed at a repository and a relay check of this test.
    writeFileSync(doctor, guestDoctor(check, realpathSync(join(repo, '.git'))), { mode: 0o755 })
    const answer = z.strictObject({
      version: z.literal(1),
      checks: z.array(
        z.strictObject({
          id: z.enum(['git.fetch', 'git.push']),
          status: z.enum(['pass', 'warn', 'fail']),
          message: z.string().min(1),
          remediation: z.string().min(1).optional()
        })
      )
    })
    const said = (script: string, cwd = repo) => {
      writeFileSync(check, '#!/bin/sh\n' + script + '\n', { mode: 0o755 })
      const out = execFileSync(doctor, { cwd }).toString()
      assert.match(out, /^[^\n]+\n$/)
      assert(!out.includes('SECRET'))
      const { checks } = answer.parse(JSON.parse(out))
      // Whoever is told that something failed is told what to do about it.
      for (const c of checks) assert.equal(c.status === 'fail', c.remediation !== undefined)
      return checks.map((c) => [c.id, c.status])
    }
    const found = (fetch: string, push: string) =>
      said(`echo '{"version":1,"fetch":"${fetch}","push":"${push}"}'`)
    const fetchFailed = [['git.fetch', 'fail']]
    assert.deepEqual(found('ok', 'allowed'), [
      ['git.fetch', 'pass'],
      ['git.push', 'pass']
    ])
    assert.deepEqual(found('ok', 'denied'), [
      ['git.fetch', 'pass'],
      ['git.push', 'fail']
    ])
    assert.deepEqual(found('ok', 'unknown'), [
      ['git.fetch', 'pass'],
      ['git.push', 'warn']
    ])
    assert.deepEqual(found('changed', 'unknown'), fetchFailed)
    assert.deepEqual(found('failed', 'unknown'), fetchFailed)
    // A check that fails, or says anything else, is not passed on. It is a relay nobody verified.
    assert.deepEqual(said('echo "token=SECRET in /home/somebody"'), fetchFailed)
    assert.deepEqual(said('echo SECRET >&2; exit 3'), fetchFailed)
    assert.deepEqual(found('ok', 'SECRET'), fetchFailed)
    // Origin may well be writable. A plain push of this branch goes elsewhere all the same.
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args])
    git('symbolic-ref', 'HEAD', 'refs/heads/topic')
    git('config', 'branch.topic.remote', 'origin')
    git('config', 'branch.topic.pushRemote', 'fork')
    assert.deepEqual(found('ok', 'allowed'), [
      ['git.fetch', 'pass'],
      ['git.push', 'fail']
    ])
    assert.deepEqual(found('failed', 'unknown'), fetchFailed)
    git('config', 'branch.topic.pushRemote', 'origin')
    assert.deepEqual(found('ok', 'allowed'), [
      ['git.fetch', 'pass'],
      ['git.push', 'pass']
    ])
    // Another checkout than the workspace's own has nothing to report, and is not even checked.
    assert.deepEqual(said('touch "$0.ran"', elsewhere), [])
    assert.deepEqual(said('touch "$0.ran"', dir), [])
    assert(!existsSync(check + '.ran'))
  })
}
