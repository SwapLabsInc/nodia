import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { connect as netConnect, createServer, type AddressInfo, type Socket } from 'node:net'
import { join } from 'node:path'
import type { AccessRequest, AccessResult } from '../../src/access/contract'
import { connect, connectUnverified } from '../../src/access/protocol/channel'
import {
  commitmentTo,
  mailboxForCode,
  newNonce,
  readInvitation,
  verificationDigits
} from '../../src/access/protocol/pairing'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { directly, type Payloads, type Row } from '../../src/access/protocol/schema'
import {
  openEnvelope,
  supersedes,
  verifySnapshot,
  type Verified
} from '../../src/access/protocol/snapshot'
import { standIn } from './container-host'
import { eventually, Phone, reached, scratch } from './guest'
import type { Actor } from './network'

const cli = process.env.NODIA_TEST_CLI!
export const defaultApp = 'https://app.example/'

// Every program of this machine except Tailscale, as one directory for a PATH. The machine that
// runs the tests may have a real one, signed in, and no test is to read it, let alone change it.
let withoutTailscale: string | undefined
function tools() {
  if (withoutTailscale) return withoutTailscale
  const dir = join(scratch(), 'tools')
  mkdirSync(dir)
  process.once('exit', () => rmSync(join(dir, '..'), { recursive: true, force: true }))
  for (const from of (process.env.PATH ?? '').split(':').reverse())
    for (const tool of existsSync(from) ? readdirSync(from) : [])
      if (!/^tailscaled?$/.test(tool)) {
        // Not `rmSync`: older Node.js follows a link to a directory and refuses.
        if (lstatSync(join(dir, tool), { throwIfNoEntry: false })) unlinkSync(join(dir, tool))
        symlinkSync(join(from, tool), join(dir, tool))
      }
  return (withoutTailscale = dir)
}

// Loaded into every Node.js process that a test computer starts, and into what those start in
// turn. Nothing outside this machine is reached, whatever a program under test tries. And since
// nothing here ends TLS, an https address on loopback is spoken to without it: that is what stands
// in for the HTTPS of a real address.
const offline = String.raw`
const net = require('node:net')
// A command whose clock runs behind hands out an invitation that is nearly over already. The
// process that then holds the invitation has the right time, and sees it run out.
const behind = Number(process.env.NODIA_TEST_CLOCK_BEHIND_MS || 0)
if (behind && !process.argv.includes('broker')) {
  const now = Date.now
  Date.now = () => now() - behind
}
const near = (host) =>
  host === undefined || host === '' || host === 'localhost' || host === '::1' || host === '0.0.0.0' ||
  /^127\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host =
    first !== null && typeof first === 'object'
      ? first.path ? undefined : first.host
      : typeof first === 'number' && typeof args[1] === 'string' ? args[1] : undefined
  if (near(host)) return connect.apply(this, args)
  const refused = Object.assign(new Error('Tests reach nothing outside this machine: ' + host), { code: 'ENETUNREACH' })
  process.nextTick(() => this.destroy(refused))
  return this
}
const plain = (url) =>
  typeof url === 'string' ? url.replace(/^(ws|http)s:\/\/127\.0\.0\.1(?=[:\/])/, '$1://127.0.0.1') : url
for (const name of ['fetch', 'WebSocket']) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name)
  if (!before) continue
  let wrapped
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: before.enumerable,
    get() {
      if (wrapped) return wrapped
      const real = before.get ? before.get.call(globalThis) : before.value
      wrapped =
        name === 'fetch'
          ? (input, init) => real(plain(input), init)
          : class extends real { constructor(url, protocols) { super(plain(String(url)), protocols) } }
      return wrapped
    },
    set(value) { wrapped = value }
  })
}
`
// The same for the phone, which this process plays.
export const plain = (url: string) =>
  url.replace(/^https:\/\/127\.0\.0\.1(?=[:/])/, 'http://127.0.0.1')

// A `tailscale` that keeps what it knows in a file beside it, and answers the few forms Nodia uses
// the way the real command does. Its machine is called 127.0.0.1, so what it "serves" is the port
// itself. Every call is written down.
const tailscale = String.raw`
const fs = require('fs'), path = require('path')
const file = path.join(__dirname, 'tailscale.json')
const s = JSON.parse(fs.readFileSync(file, 'utf8'))
// In one step, so that a command that only reads never finds half a file.
const save = () => {
  fs.writeFileSync(file + '.' + process.pid, JSON.stringify(s))
  fs.renameSync(file + '.' + process.pid, file)
}
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, 'tailscale.log'), args.join(' ') + '\n')
const wait = () => setInterval(() => {}, 1000)
if (s.down) {
  console.error("failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)")
  process.exit(1)
}
if (args[0] === 'status' && args.includes('--json')) {
  console.log(JSON.stringify({
    BackendState: s.backend,
    AuthURL: s.authUrl,
    Self: { DNSName: '127.0.0.1.', UserID: 7 },
    CertDomains: s.https ? ['127.0.0.1'] : null,
    User: { 7: { ID: 7, LoginName: s.login } }
  }))
} else if (args[0] === 'serve' && args[1] === 'status') {
  console.log(JSON.stringify(s.serve))
} else if (args[0] === 'serve') {
  const port = (args.find((a) => a.startsWith('--https=')) || '').slice(8)
  const rest = args.slice(1).filter((a) => !a.startsWith('--'))
  if (!s.operator) {
    console.error("Access denied: serve config denied\n\nUse 'sudo tailscale serve --bg' or 'tailscale up --operator=$USER' to not require root.")
    process.exit(1)
  }
  if (rest.at(-1) === 'off') {
    delete (s.serve.TCP || {})[port]
    delete (s.serve.Web || {})['127.0.0.1:' + port]
    save()
    if (s.hang === 'after') wait()
  } else if (s.consent) {
    console.log('Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         ' + s.consent + '\n')
    wait()
  } else if (s.hang === 'before') {
    wait()
  } else {
    s.serve.TCP = { ...s.serve.TCP, [port]: { HTTPS: true } }
    s.serve.Web = { ...s.serve.Web, ['127.0.0.1:' + port]: { Handlers: { '/': { Proxy: rest[0] } } } }
    save()
    if (s.hang === 'after') wait()
  }
} else process.exit(2)
`
const signedIn = {
  backend: 'Running',
  authUrl: '',
  login: 'ada@example.com',
  https: true,
  operator: true,
  consent: '',
  hang: '',
  down: false,
  serve: {} as { TCP?: Record<string, unknown>; Web?: Record<string, unknown> }
}
export type TailscaleState = typeof signedIn
export function installTailscale(dir: string, change: Partial<TailscaleState> = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'tailscale'), `#!${process.execPath}\n${tailscale}`, { mode: 0o755 })
  const file = join(dir, 'tailscale.json')
  const state = (): TailscaleState => JSON.parse(readFileSync(file, 'utf8'))
  const write = (value: TailscaleState) => {
    writeFileSync(file + '.test', JSON.stringify(value))
    renameSync(file + '.test', file)
  }
  const set = (next: Partial<TailscaleState>) => write({ ...state(), ...next })
  write({ ...signedIn, ...change })
  const log = join(dir, 'tailscale.log')
  return {
    state,
    set,
    // The ports it serves right now.
    served: () => Object.keys(state().serve.TCP ?? {}).map(Number),
    // Every command it was given, in order.
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    remove: () => rmSync(join(dir, 'tailscale'))
  }
}
export type StandInTailscale = ReturnType<typeof installTailscale>

// A person's computer: its own HOME, a project, and an `ssh` that reaches private pretend hosts.
// With a relay it also knows an app address, as it did when a relay was all there was.
export function computer(relay?: string, app: string | undefined = relay && defaultApp) {
  const root = scratch()
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const hosts = join(root, 'hosts')
  // Where this computer's own Tailscale would be. The pretend hosts do not look here.
  const here = join(root, 'here')
  for (const dir of [home, bin, hosts, here]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'offline.cjs'), offline)
  const path = `${bin}:${tools()}`
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
# A machine at Luxor is reached through a proxy command that ends in its sandbox, and is asked to
# run its script in /workspace. Here that is a directory of its own.
for a; do case "$a" in ProxyCommand=*) vm=\${a##* };; esac; last=$a; done
if [ -n "$vm" ]; then
  [ -e "${root}/offline-$vm" ] && exit 255
  h="${hosts}/$vm"
  mkdir -p "$h"
  cd "$h"
  HOME="$h" SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH="$h/bin:${path}" exec /bin/sh -c "$(printf %s "$last" | sed "1s#/workspace#$h#")"
fi
# The provider's own arguments end in: -- HOST SCRIPT
while [ "$1" != -- ]; do shift; done
[ -e "${root}/offline-$2" ] && exit 255
# A machine that takes the connection and says nothing for a while, as one that is away does.
# What it was asked is written down.
if [ -e "${root}/silent-$2" ]; then
  printf '%s\n' "$3" >> "${root}/asked-$2"
  exec sleep "$(cat "${root}/silent-$2")"
fi
mkdir -p "${hosts}/$2"
cd "${hosts}/$2"
HOME="${hosts}/$2" SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH="${hosts}/$2/bin:${path}" exec /bin/sh -c "$3"
`
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  // A machine over SSH needs Docker. The pretend hosts are given this directory and so find it.
  standIn(bin)
  const env: NodeJS.ProcessEnv = {
    PATH: `${here}:${path}`,
    HOME: home,
    NODE_OPTIONS: `--require=${join(root, 'offline.cjs')}`,
    NODIA_ACCESS_KEYS: 'file',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    ...(relay ? { NODIA_RELAY_URL: relay } : {}),
    ...(app ? { NODIA_APP_URL: app } : {})
  }
  // Ends every process of this computer at once, as a power cut would. What runs in a workspace
  // has another HOME and goes on.
  const cut = () =>
    void execFileSync('/bin/sh', [
      '-c',
      `for p in $(grep -lzx "HOME=${home}" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do kill -9 $p 2>/dev/null; done; true`
    ])
  // From now on that machine answers nothing for this many seconds each time it is asked.
  const silent = (host: string, seconds?: number) =>
    seconds === undefined
      ? rmSync(join(root, 'silent-' + host), { force: true })
      : writeFileSync(join(root, 'silent-' + host), String(seconds))
  // Tailscale on this computer, or on one of the pretend hosts. Without it there is none at all.
  const tailscaleOn = (host?: string, change?: Partial<TailscaleState>) =>
    installTailscale(host ? join(hosts, host, 'bin') : here, change)
  function project(name: string) {
    const dir = join(root, 'projects', name)
    mkdirSync(dir, { recursive: true })
    execFileSync(
      '/bin/sh',
      ['-c', 'git init -q . && echo hi > a && git add a && git commit -qm one'],
      { cwd: dir, env }
    )
    return dir
  }
  const transcript: string[] = []
  function nodia(
    args: string[],
    options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}
  ) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      // With machines at Luxor the command line is this test file, which stands in for the SDK.
      const program = env.NODIA_TEST_LUXOR ? process.argv[1] : cli
      const child = spawn(process.execPath, [program, ...args], {
        cwd: options.cwd ?? home,
        env: { ...env, ...options.env }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => (stdout += d))
      child.stderr.on('data', (d) => (stderr += d))
      child.stdin.on('error', () => {})
      child.stdin.end(options.input ?? '')
      child.on('close', (code) => {
        transcript.push(stdout, stderr)
        resolve({ code, stdout, stderr })
      })
    })
  }
  async function rpc<M extends AccessRequest['method']>(
    request: { method: M } & Record<string, unknown>
  ): Promise<AccessResult<M>> {
    const { stdout } = await nodia(['rpc'], { input: JSON.stringify({ version: 1, ...request }) })
    const reply = JSON.parse(stdout)
    if (!reply.ok)
      throw Object.assign(new Error(reply.error.remediation), { code: reply.error.code })
    return reply.result
  }
  async function up(name: string, host: string, cwd = project(name)) {
    const r = await nodia(['up', '--name', name, '--provider', 'ssh', '--host', host, '--json'], {
      cwd
    })
    if (r.code !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout) as { workspaceId: string; name: string }
  }
  // Ends whatever a test left running anywhere under this computer, and removes its files. One
  // look at the processes of this machine, taken without holding up the servers that the test's
  // own process runs for the tests beside it.
  const close = async () => {
    const all = `for p in $(grep -lzE "^HOME=${root}(/.*)?$" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do kill -9 $p 2>/dev/null; done; true`
    // Twice: what restarts a process that ended may have done so in between.
    for (let round = 0; round < 2; round++)
      await new Promise<void>((resolve) => execFile('/bin/sh', ['-c', all], () => resolve()))
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    root,
    home,
    hosts,
    env,
    project,
    nodia,
    rpc,
    up,
    transcript,
    close,
    cut,
    silent,
    // Everything a machine was asked while it said nothing.
    asked: (host: string) =>
      existsSync(join(root, 'asked-' + host))
        ? readFileSync(join(root, 'asked-' + host), 'utf8')
        : '',
    tailscale: tailscaleOn
  }
}
export type Computer = ReturnType<typeof computer>

export type Paired = { owner: string; verified: Verified; view: Payloads['device'] }
// The phone's half of pairing, exactly as the app performs it.
export async function pairPhone(
  who: Actor,
  how: { link: string } | { relay: string; code: string },
  shown: (digits: string) => void,
  options: { label?: string; breakCommitment?: boolean; dropReply?: boolean } = {}
): Promise<Paired> {
  const invitation = 'link' in how ? readInvitation(how.link, defaultApp) : undefined
  const relay = plain(invitation?.meet ?? (how as { relay: string }).relay)
  const mailbox = invitation?.mailbox ?? (await mailboxForCode((how as { code: string }).code))
  const link = await connectRelay({ url: relay, identity: who.me, mailbox })
  try {
    const pipe = await link.open()
    const channel = invitation
      ? await connect(pipe, who.me, { surface: 'pairing', audience: invitation.owner })
      : await connectUnverified(pipe, who.me)
    const nonce = newNonce()
    const begun = await channel.call('pair.begin', {
      commitment: await commitmentTo(options.breakCommitment ? newNonce() : nonce),
      seal: who.seal,
      label: options.label ?? 'Test phone',
      platform: 'iOS',
      secret: invitation?.secret
    })
    shown(
      await verificationDigits({
        owner: channel.remote,
        device: who.me.key,
        seal: who.seal,
        deviceNonce: nonce,
        ownerNonce: begun.nonce
      })
    )
    const reveal = channel.call('pair.reveal', { nonce }, { timeoutMs: 60_000 })
    if (options.dropReply) {
      reveal.catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 300))
      throw new Error('dropped')
    }
    const { owner, snapshot } = await reveal
    if (owner !== channel.remote) throw new Error('Another owner answered')
    const verified = await verifySnapshot(snapshot, owner, who.me.key)
    return {
      owner,
      verified,
      view: await openEnvelope('device', verified, who.me.key, who.keys.seal)
    }
  } finally {
    link.close()
  }
}

// ---- Luxor, as far as addresses go ----
//
// The provider as the SDK's own comments describe it, as a server in the test's process: an address
// has a name of its own that outlives the machine it leads to, and counts until it is deleted.
// Each address is a real listener here, which forwards to the port it is bound to while that
// machine runs. `commandLine` below is what speaks to it in place of the SDK.
type Named = { id: string; slug: string; front: number; session?: string; port?: number }
export async function luxorCloud() {
  const machines = new Map<string, 'running' | 'paused'>()
  const urls: (Named & { front: number; stop: () => Promise<void> })[] = []
  const calls: string[] = []
  const settings = {
    limit: 8,
    // An address that is bound to another machine comes back under another name.
    rehost: false,
    // Such calls fail, until this is cleared.
    refuse: undefined as string | undefined,
    // While this holds, nothing is answered at all.
    stall: false,
    // Such a call is taken and not begun until this is cleared.
    hold: undefined as string | undefined,
    // From its nth time on, such a call does its work and is not answered until this is cleared.
    lose: undefined as { call: string; from: number } | undefined
  }
  let made = 0
  let closed = false
  const refuse = (error: string, message: string) => {
    throw Object.assign(new Error(message), { luxor: error })
  }
  // Returns what closes the listener and hangs up on whoever is connected through it.
  const listen = (named: Named) =>
    new Promise<() => Promise<void>>((resolve) => {
      const open = new Set<Socket>()
      const server = createServer((socket) => {
        open.add(socket)
        socket.on('error', () => socket.destroy())
        socket.on('close', () => open.delete(socket))
        if (!named.session || machines.get(named.session) !== 'running') return socket.destroy()
        const inner = netConnect(named.port!, '127.0.0.1')
        inner.on('error', () => socket.destroy())
        inner.on('close', () => socket.destroy())
        socket.on('close', () => inner.destroy())
        socket.pipe(inner).pipe(socket)
      })
      const stop = () =>
        new Promise<void>((done) => {
          server.close(() => done())
          for (const socket of open) socket.destroy()
        })
      server.listen(named.front, '127.0.0.1', () => resolve(stop))
    })
  const shown = (u: Named) => ({
    id: u.id,
    workspaceId: 'w1',
    ownerId: 'o1',
    slug: u.slug,
    token: 't',
    previewUrl: `https://127.0.0.1:${u.front}`,
    sessionId: u.session,
    port: u.port,
    wildcard: false,
    wildcardStatus: 'UNSPECIFIED'
  })
  const named = (id: string) =>
    urls.find((u) => u.id === id) ?? refuse('SessionNotFoundError', 'preview url not found')
  const usable = (sandbox: string) => {
    if (!machines.has(sandbox)) refuse('SessionNotFoundError', 'session not found')
    if (machines.get(sandbox) !== 'running') refuse('UnavailableError', 'session is not running')
  }
  const api: Record<string, (...args: never[]) => unknown> = {
    defaults: () => ({ workspaceId: 'w1' }),
    get: (sandbox: string) => {
      if (!machines.has(sandbox)) refuse('SessionNotFoundError', 'session not found')
      const state = machines.get(sandbox) === 'running' ? 'RUNNING' : 'PAUSED'
      return { id: sandbox, state, workspaceId: 'w1' }
    },
    list: () => urls.map(shown),
    expose: async (sandbox: string, port: number, slug: string) => {
      usable(sandbox)
      if (urls.some((u) => u.slug === slug)) refuse('UnavailableError', 'slug is in use')
      if (urls.length >= settings.limit) refuse('PortLimitExceededError', 'maximum reached')
      const url = { id: 'pu-' + ++made, slug, front: await freePort(), session: sandbox, port }
      const kept = Object.assign(url, { stop: async () => {} })
      kept.stop = await listen(kept)
      urls.push(kept)
      return { port, previewUrl: shown(kept).previewUrl, previewUrlId: kept.id, slug }
    },
    bind: async (id: string, sandbox: string, port: number) => {
      const url = named(id)
      usable(sandbox)
      if (url.session) refuse('UnavailableError', 'preview url is bound')
      if (settings.rehost) {
        await url.stop()
        url.front = await freePort()
        url.stop = await listen(url)
      }
      Object.assign(url, { session: sandbox, port })
      return shown(url)
    },
    unbind: (id: string) => {
      const url = named(id)
      url.session = url.port = undefined
      return shown(url)
    },
    delete: (id: string) => {
      const url = named(id)
      void url.stop()
      urls.splice(urls.indexOf(url), 1)
    }
  }
  const server = createHttpServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const { call, args } = JSON.parse(text) as { call: string; args: never[] }
    calls.push(call)
    // A call that was kept waiting when the test ended does nothing any more: an address made
    // then would listen for as long as the test's process lives.
    const held = async (when: () => boolean) => {
      while (when() && !closed) await new Promise((resolve) => setTimeout(resolve, 50))
      if (closed) refuse('UnavailableError', 'closed')
    }
    try {
      await held(() => settings.stall || settings.hold === call)
      if (settings.refuse === call) refuse('UnavailableError', 'try later')
      const value = (await api[call](...args)) ?? null
      const nth = calls.filter((c) => c === call).length
      await held(() => settings.lose?.call === call && nth >= settings.lose.from)
      response.end(JSON.stringify({ value }))
    } catch (error) {
      const { luxor = 'UnavailableError', message } = error as Error & { luxor?: string }
      response.end(JSON.stringify({ error: luxor, message }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    machines,
    settings,
    // Every call the command line made, by name and in order.
    calls,
    // What the account holds right now: one line for each address.
    addresses: () => urls.map((u) => ({ slug: u.slug, session: u.session, port: u.port })),
    close() {
      closed = true
      server.close()
      server.closeAllConnections()
      for (const url of urls) void url.stop()
    }
  }
}
export type Cloud = Awaited<ReturnType<typeof luxorCloud>>
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

// Machines at Luxor as Nodia records them. A stand-in for the local AgentBox hub confirms who
// they are, the stand-in `ssh` reaches each as a private directory, and the stand-in provider
// above gives them addresses. From here on the computer's command line is this test file, started
// again: the real command line with the stand-in in the place of the SDK.
export async function luxorMachines(pc: Computer, cloud: Cloud) {
  const known: [letter: string, box: string, sandbox: string][] = []
  const hub = createHttpServer((request, response) => {
    const found = known.find(([, box]) => request.url!.endsWith(box))
    if (!found) return void response.writeHead(404).end('{}')
    const [letter, id, sandboxId] = found
    response.end(
      JSON.stringify({ id, provider: 'tenki', sandboxId, name: 'nodia-' + letter.repeat(24) })
    )
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  pc.env.AGENTBOX_RELAY_PORT = String((hub.address() as AddressInfo).port)
  // What the test file needs in order to be the command line: the provider, the program for a
  // workspace and the real command line for everything that is not phone access.
  for (const name of ['NODIA_TEST_RUNTIME', 'NODIA_TEST_CLI']) pc.env[name] = process.env[name]
  pc.env.NODIA_TEST_LUXOR = cloud.url
  mkdirSync(join(pc.home, '.agentbox', 'hub'), { recursive: true })
  writeFileSync(join(pc.home, '.agentbox', 'hub', 'token'), 'local')
  const signal = (sandbox: string, name: 'STOP' | 'CONT') =>
    execFileSync('/bin/sh', [
      '-c',
      `for p in $(grep -lzx "HOME=${join(pc.hosts, sandbox)}" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do kill -${name} $p 2>/dev/null; done; true`
    ])
  return {
    close: () => hub.close(),
    // One letter names a machine: its workspace, its box and its sandbox.
    add(name: string, letter: string, state: 'running' | 'paused' = 'running') {
      const [boxId, sandboxId] = ['box' + letter, 'sb' + letter]
      known.push([letter, boxId, sandboxId])
      cloud.machines.set(sandboxId, state)
      const at = Date.now() + 3_600_000
      const dir = join(pc.home, '.nodia', 'nodia-' + letter.repeat(24))
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'state.json'),
        JSON.stringify({ boxId, sandboxId, limitAt: at, idleAt: at })
      )
      mkdirSync(join(pc.home, '.nodia', 'workspaces'), { recursive: true })
      const workspaceId = 'ws-' + letter.repeat(24)
      writeFileSync(
        join(pc.home, '.nodia', 'workspaces', name + '.json'),
        JSON.stringify({
          version: 1,
          name,
          workspaceId,
          project: pc.home,
          // Each one is newer than the one before, also when two are made in one millisecond.
          createdAt: Date.now() + known.length,
          state,
          target: { provider: 'luxor', instance: `${boxId}.${sandboxId}` }
        })
      )
      return { workspaceId, sandboxId, home: join(pc.hosts, sandboxId) }
    },
    // A paused machine keeps its memory and answers nobody. The registry is told, as `nodia pause`
    // would have told it.
    pause(name: string, letter: string, paused = true) {
      const record = join(pc.home, '.nodia', 'workspaces', name + '.json')
      const entry = JSON.parse(readFileSync(record, 'utf8'))
      writeFileSync(record, JSON.stringify({ ...entry, state: paused ? 'paused' : 'running' }))
      cloud.machines.set('sb' + letter, paused ? 'paused' : 'running')
      signal('sb' + letter, paused ? 'STOP' : 'CONT')
    },
    remove(name: string, letter: string) {
      rmSync(join(pc.home, '.nodia', 'workspaces', name + '.json'))
      cloud.machines.delete('sb' + letter)
    },
    // The same workspace on another machine, as after a restore. The one it had is gone.
    replace(name: string, letter: string, fresh: string, state: 'running' | 'paused' = 'running') {
      const [boxId, sandboxId] = ['box' + fresh, 'sb' + fresh]
      const record = join(pc.home, '.nodia', 'workspaces', name + '.json')
      const entry = JSON.parse(readFileSync(record, 'utf8'))
      writeFileSync(
        record,
        JSON.stringify({
          ...entry,
          state,
          target: { provider: 'luxor', instance: `${boxId}.${sandboxId}` }
        })
      )
      const at = Date.now() + 3_600_000
      writeFileSync(
        join(pc.home, '.nodia', 'nodia-' + letter.repeat(24), 'state.json'),
        JSON.stringify({ boxId, sandboxId, limitAt: at, idleAt: at })
      )
      known.splice(0, known.length, ...known.filter(([l]) => l !== letter), [
        letter,
        boxId,
        sandboxId
      ])
      cloud.machines.delete('sb' + letter)
      cloud.machines.set(sandboxId, state)
      return { sandboxId, home: join(pc.hosts, sandboxId) }
    }
  }
}

// What the test file does when it is started as the command line of a computer that has machines
// at Luxor: phone access runs here, with the stand-in provider, and everything else is handed to
// the real command line. `load` brings the owner's code, which reads HOME when it is loaded.
export async function commandLine(
  load: () => Promise<{
    accessCli: (mode: string, args: string[]) => Promise<unknown>
    access: (request: never) => Promise<unknown>
    luxorThrough: (other?: () => never) => void
    failure: (error: unknown, readOnly: boolean) => object
  }>
) {
  const api = process.env.NODIA_TEST_LUXOR
  if (!api || process.env.NODE_TEST_CONTEXT) return
  ;(globalThis as { NODIA_RUNTIME?: string }).NODIA_RUNTIME = readFileSync(
    process.env.NODIA_TEST_RUNTIME!,
    'utf8'
  )
  const sdk = (await import('@tenkicloud/sandbox')) as unknown as Record<
    string,
    new (message?: string) => Error
  >
  const { accessCli, access, luxorThrough, failure } = await load()
  const ask = async (call: string, ...args: unknown[]) => {
    const reply = (await (
      await fetch(api, { method: 'POST', body: JSON.stringify({ call, args }) })
    ).json()) as { value?: unknown; error?: string; message?: string }
    if (reply.error) throw new sdk[reply.error](reply.message)
    return reply.value
  }
  luxorThrough(
    () =>
      ({
        close() {},
        getBaseImageDefaults: () => ask('defaults'),
        get: async (sandbox: string) => ({
          ...((await ask('get', sandbox)) as object),
          release() {},
          exposePort: (port: number, options?: { slug?: string }) =>
            ask('expose', sandbox, port, options?.slug)
        }),
        previewUrls: {
          list: () => ask('list'),
          bind: (id: string, to: string, port: number) => ask('bind', id, to, port),
          unbind: (id: string) => ask('unbind', id),
          delete: (id: string) => ask('delete', id)
        }
      }) as never
  )
  const [mode, ...args] = process.argv.slice(2)
  const input = mode === 'rpc' ? readFileSync(0, 'utf8') : ''
  const request = mode === 'rpc' ? JSON.parse(input) : undefined
  if (['pair', 'devices', 'access'].includes(mode)) {
    await accessCli(mode, args).catch((error: Error) => {
      console.error('Nodia:', error.message)
      process.exitCode = 1
    })
  } else if (request?.method?.startsWith('access.')) {
    const { version: _version, ...body } = request
    await access(body as never).then(
      (result) => console.log(JSON.stringify({ version: 1, ok: true, result: result ?? null })),
      (error) => {
        console.log(JSON.stringify({ version: 1, ok: false, error: failure(error, false) }))
        process.exitCode = 1
      }
    )
  } else {
    const real = spawnSync(process.execPath, [cli, mode, ...args], { input, stdio: ['pipe', 1, 2] })
    process.exitCode = real.status ?? 1
  }
  // Whatever still waits for a peer that will not answer must not keep the command from ending.
  if (!(mode === 'access' && args[0] === 'broker')) process.exit()
  await new Promise(() => {})
}

// ---- A phone that knows no relay: what it does with the addresses in its directory ----

export const targetOf = ({ workspace, incarnation, generation }: Row) => ({
  workspace,
  incarnation,
  generation
})
export const stateOf = (pc: Computer) =>
  JSON.parse(readFileSync(join(pc.home, '.nodia', 'access', 'state.json'), 'utf8'))
// What follows a pairing in the background has ended: every workspace is set up and has confirmed.
export const settled = (pc: Computer, workspaces: number) =>
  eventually(async () => {
    const { enrollment, replication } = await pc.rpc({ method: 'access.list' })
    const enrolled = enrollment.filter((e) => e.state === 'enrolled').length
    return enrolled === workspaces && replication.acknowledged === workspaces
  }, 40_000)
// Every process of the owner's computer ends and its records are out of reach. Returns the way back.
export async function switchOff(pc: Computer) {
  await eventually(() => !existsSync(join(pc.home, '.nodia', 'access', 'sync.lock')))
  pc.cut()
  renameSync(pc.home, pc.home + '.off')
  return () => renameSync(pc.home + '.off', pc.home)
}
// Pairs one phone from start to finish, with a person who finds the numbers to be the same.
export async function pairWith(pc: Computer, who: Actor, request: Record<string, unknown> = {}) {
  const invited = await pc.rpc({ method: 'access.pair.start', include: 'all', ...request })
  const digits = Promise.withResolvers<string>()
  const phone = pairPhone(who, invited, digits.resolve)
  phone.catch(digits.reject)
  await pc.rpc({
    method: 'access.pair.approve',
    invitation: invited.invitation,
    verification: await digits.promise,
    scopes: ['inventory', 'attach'],
    acceptShellAccess: true
  })
  return { invited, paired: await phone }
}
// Opens a workspace at the address the directory gives for it, or at another address of its own.
export async function openAt(
  undo: (step: () => void) => void,
  who: Actor,
  paired: Paired,
  row: Row,
  url = row.direct![0]
) {
  const [way] = directly(paired.view.routes, url)
  const p = new Phone(who)
  undo(() => p.close())
  return reached(() =>
    p.connect({ url: plain(way.relay), ticket: way.ticket }, row.node!, targetOf(row))
  )
}
// Asks every workspace it knows an address of for a newer directory, and keeps the newest.
export async function ask(who: Actor, known: Paired): Promise<Paired> {
  let best = known
  for (const row of known.view.rows) {
    for (const url of row.node ? (row.direct ?? []) : []) {
      const [way] = directly(known.view.routes, url)
      const link = await connectRelay({
        url: plain(way.relay),
        identity: who.me,
        ticket: way.ticket
      }).catch(() => undefined)
      if (!link) continue
      try {
        const channel = await connect(await link.open(row.node!), who.me, {
          surface: 'runtime',
          audience: row.node!
        })
        const { epoch, revision } = best.view
        const { snapshot } = await channel.call('directory.fetch', { have: { epoch, revision } })
        if (!snapshot) continue
        const next = await verifySnapshot(snapshot, known.owner, who.me.key)
        if (supersedes(best.verified, next))
          best = {
            owner: known.owner,
            verified: next,
            view: await openEnvelope('device', next, who.me.key, who.keys.seal)
          }
      } catch {
        /* Another one may answer. */
      } finally {
        link.close()
      }
    }
  }
  return best
}
export async function typed(p: Phone, text: string, seen: RegExp) {
  const shell = await p.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
  await p.attach(shell)
  await p.write(shell, text)
  return p.sees(seen)
}
