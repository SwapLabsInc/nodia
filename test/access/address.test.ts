import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Http2Session } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test as declare, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  InboundDisabledError,
  LuxorSandbox,
  PortLimitExceededError,
  SessionNotFoundError,
  SessionTerminatedError,
  UnavailableError
} from '@tenkicloud/sandbox'
import type { Client } from '../../src/access/address/luxor'
import type { Guest } from '../../src/access/enroll'
import { AccessFault } from '../../src/access/protocol/schema'
import { localGuest, scratch, sweep } from './guest'

// One test runs this file again as a plain program, to see that it ends without being told to.
// It gets the provider's address here, and declares no tests.
const provider = process.env.NODIA_TEST_PROVIDER
const test = (provider ? () => {} : declare) as typeof declare
if (provider) {
  const { luxorAddress } = await import('../../src/access/address')
  const { luxorThrough, limits } = await import('../../src/access/address/luxor')
  luxorThrough(() => new LuxorSandbox({ authToken: 'lx_test', baseUrl: provider }))
  limits.ensureMs = 500
  const address = luxorAddress({ instance: 'box.sb1', slug: 'k3v9x0q2m7c1n8b4z6a5', port: 8443 })
  console.log(
    await address.ensure().then(
      () => 'made',
      (error) => (error instanceof AccessFault ? error.code : 'failed')
    )
  )
}

// The modules read HOME when they load. Everything a test starts carries it, so `sweep` finds it.
const own = { HOME: process.env.HOME, PATH: process.env.PATH }
async function setup(t: TestContext) {
  Object.assign(process.env, own)
  const home = scratch()
  t.after(() => {
    Object.assign(process.env, own)
    sweep(home)
  })
  process.env.HOME = home
  const address = await import('../../src/access/address')
  const { luxorThrough, limits } = await import('../../src/access/address/luxor')
  const usual = { ...limits }
  t.after(() => {
    luxorThrough()
    Object.assign(limits, usual)
  })
  return { home, luxorThrough, limits, ...address }
}
const refusal = (code: string, without: string[] = []) => {
  return (error: unknown) => {
    assert.ok(error instanceof AccessFault)
    assert.equal(error.code, code)
    for (const secret of without) assert.ok(!error.message.includes(secret))
    return true
  }
}

type Call = 'get' | 'list' | 'exposePort' | 'bind' | 'unbind' | 'delete'
type Named = {
  id: string
  slug: string
  host: string
  session?: string
  port?: number
  last: string
  readyAt?: number
}
// The provider, as the SDK's own comments describe it: a port carries any number of addresses, and
// unexposing a port unbinds every one of them. Where they are silent this takes the reading that is
// worse for the caller.
class Cloud {
  limit = 4
  machines = new Map(['sb1', 'sb2', 'sb3', 'sb4'].map((id) => [id, 'running']))
  closed = new Set<string>()
  urls: Named[] = []
  // The next such call does its work and then loses its reply.
  lose?: Call
  // The next such call fails and changes nothing.
  refuse?: Call
  // Such calls never answer.
  stall?: Call
  // An address bound to another machine than last time gets a new host name.
  rehost = false
  // Whether an address that is bound may be bound elsewhere without unbinding it first.
  moves = false
  // New addresses serve only after this long.
  readyMs = 0
  // Against the SDK's comments: a port that takes one address only.
  single = false
  // Every list shows what was there at the list before it.
  lag = false
  private seen: ReturnType<Cloud['shown']>[] = []
  private made = 0
  private waiting = new Set<(error: Error) => void>()
  get stalled() {
    return this.waiting.size
  }
  private async begin(call: Call) {
    if (this.stall === call) await new Promise((_, reject) => this.waiting.add(reject))
    if (this.refuse !== call) return
    this.refuse = undefined
    throw new UnavailableError('try later')
  }
  private settle(call: Call) {
    if (this.lose !== call) return
    this.lose = undefined
    throw new UnavailableError('connection reset near https://secret.preview.example')
  }
  private shown = (u: Named) => ({
    id: u.id,
    workspaceId: 'w1',
    ownerId: 'o1',
    slug: u.slug,
    token: 't',
    previewUrl: 'https://' + u.host,
    sessionId: u.session,
    port: u.port,
    wildcard: u.readyAt !== undefined,
    wildcardStatus:
      u.readyAt === undefined
        ? ('UNSPECIFIED' as const)
        : Date.now() < u.readyAt
          ? ('PENDING' as const)
          : ('READY' as const)
  })
  private named(id: string) {
    const found = this.urls.find((u) => u.id === id)
    if (!found) throw new SessionNotFoundError('preview url not found')
    return found
  }
  // What a phone gets from this address.
  answer(url: string) {
    const found = this.urls.find((u) => `https://${u.host}/` === url)
    const serving =
      found?.session &&
      this.machines.get(found.session) === 'running' &&
      Date.now() >= (found.readyAt ?? 0)
    return serving ? 200 : 404
  }
  // Its addresses stay bound to it, and keep counting.
  end(sandbox: string, how: 'gone' | 'terminated') {
    if (how === 'gone') this.machines.delete(sandbox)
    else this.machines.set(sandbox, how)
  }
  private usable(sandbox: string, port: number, slug: string) {
    if (!this.machines.has(sandbox)) throw new SessionNotFoundError('session not found')
    if (this.machines.get(sandbox) !== 'running')
      throw new SessionTerminatedError('session is terminated')
    if (this.closed.has(sandbox)) throw new InboundDisabledError('inbound is disabled')
    const others = (u: Named) => u.session === sandbox && u.port === port && u.slug !== slug
    if (this.single && this.urls.some(others)) throw new UnavailableError('port is exposed')
  }
  open = (): Client => ({
    close: () => {
      for (const reject of this.waiting) reject(new Error('closed'))
      this.waiting.clear()
    },
    getBaseImageDefaults: async () => ({ workspaceId: 'w1' }),
    get: async (sandbox) => {
      await this.begin('get')
      if (!this.machines.has(sandbox)) throw new SessionNotFoundError('session not found')
      const session = {
        id: sandbox,
        state:
          this.machines.get(sandbox) === 'running' ? ('RUNNING' as const) : ('TERMINATED' as const),
        workspaceId: 'w1',
        release() {},
        exposePort: async (port: number, options?: { slug?: string }) => {
          await this.begin('exposePort')
          const slug = options!.slug!
          this.usable(sandbox, port, slug)
          const taken = this.urls.find((u) => u.slug === slug)
          if (taken && (taken.session !== sandbox || taken.port !== port))
            throw new UnavailableError('slug is in use')
          // Unique slugs are promised for `create` only. Asked twice here, it makes a second one.
          if (this.urls.length >= this.limit)
            throw new PortLimitExceededError('maximum exposed ports reached')
          const id = 'pu-' + ++this.made
          const readyAt = this.readyMs ? Date.now() + this.readyMs : undefined
          const host = `h${this.made}.preview.example`
          this.urls.push({ id, slug, host, session: sandbox, port, last: sandbox, readyAt })
          this.settle('exposePort')
          return { port, previewUrl: 'https://' + host, previewUrlId: id, slug }
        },
        // "Deprecated: unbinds every preview URL on the port; use UnbindPreviewUrl."
        unexposePort: async (port: number) => {
          for (const u of this.urls)
            if (u.session === sandbox && u.port === port) u.session = u.port = undefined
        },
        listExposedPorts: async () =>
          this.urls
            .filter((u) => u.session === sandbox)
            .map((u) => ({ ...this.shown(u), port: u.port!, previewUrlId: u.id }))
      }
      return session
    },
    previewUrls: {
      list: async (options) => {
        await this.begin('list')
        assert.equal(options?.workspaceId, 'w1')
        const before = this.seen
        this.seen = this.urls.map(this.shown)
        return this.lag ? before : this.seen
      },
      bind: async (id, sandbox, port) => {
        await this.begin('bind')
        const named = this.named(id)
        this.usable(sandbox, port, named.slug)
        if (named.session && !this.moves) throw new UnavailableError('preview url is bound')
        if (this.rehost && named.last !== sandbox) named.host = `h${++this.made}.preview.example`
        Object.assign(named, { session: sandbox, port, last: sandbox })
        this.settle('bind')
        return this.shown(named)
      },
      unbind: async (id) => {
        await this.begin('unbind')
        const named = this.named(id)
        named.session = named.port = undefined
        this.settle('unbind')
        return this.shown(named)
      },
      delete: async (id) => {
        await this.begin('delete')
        this.urls.splice(this.urls.indexOf(this.named(id)), 1)
        this.settle('delete')
      }
    }
  })
}
const slugs = ['k3v9x0q2m7c1n8b4z6a5', 'w8e2r4t6y1u3i5o7p9s0', 'd1f2g3h4j5k6l7z8x9c0']

test('a Luxor address is made once and taken away completely', async (t) => {
  const { luxorAddress, luxorThrough, limits } = await setup(t)
  const cloud = new Cloud()
  luxorThrough(cloud.open)
  // A person's own address, on the very port Nodia uses.
  const demo = { id: 'pu-0', slug: 'their-own-demo', host: 'demo.preview.example' }
  const theirs = { ...demo, session: 'sb1', port: 8443, last: 'sb1', readyAt: undefined }
  cloud.urls.push({ ...theirs })
  const on = (n: number, port: number, sandbox = 'sb1') =>
    luxorAddress({ instance: 'box.' + sandbox, slug: slugs[n], port })
  const [one, two, three] = [on(0, 8443), on(1, 8444), on(2, 8445)]

  const first = await one.ensure()
  assert.deepEqual(first, {
    url: 'https://h1.preview.example/',
    listen: { host: '0.0.0.0', port: 8443 }
  })
  assert.deepEqual(await one.ensure(), first)
  assert.equal(cloud.urls.length, 2)
  assert.equal(cloud.answer(first.url), 200)

  // The address was made, and the reply never arrived. There is room for a second one by mistake.
  cloud.lose = 'exposePort'
  const second = await two.ensure()
  assert.equal(cloud.urls.filter((u) => u.slug === slugs[1]).length, 1)
  assert.equal(cloud.answer(second.url), 200)

  // The account is full now. Nothing in the refusal names an address.
  cloud.limit = 3
  await assert.rejects(three.ensure(), refusal('limit', [slugs[2], 'preview.example']))
  cloud.refuse = 'exposePort'
  cloud.limit = 4
  const third = await three.ensure()
  cloud.limit = 3

  // Taken offline, then the deletion failed: the address still counts, and can be had again.
  cloud.refuse = 'delete'
  await assert.rejects(three.withdraw(), refusal('unavailable', [slugs[2], 'preview.example']))
  assert.equal(cloud.answer(third.url), 404)
  assert.equal(cloud.urls.length, 4)
  cloud.lose = 'bind'
  assert.deepEqual(await three.ensure(), third)
  assert.equal(cloud.answer(third.url), 200)
  cloud.refuse = 'delete'
  await assert.rejects(three.withdraw(), refusal('unavailable'))
  await three.withdraw()
  await three.withdraw()
  cloud.lose = 'unbind'
  await two.withdraw()
  cloud.lose = 'delete'
  await one.withdraw()
  await one.withdraw()
  // The person's address shared a port with Nodia's, and was never offline.
  assert.deepEqual(cloud.urls, [theirs])
  assert.equal(cloud.answer('https://demo.preview.example/'), 200)

  // A list that is one read behind hides an address just made, and a second one gets made.
  // Taking the address away takes both, or one would keep serving.
  cloud.lag = true
  await two.ensure()
  cloud.lag = false
  assert.equal(cloud.urls.filter((u) => u.slug === slugs[1]).length, 2)
  await two.withdraw()
  assert.deepEqual(cloud.urls, [theirs])

  // The count went back down: the one that was refused fits now.
  await three.ensure()
  await three.ensure()
  assert.equal(cloud.urls.length, 2)

  // A machine that is gone or ended keeps its addresses, and they can still be taken away.
  cloud.limit = 4
  const gone = await on(0, 8443, 'sb3').ensure()
  await on(1, 8443, 'sb4').ensure()
  cloud.end('sb3', 'gone')
  cloud.end('sb4', 'terminated')
  assert.equal(cloud.answer(gone.url), 404)
  assert.equal(cloud.urls.length, 4)
  await assert.rejects(on(0, 8443, 'sb3').ensure(), refusal('unavailable'))
  await assert.rejects(on(1, 8443, 'sb4').ensure(), refusal('unavailable'))
  await on(0, 8443, 'sb3').withdraw()
  await on(1, 8443, 'sb4').withdraw()
  await on(1, 8443, 'sb4').withdraw()
  assert.equal(cloud.urls.length, 2)

  // An address serves only once it is ready, which takes several looks.
  limits.pollMs = 50
  cloud.readyMs = 250
  const ready = await one.ensure()
  assert.equal(cloud.answer(ready.url), 200)
  cloud.readyMs = 0

  // In use by another machine, no inbound connections, and an address with a path in it.
  await assert.rejects(on(0, 8443, 'sb2').ensure(), refusal('conflict'))
  assert.equal(cloud.answer(ready.url), 200)
  cloud.closed.add('sb2')
  await assert.rejects(on(1, 8443, 'sb2').ensure(), refusal('unavailable'))
  cloud.urls.find((u) => u.slug === slugs[2])!.host = 'h9.preview.example/t/secret'
  await assert.rejects(three.ensure(), refusal('unavailable', ['secret']))

  // Were the provider to allow one address on a port, the refusal would say what is in the way.
  cloud.single = true
  await assert.rejects(on(1, 8443).ensure(), refusal('conflict'))
  assert.equal(cloud.answer('https://demo.preview.example/'), 200)

  // A call that never answers is given up at the deadline, and nothing is left waiting on it.
  for (const stall of ['get', 'list'] as const) {
    Object.assign(cloud, { stall })
    limits.withdrawMs = 200
    await assert.rejects(one.withdraw(), refusal('unavailable'))
    assert.equal(cloud.stalled, 0)
  }
})

test('a provider that stops answering does not keep the program running', async (t) => {
  const { home } = await setup(t)
  // The real client speaks gRPC over HTTP/2. This answers what comes before the address is made
  // (the machine, the workspace, an empty list), then nothing: not the making, and no later list.
  const text = (field: number, value: string) => [
    (field << 3) | 2,
    value.length,
    ...Buffer.from(value)
  ]
  const replies: Record<string, number[]> = {
    GetSession: text(1, String.fromCharCode(...text(1, 'sb1'))),
    GetBaseImageDefaults: [],
    ListPreviewUrls: []
  }
  const asked: string[] = []
  const sessions = new Set<Http2Session>()
  const server = createServer()
    .on('session', (session) => sessions.add(session))
    .on('stream', (stream, headers) => {
      const method = String(headers[':path']).split('/').at(-1)!
      const reply = asked.includes('ExposePort') ? undefined : replies[method]
      asked.push(method)
      stream.on('error', () => {})
      stream.resume()
      if (!reply) return
      stream.respond({ 'content-type': 'application/grpc+proto' }, { waitForTrailers: true })
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }))
      stream.end(Buffer.from([0, 0, 0, 0, reply.length, ...reply]))
    })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const session of sessions) session.destroy()
    server.close()
  })
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env,
      HOME: home,
      NODIA_TEST_PROVIDER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    },
    stdio: ['ignore', 'pipe', 'inherit']
  })
  let printed = ''
  child.stdout.on('data', (chunk) => (printed += chunk))
  const ended = await new Promise<number | string | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve('still running')
    }, 8_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
  assert.equal(printed.trim(), 'unavailable')
  assert.ok(asked.includes('ExposePort'))
  assert.equal(ended, 0)
})

test('the shared address moves only when its host name stays', async (t) => {
  const { luxorAddress, moveHome, luxorThrough } = await setup(t)
  const cloud = new Cloud()
  luxorThrough(cloud.open)
  const [slug, ...own] = slugs
  const home = (n: number, from?: number, url = '') =>
    moveHome({
      instance: 'box.sb' + n,
      slug,
      port: 8443,
      previous: from ? { instance: 'box.sb' + from, url } : undefined
    })
  // Every machine has one port to listen on, so its own address and the shared one are both there.
  const first = luxorAddress({ instance: 'box.sb1', slug: own[0], port: 8443 })
  const second = luxorAddress({ instance: 'box.sb2', slug: own[1], port: 8443 })
  const mine = (await first.ensure()).url
  const url = (await home(1))!
  assert.equal(cloud.answer(url), 200)
  assert.equal(await home(2, 1, url), url)
  assert.equal(await home(2, 1, url), url)
  const other = (await second.ensure()).url
  const where = () => cloud.urls.map((u) => [u.slug, u.session])
  assert.deepEqual(where(), [
    [own[0], 'sb1'],
    [slug, 'sb2'],
    [own[1], 'sb2']
  ])
  for (const address of [mine, url, other]) assert.equal(cloud.answer(address), 200)

  // The machine it left may not take it away from the one that has it now.
  await luxorAddress({ instance: 'box.sb1', slug, port: 8443 }).withdraw()
  assert.equal(cloud.answer(url), 200)

  // A machine that cannot have it leaves it serving where it is.
  cloud.closed.add('sb3')
  await assert.rejects(home(3, 2, url), refusal('unavailable'))
  assert.equal(cloud.answer(url), 200)
  cloud.closed.clear()

  // The machine that had it has ended, or is gone. There is nothing to ask it.
  cloud.end('sb2', 'terminated')
  assert.equal(await home(3, 2, url), url)
  cloud.end('sb3', 'gone')
  cloud.lose = 'bind'
  assert.equal(await home(4, 3, url), url)
  cloud.moves = true
  assert.equal(await home(1, 4, url), url)
  for (const address of [mine, url]) assert.equal(cloud.answer(address), 200)

  cloud.rehost = true
  assert.equal(await home(4, 1, url), undefined)
  assert.deepEqual(where(), [
    [own[0], 'sb1'],
    [own[1], 'sb2']
  ])
  assert.equal(cloud.answer(mine), 200)
})

type Machine = ReturnType<typeof machine>
const host = 'box.tail1234.ts.net'
const consentUrl = 'https://login.tailscale.com/f/serve?node=nABC123CNTRL'
// A `tailscale` that keeps what it knows in a file beside it. It answers like the real command for
// the few forms Nodia uses, and exits 2 for everything else.
const standIn = String.raw`
const fs = require('fs'), path = require('path')
const file = path.join(__dirname, 'state.json')
const s = JSON.parse(fs.readFileSync(file, 'utf8'))
const save = () => fs.writeFileSync(file, JSON.stringify(s))
const args = process.argv.slice(2)
const wait = () => { fs.appendFileSync(path.join(__dirname, 'waiting'), process.pid + '\n'); setInterval(() => {}, 1000) }
const print = (value) => {
  if (s.noise) process.stdout.write('\x1b[33mWarning: client and service versions differ\x1b[0m\r\n\x07\n')
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  if (s.noise) process.stdout.write('\n# Health check:\n#     - something is off\x00\n')
}
if (s.flood) process.stdout.write('x'.repeat(3 << 20))
if (s.down) {
  console.error("failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)")
  process.exit(1)
}
if (args[0] === 'status' && args.includes('--json')) {
  const peers = args.includes('--peers=false') ? 0 : s.peers
  print({
    Version: '1.80.2',
    BackendState: s.backend,
    AuthURL: s.authUrl,
    Self: { ID: 'n1', HostName: 'box', DNSName: s.dnsName, UserID: 123456789, Online: true },
    MagicDNSSuffix: 'tail1234.ts.net',
    CertDomains: s.https ? ['${host}'] : null,
    Peer: peers ? Object.fromEntries(Array.from({ length: peers }, (_, n) => ['nodekey:' + n, { HostName: 'p' + n, Addrs: 'a'.repeat(900) }])) : null,
    User: args.includes('--peers=false') ? null : { 123456789: { ID: 123456789, LoginName: s.login } }
  })
} else if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') {
  print(s.serve)
} else if (args[0] === 'serve' && args[1] === 'reset') {
  s.serve = {}
  save()
} else if (args[0] === 'serve' && /^--https=\d+$/.test(args.find((a) => a.startsWith('--https')) || '')) {
  const port = args.find((a) => a.startsWith('--https')).slice(8)
  const rest = args.slice(1).filter((a) => !a.startsWith('--'))
  if (!s.operator) {
    console.error("Access denied: serve config denied\n\nUse 'sudo tailscale serve --bg' or 'tailscale up --operator=$USER' to not require root.")
    process.exit(1)
  }
  if (rest.at(-1) === 'off') {
    delete (s.serve.TCP || {})[port]
    delete (s.serve.Web || {})['${host}:' + port]
    save()
  } else if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rest[0] || '') || rest.length !== 1) {
    process.exit(2)
  } else if (s.consent) {
    console.log('Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         \x1b[1m' + s.consent + '\x1b[0m\n')
    wait()
  } else if (s.hang === 'before') {
    wait()
  } else {
    // Like the real one, it replaces whatever was mounted there.
    s.serve.TCP = { ...s.serve.TCP, [port]: { HTTPS: true } }
    s.serve.Web = { ...s.serve.Web, ['${host}:' + port]: { Handlers: { '/': { Proxy: rest[0] } } } }
    save()
    if (s.hang === 'after') wait()
    else console.log('Available within your tailnet:\n\nhttps://${host}:' + port + '/\n|-- proxy ' + rest[0] + '\n\nServe started and running in the background.')
  }
} else {
  process.exit(2)
}
`
const initial = {
  backend: 'Running',
  authUrl: '',
  dnsName: host + '.',
  login: 'ada@example.com',
  https: true,
  operator: true,
  consent: '',
  hang: '',
  down: false,
  noise: false,
  flood: false,
  peers: 2,
  serve: {} as Record<string, unknown>
}
function machine(root: string, name: string) {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'tailscale'), `#!${process.execPath}\n${standIn}`, { mode: 0o755 })
  const file = join(dir, 'state.json')
  const state = (): typeof initial => JSON.parse(readFileSync(file, 'utf8'))
  const set = (change: Partial<typeof initial>) =>
    writeFileSync(file, JSON.stringify({ ...state(), ...change }))
  writeFileSync(file, JSON.stringify(initial))
  // True when a command that was left waiting for a person is still running.
  const waiting = () =>
    (existsSync(join(dir, 'waiting')) ? readFileSync(join(dir, 'waiting'), 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .some((pid) => existsSync(`/proc/${pid}`))
  return { dir, state, set, waiting }
}
// What a shell script needs and nothing more, so that a Tailscale installed here is never run.
function tools(root: string) {
  const dir = join(root, 'tools')
  mkdirSync(dir, { recursive: true })
  for (const name of ['timeout', 'base64', 'head', 'tr', 'mktemp', 'rm'])
    symlinkSync(['/usr/bin/', '/bin/'].map((d) => d + name).find(existsSync)!, join(dir, name))
  return dir
}
const theirs = {
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 5432: { TCPForward: '127.0.0.1:5432' } },
  Web: {
    [host + ':443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
    [host + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } }
  }
}
const outcome = <T>(work: Promise<T>) =>
  work.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error })
  )

type Api = Awaited<ReturnType<typeof setup>>
type Subject = {
  ts: Machine
  status: () => Promise<unknown>
  serve: (port: number) => { ensure: () => Promise<unknown>; withdraw: () => Promise<void> }
}
// The same questions, whichever way the command is reached.
async function states({ ts, status, serve }: Subject, api: Api) {
  ts.set({ down: true })
  assert.deepEqual(await status(), { state: 'stopped' })
  ts.set({ down: false, backend: 'Stopped' })
  assert.deepEqual(await status(), { state: 'stopped' })
  ts.set({ backend: 'NeedsMachineAuth' })
  assert.deepEqual(await status(), { state: 'approval' })
  ts.set({ backend: 'NeedsLogin', authUrl: 'https://login.tailscale.com/a/1a2b3c' })
  assert.deepEqual(await status(), {
    state: 'login',
    url: 'https://login.tailscale.com/a/1a2b3c'
  })
  for (const authUrl of [
    'https://login.tailscale.com.example.net/a/1a2b3c',
    'https://login.tailscale.com@example.net/a/1a2b3c',
    'http://login.tailscale.com/a/1a2b3c'
  ]) {
    ts.set({ authUrl })
    assert.deepEqual(await status(), { state: 'login', url: undefined })
  }
  await assert.rejects(serve(7443).ensure(), (error) => {
    assert.ok(error instanceof api.TailscaleBlocked)
    return error.tailscale.state === 'login'
  })
  ts.set({ backend: 'Starting', authUrl: '' })
  await assert.rejects(status(), refusal('unavailable'))
  ts.set({ backend: 'Running' })
  assert.deepEqual(await status(), { state: 'ready', host, account: 'ada@example.com' })

  // HTTPS is off for the network. The command that would serve prints where to allow it, and waits.
  ts.set({ https: false, consent: consentUrl })
  assert.deepEqual(await status(), { state: 'consent' })
  const started = Date.now()
  const { error } = await outcome(serve(7443).ensure())
  assert.ok(error instanceof api.TailscaleBlocked)
  assert.deepEqual(error.tailscale, { state: 'consent', url: consentUrl })
  assert.ok(!error.message.includes('login.tailscale.com'))
  assert.ok(Date.now() - started < 10_000)
  assert.equal(ts.waiting(), false)
  assert.deepEqual(ts.state().serve, {})
  ts.set({ https: true, consent: '' })
}
async function serving({ ts, serve }: Subject) {
  ts.set({ serve: theirs })
  await assert.rejects(serve(8443).ensure(), refusal('conflict'))
  await assert.rejects(serve(5432).ensure(), refusal('conflict'))
  assert.deepEqual(ts.state().serve, theirs)

  const address = { url: `https://${host}:7443/`, listen: { host: '127.0.0.1', port: 7443 } }
  assert.deepEqual(await serve(7443).ensure(), address)
  assert.deepEqual(await serve(7443).ensure(), address)
  const ours = { Handlers: { '/': { Proxy: 'http://127.0.0.1:7443' } } }
  assert.deepEqual(ts.state().serve, {
    TCP: { ...theirs.TCP, 7443: { HTTPS: true } },
    Web: { ...theirs.Web, [host + ':7443']: ours }
  })

  await serve(8443).withdraw()
  await serve(5432).withdraw()
  await serve(7443).withdraw()
  await serve(7443).withdraw()
  assert.deepEqual(ts.state().serve, theirs)

  // The machine was renamed since. What is kept under its old name serves nobody.
  const renamed = {
    TCP: { ...theirs.TCP, 7443: { HTTPS: true } },
    Web: { ...theirs.Web, ['oldbox.tail1234.ts.net:7443']: ours }
  }
  ts.set({ serve: renamed })
  assert.deepEqual(await serve(7443).ensure(), address)
  assert.deepEqual(ts.state().serve, {
    ...renamed,
    Web: { ...renamed.Web, [host + ':7443']: ours }
  })
  await serve(7443).withdraw()
  assert.deepEqual(ts.state().serve, { TCP: theirs.TCP, Web: renamed.Web })

  // Served from somebody's terminal for as long as their command runs, even to the same place.
  const terminal = {
    ...theirs,
    Foreground: { '5f3a9c': { TCP: { 7443: { HTTPS: true } }, Web: { [host + ':7443']: ours } } }
  }
  ts.set({ serve: terminal })
  await assert.rejects(serve(7443).ensure(), refusal('conflict'))
  await serve(7443).withdraw()
  assert.deepEqual(ts.state().serve, terminal)
  ts.set({ serve: theirs })
}

test('Tailscale on this computer: every state, and a command that waits', async (t) => {
  const api = await setup(t)
  const ts = machine(api.home, 'here')
  const subject = { ts, status: api.tailscaleHere, serve: api.serveHere }
  if (process.platform !== 'darwin') {
    process.env.PATH = tools(api.home)
    assert.deepEqual(await api.tailscaleHere(), { state: 'missing' })
    await assert.rejects(api.serveHere(7443).ensure(), (error) => {
      assert.ok(error instanceof api.TailscaleBlocked)
      return error.tailscale.state === 'missing'
    })
    await api.serveHere(7443).withdraw()
  }
  process.env.PATH = ts.dir
  await states(subject, api)

  // A command that says nothing and never ends is a failure, and so is an address to another host.
  ts.set({ hang: 'before' })
  const started = Date.now()
  await assert.rejects(api.serveHere(7443).ensure(), (error) => {
    assert.ok(!(error instanceof api.TailscaleBlocked))
    return refusal('unavailable')(error)
  })
  assert.ok(Date.now() - started < 10_000)
  assert.equal(ts.waiting(), false)
  // It did its work and then never returned: what is served decides.
  ts.set({ hang: 'after' })
  assert.equal((await api.serveHere(7443).ensure()).url, `https://${host}:7443/`)
  ts.set({ hang: '', serve: {} })
})

test('Tailscale Serve on this computer leaves what others serve alone', async (t) => {
  const api = await setup(t)
  const ts = machine(api.home, 'here')
  process.env.PATH = ts.dir
  await serving({ ts, status: api.tailscaleHere, serve: api.serveHere })

  ts.set({ operator: false })
  const { error } = await outcome(api.serveHere(7443).ensure())
  assert.ok(error instanceof AccessFault)
  assert.ok(error.message.includes('sudo tailscale set --operator=$USER'))
  assert.deepEqual(ts.state().serve, theirs)

  // An address to allow it that is not Tailscale's own is not passed on.
  ts.set({
    operator: true,
    https: false,
    consent: 'https://login.tailscale.com.example.net/f/serve'
  })
  const blocked = await outcome(api.serveHere(7443).ensure())
  assert.ok(blocked.error instanceof api.TailscaleBlocked)
  assert.deepEqual(blocked.error.tailscale, { state: 'consent', url: undefined })
})

test('Tailscale on an SSH machine gives the same answers, whatever else it prints', async (t) => {
  const api = await setup(t)
  const ts = machine(api.home, 'there')
  const path = tools(api.home)
  // A channel that greets, and a line made to look like an answer.
  const through = (inner: Guest): Guest => ({
    run: async (script, input, timeoutMs) =>
      'Last login: Tue\r\n\x1b[2J\x00nodia-0000000000000000 ran 0 e30= \n' +
      (await inner.run(script, input, timeoutMs)) +
      '\nnodia-0000000000000000 missing\nlogout\n'
  })
  assert.deepEqual(await api.tailscaleThere(through(localGuest(api.home, { PATH: path }))), {
    state: 'missing'
  })
  const guest = through(localGuest(api.home, { PATH: `${ts.dir}:${path}` }))
  const subject = {
    ts,
    status: () => api.tailscaleThere(guest),
    serve: (port: number) => api.serveThere(guest, port)
  }
  await states(subject, api)
  await serving(subject)

  ts.set({ noise: true, login: 'ada\x1b[31m@example.com' })
  assert.deepEqual(await subject.status(), { state: 'ready', host, account: undefined })
  await subject.serve(7443).ensure()
  await subject.serve(7443).withdraw()
  assert.deepEqual(ts.state().serve, theirs)
  ts.set({ dnsName: `box\x1b[31m.tail1234.ts.net.` })
  await assert.rejects(subject.status(), refusal('unavailable'))
  // More peers than fit: the answer comes from the short form, which has no account name.
  ts.set({ noise: false, dnsName: host + '.', login: 'ada@example.com', peers: 3000 })
  assert.deepEqual(await subject.status(), { state: 'ready', host, account: undefined })
  ts.set({ flood: true })
  await assert.rejects(subject.status(), refusal('unavailable'))
  await assert.rejects(subject.serve(7443).ensure(), refusal('unavailable'))

  // A machine that cannot be reached is not one without Tailscale.
  const offline: Guest = { run: () => Promise.reject(new Error('exit 255')) }
  await assert.rejects(api.tailscaleThere(offline), refusal('unavailable'))
})
