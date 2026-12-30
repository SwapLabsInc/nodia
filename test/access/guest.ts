import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { WebSocket as Socket } from 'ws'
import { install, type Guest } from '../../src/access/enroll'
import { connect, type Channel } from '../../src/access/protocol/channel'
import { hex, random, toBase64, utf8 } from '../../src/access/protocol/bytes'
import type { Identity } from '../../src/access/protocol/keys'
import { connectRelay, type RelayOptions } from '../../src/access/protocol/relay-client'
import {
  AccessFault,
  type Payloads,
  type Route,
  type Row,
  type Signed,
  type Snapshot,
  type TerminalInfo,
  type Target
} from '../../src/access/protocol/schema'
import { sign } from '../../src/access/protocol/signed'
import { createSnapshot } from '../../src/access/protocol/snapshot'
import { startRelay } from '../../src/access/relay/server'
import { day, network, targetOf, type Actor } from './network'

export function bundle() {
  const program = readFileSync(process.env.NODIA_TEST_RUNTIME!, 'utf8')
  ;(globalThis as { NODIA_RUNTIME?: string }).NODIA_RUNTIME = program
  return program
}

export const scratch = () => {
  const parent = join(homedir(), '.cache', 'nodia-access', 'runtime')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, 't-'))
}
// A workspace that is only a private HOME and a project directory on this machine.
export function localGuest(
  home: string,
  env: Record<string, string> = {}
): Guest & { env: NodeJS.ProcessEnv } {
  const cwd = join(home, 'project')
  mkdirSync(cwd, { recursive: true })
  const full = {
    PATH: process.env.PATH,
    HOME: home,
    SHELL: '/bin/sh',
    NODIA_TEST_INTERVAL_MS: '100',
    ...env
  }
  return {
    env: full,
    run: (script, input) =>
      new Promise((resolve, reject) => {
        const child = spawn('/bin/sh', ['-c', script], {
          cwd,
          env: full,
          stdio: ['pipe', 'pipe', 'inherit']
        })
        let out = ''
        child.stdout.on('data', (d) => (out += d))
        child.stdin.on('error', () => {})
        child.stdin.end(input)
        child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error('exit ' + code))))
      })
  }
}
// Kills whatever a test left behind in its own HOME, and nothing else.
export function sweep(home: string) {
  const pids = execFileSync('/bin/sh', [
    '-c',
    `grep -lz "^HOME=${home}$" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; true`
  ])
    .toString()
    .split('\n')
    .filter(Boolean)
  for (const pid of pids)
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch {
      /* Already gone. */
    }
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
}
export const daemonPid = (home: string, target: Target) =>
  Number(
    execFileSync('cut', [
      '-d ',
      '-f1',
      join(home, '.nodia-runtime', target.workspace, 'daemon.pid')
    ])
  )

// Shared machines that build for everybody can be several times slower than the one a limit was
// measured on. A limit there still ends a test, and says less about speed.
export const patient = process.env.CI ? 3 : 1
export async function eventually<T>(
  task: () => Promise<T | undefined | false> | T | undefined | false,
  ms = 15_000
): Promise<T> {
  const until = Date.now() + ms * patient
  let last: unknown
  while (Date.now() < until) {
    try {
      const value = await task()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('Timed out', { cause: last })
}

// Waits for something to come up, but takes a definite refusal for an answer.
export async function reached<T>(task: () => Promise<T | undefined>, ms?: number) {
  let refusal: { error: unknown } | undefined
  const value = await eventually(async () => {
    try {
      const found = await task()
      return found && { found }
    } catch (error) {
      if (error instanceof AccessFault && error.code === 'unavailable') return
      refusal = { error }
      return { found: undefined }
    }
  }, ms)
  if (refusal) throw refusal.error
  return value.found as T
}

// A phone, as far as a runtime can tell: real keys, real relay, real channel.
export class Phone {
  channel!: Channel<'runtime'>
  output = ''
  cursor = 0
  infos: TerminalInfo[] = []
  gaps: string[] = []
  close = () => {}
  constructor(readonly who: Actor) {}
  async connect(relay: Omit<RelayOptions, 'identity'>, node: string, target?: Target) {
    const link = await connectRelay({ ...relay, identity: this.who.me })
    this.close = () => link.close()
    try {
      this.channel = await connect(await link.open(node), this.who.me, {
        surface: 'runtime',
        audience: node,
        target
      })
    } catch (error) {
      link.close()
      throw error
    }
    this.channel.onevent = (event) => {
      if (event.event === 'terminal.info') this.infos.push(event.info)
    }
    return this
  }
  async attach(info: Pick<TerminalInfo, 'terminal' | 'life'>, cursor?: number) {
    const { terminal, life } = info
    let expected = cursor
    this.channel.ondata = (_stream, at, bytes) => {
      if (expected !== undefined && at !== expected) this.gaps.push(`${expected}->${at}`)
      expected = this.cursor = at + bytes.length
      this.output += Buffer.from(bytes).toString('latin1')
      void this.channel
        .call('terminal.ack', { terminal, life, cursor: this.cursor })
        .catch(() => {})
    }
    return this.channel.call('terminal.attach', { terminal, life, stream: 1, cursor })
  }
  write(info: Pick<TerminalInfo, 'terminal' | 'life'>, data: string, write = hex(random(8))) {
    const { terminal, life } = info
    return this.channel.call('terminal.write', {
      terminal,
      life,
      write,
      data: toBase64(utf8(data))
    })
  }
  async sees(pattern: RegExp, ms?: number) {
    return eventually(() => pattern.exec(this.output) ?? undefined, ms)
  }
}

export async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  probe.close()
  await once(probe, 'close')
  return port
}

export type Placed = { me: { key: string }; seal: string; target: Target; url?: string }
// A directory for a network that has no relay: tickets alone, and where each runtime answers.
export async function directSnapshot(
  net: Awaited<ReturnType<typeof network>>,
  revision: number,
  input: {
    devices?: Actor[]
    nodes: Placed[]
    // Listed like any sibling, though nothing there will answer.
    absent?: Payloads['node']['siblings']
    revoked?: string[]
    // The key of a lifecycle authority that the runtimes report their work to.
    authority?: string
    // For an owner that has more than one route to hand out, or a relay.
    routes?: (peer: string, role: 'device' | 'node') => Promise<Route[]>
  }
): Promise<Snapshot> {
  const { devices = [], nodes, absent = [], revoked = [] } = input
  const routes =
    input.routes ??
    (async (peer: string, role: 'device' | 'node') => [{ ticket: await net.ticket(peer, role) }])
  const issuedAt = Date.now()
  const expiresAt = issuedAt + day
  const common = { network: net.id, epoch: 1, revision, issuedAt }
  const scopes: Payloads['device']['scopes'] = ['inventory', 'attach']
  const rows = nodes.map(
    (n): Row => ({
      ...n.target,
      label: 'demo',
      provider: 'docker',
      origin: 'cli',
      node: n.me.key,
      direct: n.url ? [n.url] : undefined,
      observed: { value: 'running', source: 'registry', at: issuedAt },
      capabilities: { attach: true, wake: false, idle: 'none' }
    })
  )
  const placed = [
    ...nodes.flatMap((n) => (n.url ? [{ key: n.me.key, direct: [n.url] }] : [])),
    ...absent
  ]
  const audience: { to: string; seal: string; payload: Payloads[keyof Payloads] }[] = []
  for (const d of devices)
    audience.push({
      to: d.me.key,
      seal: d.seal,
      payload: {
        kind: 'device',
        ...common,
        complete: true,
        scopes,
        until: expiresAt,
        rows,
        tombstones: [],
        routes: await routes(d.me.key, 'device')
      }
    })
  for (const n of nodes)
    audience.push({
      to: n.me.key,
      seal: n.seal,
      payload: {
        kind: 'node',
        ...common,
        target: n.target,
        routes: await routes(n.me.key, 'node'),
        authority: input.authority,
        siblings: placed.filter((s) => s.key !== n.me.key)
      }
    })
  return createSnapshot(
    net.owner.me,
    {
      ...common,
      expiresAt,
      devices: devices.map((d) => ({ key: d.me.key, scopes, until: expiresAt })),
      nodes: nodes.map((n) => n.me.key),
      revoked
    },
    audience
  )
}

export const socketTo = (url: string, headers: Record<string, string> = {}) =>
  new Socket(url.replace(/^http/, 'ws') + 'v1/connect', 'nodia.relay.1', { headers })

// Registers by hand, calling the server whatever name the caller likes. Resolves to its answer.
export function knock(url: string, who: Identity, ticket: Signed, name: string) {
  const ws = socketTo(url)
  return new Promise<string>((resolve, reject) => {
    ws.on('error', reject)
    ws.on('close', () => reject(new Error('closed')))
    ws.on('message', async (data) => {
      const message = JSON.parse(String(data))
      if (message.t !== 'challenge')
        return resolve(message.t === 'welcome' ? 'welcome' : message.reason)
      const { route } = JSON.parse(ticket.body)
      const proof = await sign(
        'relay-proof',
        { nonce: message.nonce, relay: name, binding: route },
        who
      )
      ws.send(JSON.stringify({ t: 'hello', ticket, proof }))
    })
  }).finally(() => ws.terminate())
}

export type Node = { guest: Guest; home: string; target: Target; me: { key: string }; seal: string }

// The real runtime in homes of their own, and phones that reach them through a relay.
export async function world(t: TestContext, count = 1, options: { websocket?: boolean } = {}) {
  bundle()
  const relay = await startRelay({ origins: ['https://app.example'], ...options })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  const net = await network([url])
  const nodes: Node[] = []
  for (let i = 1; i <= count; i++) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home)
    const target = targetOf(i)
    const installed = await install(guest, { network: net.id, owner: net.owner.me.key, target })
    nodes.push({ guest, home, target, me: { key: installed.node }, seal: installed.seal })
  }
  const asActors = (list: Node[]) => list as unknown as (Actor & { target: Target })[]
  const snapshot = (
    revision: number,
    input: Parameters<typeof net.snapshot>[1] & { on?: Node[] }
  ) => {
    const { on = nodes, ...rest } = input
    return net.snapshot(revision, { ...rest, nodes: asActors(on) })
  }
  const phones: Phone[] = []
  t.after(() => phones.forEach((p) => p.close()))
  async function phone(who: Actor, node = nodes[0], target?: Target) {
    const p = new Phone(who)
    phones.push(p)
    const ticket = await net.ticket(who.me.key, 'device')
    // The runtime registers itself, so a phone may simply have to wait for it.
    return reached(() => p.connect({ url, ticket }, node.me.key, target))
  }
  return { relay, net, nodes, snapshot, phone, url }
}
