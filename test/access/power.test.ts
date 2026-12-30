import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import http2 from 'node:http2'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mock, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LuxorSandbox } from '@tenkicloud/sandbox'
import { accept } from '../../src/access/protocol/channel'
import { identity, importKeys, routeId } from '../../src/access/protocol/keys'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { sign } from '../../src/access/protocol/signed'
import { startRelay } from '../../src/access/relay/server'
import { actor, targetOf } from './network'
import { computer } from './owner-computer'

const minute = 60_000
const hour = 60 * minute
const idle = 15 * minute
const beat = 30_000
const t0 = Date.UTC(2026, 0, 1)

type Answer = { exitCode: number; status: string; stdout?: string }
// One VM as the provider knows it. The provider stops it at its own deadline, whoever is watching.
type Machine = {
  key: string
  box: string
  sandbox: string
  name: string
  state: 'RUNNING' | 'PAUSED'
  stoppedBy?: 'computer' | 'provider'
  deadline: number
  sticky: boolean
  updates: number
  extended: number
  // How often the provider was asked for it.
  looks: number
  // What was run inside it, in order.
  asked: string[]
  // What its workspace runtime prints, given the guest's own time. Without one, the command does
  // not exist there.
  runtime?: (guestNow: number) => Answer
  // How far the guest's clock is from this computer's. It stops whenever the VM is paused.
  guestAhead: number
  // The workspace that a restore made this machine for, when it is not its own.
  logical?: string
  building: boolean
  loseReply: boolean
  // What can go wrong: no time with the answer, no answer at all, a build probe that fails, an
  // update that is accepted and changes nothing, a hub that does not know the machine.
  clockless?: boolean
  hung?: boolean
  brokenBuild?: boolean
  deaf?: boolean
  // The provider never answers when it is asked for this machine.
  mute?: boolean
  unlisted?: boolean
}
type Row = { id: string; state: string; deadline?: number; limitAt?: number; warning?: string }
type Tick = { machines: Row[]; failures: { id: string; code: string }[]; pending: string[] }

async function world(clock = true) {
  // Nothing may leave this process. The SDK below is a stand-in, and this catches a call past it.
  Object.assign(http2, {
    connect() {
      throw new Error('A test tried to reach the provider')
    }
  })
  syncBuiltinESMExports()
  Object.assign(globalThis, { NODIA_GIT_SHIM: '' })
  if (clock) mock.timers.enable({ apis: ['Date'], now: t0 })
  const machines: Machine[] = []
  const changes: string[] = []
  // A hub can be gone, refuse a pause, or accept a request and never answer it: every request,
  // or the ones whose address ends like this.
  const hubState = { refusesPause: false, down: false, hangs: '', jobsFail: false }
  // The provider can fail to list its machines, and can take its time over each request.
  const cloud = { listFails: false, latencyMs: 0 }
  const slowly = () => new Promise((resolve) => setTimeout(resolve, cloud.latencyMs))
  // Clients that were closed, and what was still asked through one of them afterwards.
  const closed = new WeakSet<object>()
  const late: string[] = []
  const through = (client: object, request: string) => {
    if (closed.has(client)) late.push(request)
  }

  const session = (m: Machine, client: object) => {
    const view = {
      id: m.sandbox,
      state: m.state,
      sticky: m.sticky,
      timeoutAt: new Date(m.deadline),
      metadata: { agentbox: 'true', 'agentbox.name': m.name },
      cpuCores: 4,
      memoryMb: 8192,
      diskSizeGb: 20,
      release() {},
      async refresh() {
        through(client, 'refresh')
        Object.assign(view, { state: m.state, sticky: m.sticky, timeoutAt: new Date(m.deadline) })
      },
      async update(options: { sticky?: boolean; maxDurationMs?: number }) {
        if (options.maxDurationMs === undefined || options.sticky === undefined)
          throw new TypeError('sticky must be set when maxDurationMs is provided')
        through(client, 'update')
        await slowly()
        m.updates++
        if (m.deaf) return
        m.sticky = options.sticky
        m.deadline = Date.now() + Math.min(options.maxDurationMs, 24 * hour)
        if (m.loseReply) {
          m.loseReply = false
          throw new Error('The reply was lost')
        }
        await view.refresh()
      },
      async extend(ms: number) {
        m.extended++
        m.deadline += ms
        await view.refresh()
      },
      async exec(command: string[], options?: { signal?: AbortSignal }) {
        through(client, 'exec')
        const script = command.join(' ')
        const done = (answer: Answer) => ({ ...answer, stdout: Buffer.from(answer.stdout ?? '') })
        if (script.includes('agentbox-git')) return done({ exitCode: 0, status: 'SUCCEEDED' })
        // A guest that never answers is only ever left by the caller giving up.
        if (m.hung) {
          m.asked.push('nothing')
          return new Promise<never>((_, reject) =>
            options?.signal?.addEventListener('abort', () => reject(options.signal!.reason))
          )
        }
        if (script.includes('ps -eo')) {
          m.asked.push('build')
          if (m.brokenBuild) throw new Error('The VM did not answer')
          return done({ exitCode: m.building ? 0 : 1, status: m.building ? 'SUCCEEDED' : 'FAILED' })
        }
        if (!script.includes('runtime.cjs" activity "$1"')) throw new Error('Unexpected command')
        m.asked.push('activity')
        // The runtime lives under the ID of the workspace, which a restored machine does not share.
        const known = script.endsWith(' nodia ws-' + (m.logical ?? m.name).slice(6))
        const guestNow = Date.now() + m.guestAhead
        const answer = (known && m.runtime?.(guestNow)) || { exitCode: 1, status: 'FAILED' }
        // The shell prints the guest's time after the answer, if it was asked to and got that far.
        const time = script.includes('&& node -p "Date.now()"') && !answer.exitCode && !m.clockless
        return done({ ...answer, stdout: (answer.stdout ?? '') + (time ? '\n' + guestNow : '') })
      }
    }
    return view
  }
  Object.assign(LuxorSandbox.prototype as object, {
    async get(this: object, id: string) {
      through(this, 'get')
      const m = machines.find((m) => m.sandbox === id)!
      m.looks++
      if (m.mute) return new Promise(() => {})
      await slowly()
      return session(m, this)
    },
    async list(this: object) {
      if (cloud.listFails) throw new Error('The provider did not answer')
      return machines.map((m) => session(m, this))
    },
    close(this: object) {
      closed.add(this)
    }
  })

  // The local AgentBox hub: the only thing here that pauses a VM on this computer's behalf.
  const hub = createServer((request, response) => {
    if (hubState.down) return void request.socket.destroy()
    if (hubState.hangs && (hubState.hangs === 'all' || request.url!.endsWith(hubState.hangs)))
      return
    const [, box, action] = /^\/api\/v1\/boxes\/(\w+)(?:\/(\w+))?$/.exec(request.url!) ?? []
    const m = machines.find((m) => m.box === box && !m.unlisted)
    const row = (m: Machine) => ({
      id: m.box,
      provider: 'tenki',
      sandboxId: m.sandbox,
      name: m.name
    })
    if (request.method !== 'GET') changes.push(request.url!)
    if (action === 'pause' && hubState.refusesPause) return response.writeHead(500).end('{}')
    if (request.method === 'POST' && m && action === 'pause') {
      m.state = 'PAUSED'
      m.stoppedBy = 'computer'
      return response.end('{"ok":true}')
    }
    if (request.url === '/api/v1/boxes')
      return response.end(JSON.stringify({ boxes: machines.filter((m) => !m.unlisted).map(row) }))
    if (request.url === '/api/v1/jobs')
      return hubState.jobsFail ? response.writeHead(500).end('{}') : response.end('{"jobs":[]}')
    if (m && !action) return response.end(JSON.stringify(row(m)))
    response.writeHead(404).end('{}')
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  process.env.AGENTBOX_RELAY_PORT = String((hub.address() as AddressInfo).port)
  mkdirSync(join(homedir(), '.agentbox', 'hub'), { recursive: true })
  writeFileSync(join(homedir(), '.agentbox', 'hub', 'token'), 'local')

  const fleet = await import('../../src/fleet')
  const { power } = await import('../../src/power')
  const ask = async (request: Parameters<typeof fleet.monitor>[0]) =>
    (await fleet.monitor(request)) as unknown as Tick
  return {
    changes,
    late,
    power,
    hub: hubState,
    cloud,
    // How long a tick waits. A case may shorten it so that it need not wait as long as Orca would.
    patience: fleet.patience,
    // What a person does to one machine from Orca.
    act: (action: 'extend' | 'reconnect', m: Machine, limitAt?: number) =>
      ask({ action, id: m.key, limitAt }),
    // A VM that this computer made and has not given a deadline yet.
    machine(n: number): Machine {
      const name = 'nodia-' + n.toString(16).repeat(24)
      const m: Machine = {
        key: `box${n}.sb${n}`,
        box: 'box' + n,
        sandbox: 'sb' + n,
        name,
        state: 'RUNNING',
        deadline: Date.now() + 10 * minute,
        sticky: false,
        updates: 0,
        extended: 0,
        looks: 0,
        asked: [],
        guestAhead: 0,
        building: false,
        loseReply: false
      }
      mkdirSync(join(homedir(), '.nodia', name), { recursive: true })
      writeFileSync(
        join(homedir(), '.nodia', name, 'state.json'),
        JSON.stringify({ boxId: m.box, sandboxId: m.sandbox })
      )
      machines.push(m)
      return m
    },
    // Somebody else keeps this machine's lease from now on.
    async delegate(m: Machine) {
      this.authority = (await actor()).me.key
      this.delegateNow(m)
    },
    authority: '',
    delegateNow(m: Machine) {
      const { authority } = this
      mkdirSync(join(homedir(), '.nodia', 'access'), { recursive: true })
      writeFileSync(
        join(homedir(), '.nodia', 'access', 'delegations.json'),
        JSON.stringify({
          version: 1,
          delegations: [{ ...targetOf(1), instance: m.key, authority, epoch: 1 }]
        })
      )
    },
    phoneAccess() {
      mkdirSync(join(homedir(), '.nodia', 'access'), { recursive: true })
      writeFileSync(join(homedir(), '.nodia', 'access', 'state.json'), '{}')
    },
    // Time passes for everybody. Whether this computer notices is up to the caller.
    pass(ms: number) {
      mock.timers.tick(ms)
      for (const m of machines)
        if (m.state === 'RUNNING' && !m.sticky && m.deadline <= Date.now()) {
          m.state = 'PAUSED'
          m.stoppedBy = 'provider'
        }
    },
    tick: (...working: Machine[]) =>
      ask({ action: 'tick', active: working.map((m) => m.key), known: true }),
    pauseAll: () => ask({ action: 'pauseAll' }),
    close: () => hub.closeAllConnections()
  }
}
type World = Awaited<ReturnType<typeof world>>
const row = (result: Tick, m: Machine) => result.machines.find((r) => r.id === m.key)!
const near = (actual: number, expected: number) =>
  assert(Math.abs(actual - expected) <= 10_000, `${actual - expected} ms from what was expected`)

const cases: Record<string, (w: World) => Promise<void>> = {
  async on(w) {
    const [quiet, chat, build, held, kept] = [1, 2, 3, 4, 5].map(w.machine)
    build.building = kept.building = true
    held.deadline = t0 + 8 * hour
    await w.delegate(held)
    let last = await w.tick(chat)
    for (let at = beat; at < idle; at += beat) {
      w.pass(beat)
      last = await w.tick(chat)
    }
    // One beat before the deadline nothing has happened yet, and Orca was shown the local deadline.
    assert.deepEqual(w.changes, [])
    assert.equal(row(last, quiet).state, 'RUNNING')
    assert.equal(row(last, quiet).deadline, t0 + idle)
    assert.equal(row(last, quiet).warning, 'idle')
    w.pass(beat)
    last = await w.tick(chat)
    assert.deepEqual(w.changes, ['/api/v1/boxes/box1/pause'])
    assert.equal(quiet.stoppedBy, 'computer')
    assert.equal(row(last, quiet).state, 'PAUSED')
    assert.equal(row(last, chat).state, 'RUNNING')
    assert.equal(row(last, chat).warning, undefined)
    assert.equal(row(last, build).state, 'RUNNING')
    // Without phone access nothing new runs inside a VM.
    assert(!quiet.asked.includes('activity') && quiet.asked.includes('build'))
    assert.deepEqual(chat.asked, [])
    // A person gives one of the builds another four hours.
    last = await w.act('extend', kept, row(last, kept).limitAt)
    assert.equal(row(last, kept).limitAt, t0 + 8 * hour)
    while (Date.now() < t0 + 4 * hour - beat) {
      w.pass(beat)
      last = await w.tick(chat)
    }
    assert.equal(row(last, build).state, 'RUNNING')
    assert.equal(row(last, build).warning, 'limit')
    assert.equal(w.changes.length, 1)
    // A build defers the idle deadline and not the four hour limit. A chat carries both.
    w.pass(beat)
    last = await w.tick(chat)
    assert.deepEqual(w.changes.slice(1), ['/api/v1/boxes/box3/pause'])
    for (let at = 0; at < idle; at += beat) {
      w.pass(beat)
      last = await w.tick(chat)
    }
    assert.equal(row(last, chat).state, 'RUNNING')
    assert.equal(row(last, kept).state, 'RUNNING')
    assert.equal(w.changes.length, 2)
    assert.deepEqual([last.pending, last.failures], [[], []])
    // A machine whose lease an authority holds was neither asked nor given a deadline.
    assert.deepEqual([held.state, held.updates, held.asked], ['RUNNING', 0, []])
  },

  async stuck(w) {
    // A server that never ends, an agent that was interrupted and says no more, and one at work.
    const [server, interrupted, agent] = [1, 2, 3].map(w.machine)
    w.phoneAccess()
    const says = (answer: object) => ({
      exitCode: 0,
      status: 'SUCCEEDED',
      stdout: JSON.stringify(answer)
    })
    server.runtime = () => says({ active: true })
    interrupted.runtime = () => says({ active: true, workedAt: t0 + hour, inputAt: t0 + hour })
    agent.runtime = (now) => says({ active: true, workedAt: now - minute })
    let last = await w.tick()
    while (Date.now() < t0 + 4 * hour - beat) {
      w.pass(beat)
      last = await w.tick()
    }
    // Inside the window all three count as work.
    for (const m of [server, interrupted, agent]) assert.equal(row(last, m).state, 'RUNNING')
    assert.equal(row(last, server).limitAt, t0 + 4 * hour)
    w.pass(beat)
    last = await w.tick()
    assert.deepEqual(w.changes, ['/api/v1/boxes/box1/pause', '/api/v1/boxes/box2/pause'])
    for (let at = 0; at < 2 * idle; at += beat) {
      w.pass(beat)
      last = await w.tick()
    }
    assert.equal(row(last, agent).state, 'RUNNING')
    assert.equal(w.changes.length, 2)
  },

  async unread(w) {
    const [idler, chat] = [w.machine(1), w.machine(2)]
    await w.tick(chat)
    const record = join(homedir(), '.nodia', 'access', 'delegations.json')
    mkdirSync(join(homedir(), '.nodia', 'access'), { recursive: true })
    writeFileSync(record, '{"version":2}')
    // Whose lease it is cannot be known, so nothing is changed. The list still comes, and says so.
    for (const last of [await w.tick(chat), await w.pauseAll()]) {
      assert.deepEqual(
        last.machines.map((m) => m.state),
        ['RUNNING', 'RUNNING']
      )
      assert(last.failures.some((f) => f.id === idler.key && f.code === 'delegations'))
    }
    assert.deepEqual((await w.tick(chat)).pending, [chat.key])
    assert.deepEqual(w.changes, [])
    rmSync(record)
    w.pass(idle)
    assert.equal(row(await w.tick(chat), idler).state, 'PAUSED')
  },

  async handed(w) {
    const m = w.machine(1)
    await w.tick()
    w.pass(idle)
    // An authority is given the machine while the VM is being asked whether anybody is at work.
    w.phoneAccess()
    m.runtime = () => {
      w.delegateNow(m)
      return { exitCode: 1, status: 'FAILED' }
    }
    const updates = m.updates
    await w.delegate(w.machine(2))
    const last = await w.tick()
    assert.equal(row(last, m).state, 'RUNNING')
    assert.deepEqual([w.changes, m.updates, last.failures], [[], updates, []])
  },

  async gone(w) {
    const [chat, quiet] = [w.machine(1), w.machine(2)]
    await w.tick(chat)
    for (const m of [chat, quiet]) {
      near(m.deadline, t0 + 4 * hour)
      assert.equal(m.sticky, false)
    }
    // Something else made one of them run without a deadline. The next look puts it back.
    quiet.sticky = true
    for (let at = 0; at < 12 * minute; at += beat) {
      w.pass(beat)
      await w.tick(chat)
      assert.equal(quiet.sticky, false)
    }
    // The computer is gone from here on. Its last word still gives almost the whole chosen time.
    const left = chat.deadline - Date.now()
    assert(left > 4 * hour - 6 * minute && left <= 4 * hour + 10_000, `${left} ms were left`)
    w.pass(left - minute)
    assert.equal(chat.state, 'RUNNING')
    assert.equal(quiet.state, 'RUNNING')
    w.pass(2 * minute)
    assert.equal(chat.stoppedBy, 'provider')
    assert.equal(quiet.stoppedBy, 'provider')
    assert.deepEqual(w.changes, [])
  },

  async back(w) {
    w.phoneAccess()
    const names = 'agent typed quiet silent bare lost fast build failed odd future clockless'
    const all = names.split(' ').map((_, n) => w.machine(n))
    const [agent, typed, quiet, silent, bare, lost, fast, build, failed, odd, future, clockless] =
      all
    const [hung, broken] = [w.machine(12), w.machine(13)]
    // A restore made this machine for another workspace, and that is where its runtime lives.
    agent.logical = 'nodia-' + 'e'.repeat(24)
    writeFileSync(join(homedir(), '.nodia', agent.name, 'logical'), agent.logical)
    await w.tick()
    w.pass(2 * hour)
    const says = (answer: object) => () => ({
      exitCode: 0,
      status: 'SUCCEEDED',
      stdout: JSON.stringify(answer)
    })
    // What a guest that last saw typing so long ago says from now on, by its own clock.
    const typedAgo = (m: Machine, ms: number) =>
      (m.runtime = says({ active: false, inputAt: Date.now() + m.guestAhead - ms }))
    const works = (now: number) => says({ active: true, workedAt: now })()
    agent.runtime = works
    // A guest's clock stops while it is paused and may run ahead. Only its own "ago" counts.
    typed.guestAhead = -8 * hour
    fast.guestAhead = hour
    typedAgo(typed, 5 * minute)
    typedAgo(fast, 5 * minute)
    typedAgo(quiet, 2 * hour)
    // Each of these says "active" somewhere, and none of them is an answer.
    silent.runtime = () => ({ exitCode: 0, status: 'TIMED_OUT', stdout: '{"active":true}' })
    failed.runtime = () => ({ exitCode: 1, status: 'FAILED', stdout: '{"active":true}' })
    odd.runtime = says({ active: 'true' })
    lost.runtime = () => {
      throw new Error('The VM did not answer')
    }
    typedAgo(future, -minute)
    // Even "active" is no answer from a guest that does not say what time it is.
    clockless.runtime = works
    clockless.clockless = true
    hung.hung = true
    w.patience.probeMs = 1000
    // Typing that is too old to count takes nothing away from what a running build earns.
    build.building = true
    build.runtime = quiet.runtime
    broken.brokenBuild = true
    const stopped = [quiet, silent, bare, lost, failed, odd, future, clockless, hung, broken]
    for (const m of [agent, typed, fast, build, ...stopped]) assert.equal(m.state, 'RUNNING')

    let last = await w.tick()
    assert.equal(row(last, agent).state, 'RUNNING')
    assert.equal(row(last, agent).deadline, Date.now() + idle)
    for (const m of [typed, fast]) {
      assert.equal(row(last, m).state, 'RUNNING')
      assert.equal(row(last, m).deadline, Date.now() - 5 * minute + idle)
    }
    // A build is protected inside the four hour window, as it is while the computer stays on.
    assert.equal(row(last, build).state, 'RUNNING')
    assert.equal(row(last, build).deadline, Date.now() + idle)
    // The others get two minutes, in which their chats can reconnect and say that they work.
    for (const m of stopped) {
      assert.equal(row(last, m).state, 'RUNNING')
      assert.equal(row(last, m).deadline, Date.now() + 2 * minute)
      assert.equal(m.asked[0], m.hung ? 'nothing' : 'activity')
    }
    assert.equal(w.changes.length, 0)
    assert.deepEqual(last.failures, [])
    w.pass(minute)
    typedAgo(future, -minute)
    last = await w.tick(quiet)
    assert.equal(row(last, quiet).deadline, Date.now() + idle)
    // It is given once. Whoever says nothing by then is paused, asked again first.
    w.pass(minute + 1000)
    typedAgo(future, -minute)
    last = await w.tick()
    const silentOnes = stopped.filter((m) => m !== quiet)
    for (const m of silentOnes) {
      assert.equal(row(last, m).state, 'PAUSED')
      assert.equal(m.stoppedBy, 'computer')
    }
    assert.equal(row(last, quiet).state, 'RUNNING')
    assert.equal(w.changes.length, silentOnes.length)
    assert.deepEqual(last.failures, [])

    // Having typed is worth one idle interval from then, not a machine that never stops.
    w.pass(8 * minute)
    last = await w.tick()
    assert.equal(row(last, typed).state, 'PAUSED')
    assert.equal(row(last, agent).state, 'RUNNING')
  },

  async hubless(w) {
    const [quiet, chat, build, orphan, held] = [1, 2, 3, 4, 5].map(w.machine)
    build.building = true
    // The hub has lost this one. The provider still runs it, and the local record says whose it is.
    orphan.unlisted = true
    held.deadline = t0 + 8 * hour
    await w.delegate(held)
    const first = await w.tick(chat)
    assert.deepEqual(first.failures, [])
    near(quiet.deadline, t0 + 4 * hour)
    near(orphan.deadline, t0 + idle)

    // The provider cannot list its machines, and the hub is fine. That is no reason to cut any
    // deadline short: each one is bounded as it is.
    w.cloud.listFails = true
    await assert.rejects(w.tick(chat))
    near(quiet.deadline, t0 + 4 * hour)
    w.cloud.listFails = false

    // The hub is gone, as after a restart of this computer. Orca keeps asking.
    w.hub.down = true
    w.pass(beat)
    await assert.rejects(w.tick(chat))
    near(quiet.deadline, t0 + idle)
    near(chat.deadline, Date.now() + idle)
    while (Date.now() < t0 + idle) {
      w.pass(beat)
      await assert.rejects(w.tick(chat))
    }
    // Nothing here can pause a VM any more, so the provider was told to: at 15 minutes, not at 240.
    w.pass(beat)
    assert.deepEqual([quiet.stoppedBy, orphan.stoppedBy], ['provider', 'provider'])
    assert.deepEqual([chat.state, build.state], ['RUNNING', 'RUNNING'])
    assert(Date.now() <= t0 + idle + beat)

    // The chat ends. Its machine gets the same 15 minutes and no more.
    for (let at = 0; at < idle + beat; at += beat) {
      await assert.rejects(w.tick())
      w.pass(beat)
    }
    assert.equal(chat.stoppedBy, 'provider')
    assert.equal(build.state, 'RUNNING')
    assert.deepEqual(w.changes, [])
    // A machine that an authority keeps stays that authority's, with or without a hub.
    assert.deepEqual([held.state, held.updates, held.asked], ['RUNNING', 0, []])

    // With the hub back, a machine that is still running has its chosen time again.
    w.hub.down = false
    const back = await w.tick()
    assert.deepEqual(back.failures, [])
    near(build.deadline, Date.now() + 4 * hour)
  },

  async stalled(w) {
    const [chat, quiet, other, second] = [1, 2, 3, 4].map(w.machine)
    await w.tick(chat, second)
    near(quiet.deadline, t0 + 4 * hour)
    // The hub accepts every request and answers none. With the patience that ships, this tick
    // still ends well inside the 45 seconds that Orca gives it, and has looked after everybody.
    w.hub.hangs = 'all'
    w.pass(beat)
    const started = performance.now()
    await assert.rejects(w.tick(chat, second))
    assert(performance.now() - started < 30_000)
    for (const m of [chat, second]) near(m.deadline, Date.now() + idle)
    for (const m of [quiet, other]) near(m.deadline, t0 + idle)
    // Fifteen minutes in, the idle ones are ended. They are not left with 224 minutes to go. The
    // hub is waited for once in a tick: not again for the second chat, and not for its list.
    w.patience.hubMs = 1000
    w.pass(idle - beat)
    const again = performance.now()
    await assert.rejects(w.tick(chat, second))
    assert(performance.now() - again < 2700)
    w.pass(beat)
    assert.deepEqual([quiet.stoppedBy, other.stoppedBy], ['provider', 'provider'])
    for (const m of [chat, second]) {
      assert.equal(m.state, 'RUNNING')
      near(m.deadline, Date.now() + idle - beat)
    }
    // With no chat there is nobody to ask the hub about, and the same holds: one short wait, and
    // the machines whose time has run out are ended.
    w.pass(idle)
    const alone = performance.now()
    await assert.rejects(w.tick())
    assert(performance.now() - alone < 5000)
    w.pass(beat)
    assert.deepEqual([chat.stoppedBy, second.stoppedBy], ['provider', 'provider'])
  },

  async onebox(w) {
    w.patience.hubMs = 1000
    const [chat, stuck, fine] = [1, 2, 3].map(w.machine)
    await w.tick(chat)
    // The hub lists its machines as always and never answers for one of them.
    w.hub.hangs = '/boxes/box2'
    w.pass(beat)
    const started = performance.now()
    const result = await w.tick(chat)
    // One wait, and nobody is asked about anything after it.
    assert(performance.now() - started < 3000)
    assert(result.failures.some((f) => f.id === stuck.key))
    near(stuck.deadline, t0 + idle)
    w.pass(idle - beat)
    await w.tick(chat)
    w.pass(beat)
    assert.equal(stuck.stoppedBy, 'provider')
    assert.equal(fine.state, 'PAUSED')
    assert.equal(chat.state, 'RUNNING')
  },

  async slow(w) {
    Object.assign(w.patience, { hubMs: 300, pauseMs: 1500, machineMs: 2500 })
    const [first, second] = [1, 2].map(w.machine)
    await w.tick()
    // The hub vouches for both and never answers a pause.
    w.hub.hangs = '/pause'
    w.pass(idle)
    let started = performance.now()
    const unpaused = await w.tick()
    // Each waits for its own pause and no longer. The provider ends what has run out.
    assert(performance.now() - started < 2700)
    assert.deepEqual(unpaused.failures.map((f) => f.id).sort(), [first.key, second.key])
    w.pass(beat)
    assert.deepEqual([first.stoppedBy, second.stoppedBy], ['provider', 'provider'])
    w.hub.hangs = ''

    // The provider never answers for seven machines, more than are looked at at once. Each is
    // given up on after its own time, and the idle one behind them all is paused meanwhile.
    Object.assign(w.patience, { turnMs: 300 })
    const stuck = [3, 4, 5, 6, 7, 8, 9].map(w.machine)
    const quiet = w.machine(10)
    await w.tick()
    for (const m of stuck) m.mute = true
    w.pass(idle)
    started = performance.now()
    const cut = await w.tick()
    assert(performance.now() - started < 4000)
    assert.deepEqual(cut.failures.map((f) => f.id).sort(), stuck.map((m) => m.key).sort())
    assert.equal(quiet.stoppedBy, 'computer')
  },

  async crowd(w) {
    // Six chats on a provider that takes its time over every request, and one idle machine.
    // Nobody waits for anybody else, so the idle one is not put off, on this tick or on any.
    const chats = [1, 2, 3, 4, 5, 6].map(w.machine)
    const idler = w.machine(7)
    await w.tick(...chats)
    w.cloud.latencyMs = 400
    w.pass(idle)
    const started = performance.now()
    const busy = await w.tick(...chats)
    assert(performance.now() - started < 3000)
    assert.deepEqual([busy.failures, busy.pending], [[], []])
    assert.equal(idler.stoppedBy, 'computer')
    for (const chat of chats) near(chat.deadline, Date.now() + 4 * hour)
  },

  async halflist(w) {
    w.patience.hubMs = 1000
    const [chat, quiet] = [1, 2].map(w.machine)
    await w.tick(chat)
    // The hub answers for each machine and cannot list its jobs. It then cannot say which
    // machines are ours to pause, and the provider has to hold the idle one to its 15 minutes.
    w.hub.jobsFail = true
    w.pass(beat)
    await assert.rejects(w.tick(chat))
    near(quiet.deadline, t0 + idle)
    near(chat.deadline, t0 + 4 * hour)
    // The same when that list never comes.
    Object.assign(w.hub, { jobsFail: false, hangs: '/jobs' })
    w.pass(idle - beat)
    const looked = chat.looks
    const started = performance.now()
    await assert.rejects(w.tick(chat))
    assert(performance.now() - started < 4000)
    // The chat was looked at once, with the hub vouching for it. It is not then looked at again
    // without the hub, like the machines that nobody vouched for: that look would cut its
    // deadline back to the lease.
    assert.equal(chat.looks, looked + 1)
    near(chat.deadline, Date.now() + 4 * hour)
    w.pass(beat)
    assert.equal(quiet.stoppedBy, 'provider')
    assert.equal(chat.state, 'RUNNING')
  },

  async paused(w) {
    w.patience.hubMs = 1000
    const all = [1, 2, 3, 4].map(w.machine)
    await w.tick()
    // The hub never answers for one machine that is paused, the one whose record comes first on
    // this computer. Nothing is asked about a paused machine, so nothing is lost.
    const [name] = readdirSync(join(homedir(), '.nodia')).filter((n) => n.startsWith('nodia-'))
    const asleep = all.find((m) => m.name === name)!
    asleep.state = 'PAUSED'
    w.hub.hangs = '/boxes/' + asleep.box
    w.pass(beat)
    const result = await w.tick()
    assert.deepEqual(result.failures, [])
    for (const m of all) if (m !== asleep) near(m.deadline, t0 + 4 * hour)
  },

  async gaveup(w) {
    w.phoneAccess()
    const m = w.machine(1)
    await w.tick()
    // The guest takes longer over a question than a tick waits for any one machine.
    Object.assign(w.patience, { machineMs: 300, probeMs: 1200 })
    m.hung = true
    w.pass(idle)
    const cut = await w.tick()
    assert.deepEqual(
      cut.failures.map((f) => f.id),
      [m.key]
    )
    // The look goes on by itself and learns nothing. Nobody waits for it any more, and a
    // question that was lost on a slow way is no reason to pause.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.deepEqual([m.state, w.changes], ['RUNNING', []])
    // A look that is waited for until it ends decides as always: silence keeps nothing.
    w.patience.machineMs = 5000
    assert.equal(row(await w.tick(), m).state, 'PAUSED')
    assert.equal(m.stoppedBy, 'computer')
  },

  async closed(w) {
    const m = w.machine(1)
    // The provider answers for this machine after the tick has stopped waiting for it, and
    // after the tick is over and its client closed.
    w.patience.machineMs = 300
    w.cloud.latencyMs = 900
    const cut = await w.tick()
    assert.deepEqual(
      cut.failures.map((f) => f.id),
      [m.key]
    )
    await new Promise((resolve) => setTimeout(resolve, 1500))
    // What the look would have asked next has nowhere to go, and is not asked.
    assert.deepEqual([w.late, m.updates], [[], 0])
    // The next tick, with time enough, gives the machine its deadline.
    w.patience.machineMs = 5000
    assert.deepEqual((await w.tick()).failures, [])
    assert.equal(m.updates, 1)
  },

  // Runs on the real clock, like the next: the authority that answers lives outside this process.
  async heldall(w) {
    const [first, second] = [1, 2].map(w.machine)
    const result = await w.pauseAll()
    assert.deepEqual(result.failures, [])
    assert.deepEqual([first.stoppedBy, second.stoppedBy], ['computer', 'computer'])
  },

  async held(w) {
    const m = w.machine(1)
    const limitAt = Date.now() + hour
    writeFileSync(
      join(homedir(), '.nodia', m.name, 'state.json'),
      JSON.stringify({ boxId: m.box, sandboxId: m.sandbox, limitAt, idleAt: Date.now() + minute })
    )
    m.deadline = Date.now() + minute
    const extended = await w.act('extend', m, limitAt)
    assert.deepEqual(extended.failures, [])
    // How long it runs unattended stays the authority's business: here it gets its lease, as ever.
    near(m.deadline, Date.now() + idle)
  },

  async setting(w) {
    const chat = w.machine(1)
    await w.tick(chat)
    near(chat.deadline, t0 + 4 * hour)
    await w.power({ method: 'power.set', awayMs: hour })
    w.pass(beat)
    await w.tick(chat)
    near(chat.deadline, Date.now() + hour)

    // The provider takes the next request, and its reply never arrives.
    await w.power({ method: 'power.set', awayMs: 8 * hour })
    w.pass(beat)
    chat.loseReply = true
    const before = chat.updates
    const lost = await w.tick(chat)
    assert.deepEqual([lost.failures, lost.pending], [[], []])
    assert.equal(chat.updates, before + 1)
    near(chat.deadline, Date.now() + 8 * hour)
    w.pass(beat)
    await w.tick(chat)
    assert.equal(chat.updates, before + 1)

    const start = chat.updates
    for (let at = 0; at < hour; at += beat) {
      w.pass(beat)
      await w.tick(chat)
      assert(chat.deadline - Date.now() > 8 * hour - 6 * minute)
    }
    assert(chat.updates - start <= 12, `${chat.updates - start} updates in an hour`)

    // With the shortest choice the provider's deadline is never before the local one, which for
    // a chat that is working is a full idle interval away.
    await w.power({ method: 'power.set', awayMs: idle })
    for (let at = 0; at < 20 * minute; at += beat) {
      w.pass(beat)
      await w.tick(chat)
      near(chat.deadline, Date.now() + idle)
    }
    assert.equal(chat.state, 'RUNNING')
    assert.deepEqual([chat.sticky, chat.extended], [false, 0])
  },

  async unreadable(w) {
    const [chat, quiet, waiting] = [w.machine(1), w.machine(2), w.machine(3)]
    await w.tick(chat)
    w.pass(14 * minute)
    await w.tick(chat, waiting)
    near(waiting.deadline, Date.now() + 4 * hour)
    writeFileSync(join(homedir(), '.nodia', 'power.json'), '{"version":1,"awayMs":')
    w.pass(minute)
    const last = await w.tick(chat)
    // The local rule still does its work, and what is left running has the shortest bound there is.
    assert.equal(row(last, quiet).state, 'PAUSED')
    assert.equal(quiet.stoppedBy, 'computer')
    assert.equal(row(last, chat).state, 'RUNNING')
    near(chat.deadline, Date.now() + idle)
    near(waiting.deadline, Date.now() + 14 * minute)
    assert.deepEqual(last.failures.map((f) => [f.id, f.code]).sort(), [
      [chat.key, 'power'],
      [waiting.key, 'power']
    ])
    assert.deepEqual(last.pending, [])
    assert.deepEqual([chat.sticky, chat.extended, waiting.sticky], [false, 0, false])
    // Starting a VM again is refused before anything is started.
    const refused = await w.act('reconnect', quiet)
    assert.deepEqual(
      refused.failures.map((f) => [f.id, f.code]),
      [[quiet.key, 'power']]
    )
    assert.equal(w.changes.filter((c) => c.endsWith('/resume')).length, 0)
    assert.equal(quiet.state, 'PAUSED')
  },

  async astray(w) {
    const [quiet, jumped, deaf] = [1, 2, 3].map(w.machine)
    // A provider that accepts a deadline and does not apply it has confirmed nothing.
    deaf.deaf = true
    assert.deepEqual(
      (await w.tick()).failures.map((f) => f.id),
      [deaf.key]
    )
    deaf.state = 'PAUSED'
    // This computer's clock was a day ahead for a moment, and one lease was written then.
    writeFileSync(
      join(homedir(), '.nodia', jumped.name, 'state.json'),
      JSON.stringify({
        boxId: jumped.box,
        sandboxId: jumped.sandbox,
        idleAt: t0 + 24 * hour,
        limitAt: t0 + 28 * hour
      })
    )
    w.pass(beat)
    assert.equal(row(await w.tick(), jumped).deadline, Date.now() + idle)

    w.hub.refusesPause = true
    w.pass(idle - beat)
    const last = await w.tick()
    assert.deepEqual(
      last.failures.map((f) => f.id),
      [quiet.key]
    )
    assert.equal(quiet.state, 'RUNNING')
    // The hub could not pause it, so the provider's own deadline is now.
    w.pass(beat)
    assert.equal(quiet.stoppedBy, 'provider')
    assert.equal(jumped.state, 'RUNNING')
  },

  // A laptop that wakes for a moment every half hour must not carry an idle VM through the night.
  async naps(w) {
    const [quiet, worker, extended, jumped] = [1, 2, 3, 4].map(w.machine)
    await w.power({ method: 'power.set', awayMs: 12 * hour })
    await w.tick()
    const { deadline, updates } = quiet
    w.pass(5 * hour)
    let last = await w.tick()
    assert.equal(row(last, quiet).deadline, Date.now() + 2 * minute)
    assert.equal(row(last, quiet).warning, 'limit')
    // It moves nothing at the provider, so there is nothing that could fail and be tried for ever.
    assert.deepEqual([quiet.updates, quiet.deadline], [updates, deadline])
    // A grace that a jumped clock moved a day ahead is not believed.
    const record = join(homedir(), '.nodia', jumped.name, 'state.json')
    const lease = JSON.parse(readFileSync(record, 'utf8'))
    lease.graceUntil += 24 * hour
    writeFileSync(record, JSON.stringify(lease))
    assert.equal(row(await w.tick(), jumped).state, 'PAUSED')
    // The warning offers more time, and that counts from now.
    last = await w.act('extend', extended, row(last, extended).limitAt)
    assert.equal(row(last, extended).limitAt, Date.now() + 4 * hour)
    w.pass(30 * minute)
    last = await w.tick(worker)
    assert.equal(row(last, quiet).state, 'PAUSED')
    assert.equal(row(last, worker).deadline, Date.now() + idle)
    // Work earns a new lease, and with it the next grace.
    w.pass(2 * hour)
    assert.equal(row(await w.tick(), worker).deadline, Date.now() + 2 * minute)
  },

  async returned(w) {
    const m = w.machine(1)
    await w.tick()
    writeFileSync(join(homedir(), '.nodia', m.name, 'identity'), '')
    // Eight hours were chosen, and the VM is still running five hours later, past its window.
    await w.power({ method: 'power.set', awayMs: 8 * hour })
    await w.tick()
    w.pass(5 * hour)
    // The heartbeat that comes first gives it two minutes and takes nothing from the person.
    assert.equal(row(await w.tick(), m).deadline, Date.now() + 2 * minute)
    const result = await w.act('reconnect', m)
    assert.deepEqual(result.failures, [])
    assert.equal(row(result, m).state, 'RUNNING')
    assert.equal(row(result, m).limitAt, Date.now() + 4 * hour)
    assert.equal(row(result, m).deadline, Date.now() + idle)
  }
}

if (process.env.NODIA_POWER_CASE) {
  const w = await world(!process.env.NODIA_POWER_CASE.startsWith('held'))
  await cases[process.env.NODIA_POWER_CASE](w)
  w.close()
  process.exit(0)
}

// A computer whose programs cannot reach the outside: the real command line dials the provider as
// soon as it has any token at all.
function offline() {
  const pc = computer()
  const guard = join(pc.root, 'offline.cjs')
  writeFileSync(
    guard,
    `for (const name of ['http2', 'tls'])
  require('node:' + name).connect = () => {
    throw new Error('A test tried to reach the network')
  }`
  )
  pc.env.NODE_OPTIONS = '--require ' + guard
  return pc
}

// Runs one case in its own process: the code under test reads HOME once, and gets a clock that the
// case controls.
async function run(name: string, home: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, ['--enable-source-maps', fileURLToPath(import.meta.url)], {
    env: { ...env, HOME: home, NODIA_POWER_CASE: name, LUXOR_AUTH_TOKEN: 'lx_unused' },
    stdio: ['ignore', 'inherit', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (d) => (stderr += d))
  const code = await new Promise((resolve) => child.on('close', resolve))
  assert.equal(code, 0, stderr)
}
const titles = {
  on: 'while the computer is on, an idle VM is paused at 15 minutes and a chat or a build is not',
  gone: 'once the computer is gone, the provider alone stops a VM after the chosen time',
  back: 'when the computer comes back, a VM is asked before it is paused and silence keeps nothing',
  setting: 'a new choice, a lost reply and an hour of heartbeats each cost the provider little',
  unreadable: 'a choice that cannot be read leaves the local rule and the shortest bound',
  astray: 'a refused pause falls to the provider, and a lease from a jumped clock is cut back',
  hubless: 'without the hub the local rule still holds, enforced by the provider alone',
  stalled: 'a hub that accepts and never answers does not switch the local rule off',
  onebox: 'a hub that never answers for one machine costs one short wait',
  slow: 'a pause or a provider that never answers costs only the machine it is about',
  crowd: 'six chats on a slow provider do not put an idle machine off',
  halflist: 'a hub that answers for each machine and cannot list them leaves the local rule on',
  paused: 'a hub that never answers for a paused machine costs nothing',
  gaveup: 'a look that a tick gave up on does not pause the machine afterwards',
  stuck: 'a program that never ends, or an agent that was cut off, does not outlast the limit',
  unread: 'a record of authorities that cannot be read stops no list and changes nothing',
  handed: 'a machine that goes to an authority during a look is left alone',
  closed: 'a look that outlives its tick asks the provider nothing more',
  naps: 'a computer that wakes again and again spares an idle VM once, and moves nothing',
  returned: 'a person who reconnects to a VM that ran past its window starts a new one'
}
for (const [name, title] of Object.entries(titles))
  test(title, async (t) => {
    const pc = offline()
    t.after(() => pc.close())
    await run(name, pc.home, pc.env)
  })

// A computer with phone access whose machines box1.sb1, box2.sb2 and so on are kept by an
// authority that answers over a relay. `reclaim` is what that authority does when it is asked to
// let go of one.
async function kept(t: TestContext, count: number, reclaim: () => Promise<void> | void) {
  const relay = await startRelay({ origins: ['https://app.example'] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const pc = offline()
  t.after(() => pc.close())
  Object.assign(pc.env, { NODIA_RELAY_URL: url, NODIA_APP_URL: 'https://app.example/' })
  // The owner's side of phone access.
  const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
  await pc.rpc({ method: 'access.pair.cancel', invitation: invited.invitation })
  const holder = await actor()
  const dir = join(pc.home, '.nodia', 'access')
  const delegations = Array.from({ length: count }, (_, i) => ({
    ...targetOf(i + 1),
    instance: `box${i + 1}.sb${i + 1}`,
    authority: holder.me.key,
    epoch: 3
  }))
  writeFileSync(join(dir, 'delegations.json'), JSON.stringify({ version: 1, delegations }))
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  const authority = { key: holder.me.key, seal: holder.seal, policies: [], acknowledged: 1 }
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, relay: url, authority }))
  const secrets = JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8'))
  const routing = await identity((await importKeys(secrets.routing[0].keys)).sign)
  const ticket = await sign(
    'route-ticket',
    {
      route: await routeId(routing.key),
      peer: holder.me.key,
      role: 'authority',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000
    },
    routing
  )
  const link = await connectRelay({
    url,
    identity: holder.me,
    ticket,
    incoming: (pipe) =>
      void accept<'authority'>(pipe, holder.me, () => ({
        welcome: { software: 'test' },
        callers: () => ['owner'],
        handlers: {
          reclaim: async () => {
            await reclaim()
            return { lease: { epoch: 4, protected: 'none' } }
          }
        }
      })).catch(() => {})
  })
  t.after(() => link.close())
  return pc
}

test('a machine that an authority keeps is not given the away time by its owner', async (t) => {
  let reclaimed = 0
  const pc = await kept(t, 1, () => void reclaimed++)
  await run('held', pc.home, pc.env)
  assert.equal(reclaimed, 1)
})

test('pause all takes machines back from their authority one after the other', async (t) => {
  // Letting go takes the authority a moment. Asked for two machines at once, the owner would
  // come in twice, the second connection would replace the first, and one machine would be
  // left running.
  let reclaimed = 0
  const pc = await kept(t, 2, async () => {
    reclaimed++
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
  await run('heldall', pc.home, pc.env)
  assert.equal(reclaimed, 2)
})

test('nodia away shows the choice, saves another, and refuses a file it cannot read', async (t) => {
  const pc = offline()
  t.after(() => pc.close())
  const file = join(pc.home, '.nodia', 'power.json')
  const get = async () => {
    const { stdout } = await pc.nodia(['rpc'], { input: '{"version":1,"method":"power.get"}' })
    return JSON.parse(stdout)
  }
  assert.equal((await get()).result.awayMs, 4 * hour)
  const shown = await pc.nodia(['away'])
  assert.equal(shown.code, 0)
  assert.match(shown.stdout, /4 hours/)

  assert.equal((await pc.nodia(['away', '1h'])).code, 0)
  assert.equal((await get()).result.awayMs, hour)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, awayMs: hour })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal((await pc.nodia(['away', '3h'])).code, 1)
  assert.equal((await get()).result.awayMs, hour)

  // Neither file may be read as "the default", let alone as "no limit".
  const newer = JSON.stringify({ version: 2, awayMs: 99 * hour })
  for (const content of ['{"version":1,"awayMs":86400000}', '', newer]) {
    writeFileSync(file, content)
    const refused = await pc.nodia(['away'])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /power\.json/)
    assert.equal(refused.stdout, '')
    assert.equal((await get()).error.code, 'power')
  }
  // What a newer version wrote is not this version's to replace. A damaged file is.
  assert.equal((await pc.nodia(['away', '2h'])).code, 1)
  assert.equal(readFileSync(file, 'utf8'), newer)
  writeFileSync(file, 'damaged')
  assert.equal((await pc.nodia(['away', '2h'])).code, 0)
  assert.equal((await get()).result.awayMs, 2 * hour)
})
