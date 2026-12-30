import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer as createSite } from 'node:http'
import { connect as dial, createServer, type AddressInfo, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { deliver, install } from '../../src/access/enroll'
import { accept, type Handlers } from '../../src/access/protocol/channel'
import { hex, random, type Bytes } from '../../src/access/protocol/bytes'
import { identity, generateKeys, routeId } from '../../src/access/protocol/keys'
import {
  commitmentTo,
  invitationLink,
  mailboxForSecret,
  newNonce,
  verificationDigits
} from '../../src/access/protocol/pairing'
import { Pipe } from '../../src/access/protocol/pipe'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { pack, unpack, type FromRelay } from '../../src/access/protocol/relay-wire'
import {
  AccessFault,
  type FaultCode,
  type OperationView,
  type Payloads,
  type Row,
  type Scope,
  type Snapshot,
  type Target
} from '../../src/access/protocol/schema'
import { sign } from '../../src/access/protocol/signed'
import { createSnapshot, forReader } from '../../src/access/protocol/snapshot'
import { startRelay, type Relay } from '../../src/access/relay/server'
import { chromiumPath, openPhone, serveApp } from './browser'
import { bundle, eventually, localGuest, scratch, sweep } from './guest'
import { computer } from './owner-computer'
import { actor, day, network, targetOf, type Actor } from './network'

const skip = chromiumPath() ? false : 'Headless Chromium is not installed'
const shots = join(homedir(), '.cache', 'nodia-direct', 'shots')
mkdirSync(shots, { recursive: true })
// A button caught halfway through a change of colour is not a state anybody sees for long.
async function shot(page: Page, name: string, fullPage = false) {
  for (const frame of page.frames())
    await frame.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then())
  await page.screenshot({ path: join(shots, name + '.png'), fullPage })
}
// The same screen in both colour schemes, without opening the phone twice.
async function shotBoth(page: Page, name: string, fullPage = false) {
  await shot(page, name + '-light', fullPage)
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, name + '-dark', fullPage)
  await page.emulateMedia({ colorScheme: 'light' })
}

type Host = {
  target: Target
  me: { key: string }
  seal: string
  home: string
  guest: ReturnType<typeof localGuest>
  label: string
}
type Net = Awaited<ReturnType<typeof network>>
// The owner's half of pairing at `meet`, with the test deciding what the phone is told.
async function pairAt(
  page: Page,
  input: { app: string; meet: string; net: Net },
  first: (device: Actor) => Promise<Snapshot>
) {
  const { net, meet } = input
  const secret = newNonce()
  const me = await identity((await generateKeys(false)).sign)
  let shown = ''
  const link = await connectRelay({
    url: meet,
    identity: me,
    ticket: await net.ticket(me.key, 'owner'),
    mailbox: await mailboxForSecret(secret),
    incoming: (pipe) => {
      let begun: { commitment: string; seal: string; nonce: string }
      let key = ''
      void accept<'pairing'>(pipe, net.owner.me, (remote) => {
        key = remote
        return {
          welcome: { software: 'test' },
          callers: () => ['candidate'],
          handlers: {
            'pair.begin': ({ commitment, seal, secret: given }) => {
              assert.equal(given, secret)
              begun = { commitment, seal, nonce: newNonce() }
              return { nonce: begun.nonce, network: net.id }
            },
            'pair.reveal': async ({ nonce }) => {
              assert.equal(await commitmentTo(nonce), begun.commitment)
              shown = await verificationDigits({
                owner: net.owner.me.key,
                device: key,
                seal: begun.seal,
                deviceNonce: nonce,
                ownerNonce: begun.nonce
              })
              const device = { me: { key }, seal: begun.seal } as unknown as Actor
              await new Promise((resolve) => setTimeout(resolve, 400))
              return { owner: net.owner.me.key, snapshot: forReader(await first(device), key) }
            }
          }
        }
      }).catch(() => {})
    }
  })
  const invitation = {
    v: 1 as const,
    meet,
    mailbox: await mailboxForSecret(secret),
    owner: net.owner.me.key,
    secret,
    expiresAt: Date.now() + 60_000
  }
  await page.goto(invitationLink(input.app, invitation))
  // Opening a link only asks. Nothing has been sent to anybody yet.
  await page.getByRole('button', { name: 'Connect' }).click()
  await page.waitForFunction(() =>
    /\d{3} \d{3}/.test(document.querySelector('.digits')?.textContent ?? '')
  )
  const digits = (await page.textContent('.digits'))!.replace(' ', '')
  assert.equal(digits, shown)
  await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
  link.close()
  return { secret, digits }
}
async function world(t: TestContext, options: { websocket?: boolean; hosts?: string[] } = {}) {
  bundle()
  const site = await serveApp({ relay: null })
  t.after(site.close)
  const relayOptions = { origins: [site.origin], websocket: options.websocket }
  let relay: Relay = await startRelay(relayOptions)
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  site.config.relay = url
  const net = await network([url])
  const hosts: Host[] = []
  for (const [i, label] of (options.hosts ?? ['checkout-api']).entries()) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home, { PS1: '$ ' })
    const target = targetOf(i + 1)
    const { node, seal } = await install(guest, {
      network: net.id,
      owner: net.owner.me.key,
      target
    })
    hosts.push({ target, me: { key: node }, seal, home, guest, label })
  }
  const profile = join(scratch(), 'profile')
  t.after(() => sweep(join(profile, '..')))
  let device: Actor | undefined
  const rowsFor = (list: Host[], change: (row: Row) => Row = (r) => r) =>
    list.map((n) =>
      change({
        ...n.target,
        label: n.label,
        provider: 'luxor',
        origin: 'cli',
        node: n.me.key,
        observed: { value: 'running', source: 'provider', at: Date.now() - 3 * 3_600_000 },
        capabilities: { attach: true, wake: false, idle: 'provider-deadline' }
      })
    )
  type Extra = {
    scopes?: Scope[]
    change?: (row: Row) => Row
    authority?: Parameters<typeof net.snapshot>[1]['authority']
    until?: number
  }
  const snapshot = (
    revision: number,
    on = hosts,
    { scopes, change, authority, until }: Extra = {}
  ) =>
    net.snapshot(revision, {
      devices: device ? [{ ...device, scopes: scopes ?? ['inventory', 'attach'], until }] : [],
      nodes: on as unknown as (Actor & { target: Target })[],
      rows: rowsFor(on, change),
      authority
    })
  const pair = (page: Page, first: (revision: number) => Promise<Snapshot>) =>
    pairAt(page, { app: site.origin, meet: url, net }, (paired) => {
      device = paired
      return first(1)
    })
  async function phone(dark = false) {
    const p = await openPhone(profile, { dark })
    t.after(() => p.context.close().catch(() => {}))
    return p
  }
  async function restartRelay() {
    const { port } = relay
    await relay.close()
    relay = await startRelay({ ...relayOptions, port })
  }
  const run = (host: Host, command: string) =>
    host.guest.run(
      `node "$HOME/.nodia-runtime/${host.target.workspace}/runtime.cjs" ${command} ${host.target.workspace}`
    )
  return { site, net, url, hosts, snapshot, pair, phone, restartRelay, run, relay: () => relay }
}
const typeLine = async (page: Page, text: string) => {
  await page.locator('.screen').click()
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}
const sees = (page: Page, text: string | RegExp) =>
  eventually(async () => {
    const all = (await page.locator('.xterm-rows').innerText()).replaceAll('\u00a0', ' ')
    return typeof text === 'string' ? all.includes(text) : text.test(all)
  })

test(
  'the phone finds a workspace created later, through a relay that remembers nothing',
  { skip },
  async (t) => {
    for (const websocket of [true, false])
      await t.test(
        websocket ? 'over WebSocket' : 'over HTTPS where upgrades are blocked',
        async (t) => {
          const w = await world(t, { websocket, hosts: ['checkout-api', 'billing-worker'] })
          const [a, b] = w.hosts
          const first = await w.phone()
          await w.pair(first.page, async (revision) => {
            const one = await w.snapshot(revision, [a])
            await deliver(a.guest, a.target, one)
            return one
          })
          await first.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
          if (websocket) await shot(first.page, 'list-one-light')
          await first.context.close()

          // While the phone is closed: B is created, A goes away, and the relay forgets everything.
          const two = await w.snapshot(2)
          await deliver(b.guest, b.target, two)
          await w.run(a, 'stop')
          await w.restartRelay()

          const again = await w.phone()
          await again.page.goto(w.site.origin)
          await again.page.getByRole('heading', { name: 'billing-worker' }).waitFor()
          await eventually(async () =>
            /Can't reach it right now/.test(
              await again.page.locator('li', { hasText: 'checkout-api' }).innerText()
            )
          )
          if (websocket) await shot(again.page, 'list-two-light')
          await again.page.getByRole('button', { name: 'Open billing-worker' }).click()
          await again.page.getByRole('button', { name: 'Shell' }).click()
          await sees(again.page, '$')
          await typeLine(again.page, 'echo "host $((6*7))"')
          await sees(again.page, 'host 42')
          assert.deepEqual(again.problems, [])
          // Nobody but the app's own site and the relay was ever contacted.
          const allowed = [w.site.origin + '/', w.url, w.url.replace('http', 'ws')]
          assert.deepEqual(
            again.requests.filter((r) => !allowed.some((a) => r.startsWith(a))),
            []
          )
          assert.ok(again.requests.every((r) => !r.includes('#') && !r.includes('?')))
        }
      )
  }
)

test(
  'losing one workspace leaves the open one untouched, and unanswered input is never repeated',
  { skip },
  async (t) => {
    const w = await world(t, { hosts: ['checkout-api', 'billing-worker'] })
    const [a, b] = w.hosts
    const { page } = await w.phone()
    // Every row also names an address of its own, where something that proves no key turns the phone
    // away. That is not the workspace speaking, so opening goes on to the relay.
    const other = await impostor(t)
    other.say.hello = 'revoked'
    await w.pair(page, async (r) => {
      const s = await w.snapshot(r, w.hosts, { change: (row) => ({ ...row, direct: [other.url] }) })
      for (const host of w.hosts) await deliver(host.guest, host.target, s)
      return s
    })
    await page.getByRole('button', { name: 'Open billing-worker' }).click()
    await page.getByRole('button', { name: 'Shell' }).click()
    await sees(page, '$')
    await typeLine(page, 'stty -echo; for i in $(seq 1 60); do echo "tick $i;"; sleep 0.03; done')
    await sees(page, 'tick 5;')
    await w.run(a, 'stop')
    await sees(page, 'tick 60;')
    const ticks = await page.locator('.xterm-rows').innerText()
    assert.ok(!ticks.includes('no longer available'))
    await shot(page, 'terminal-light')

    // The runtime receives the keys, but its confirmation never gets back to the phone.
    await typeLine(page, 'clear; n=0')
    await page.evaluate(() => {
      const send = WebSocket.prototype.send
      // Everything the page sends from now on is lost on the way, as when a phone enters a tunnel.
      WebSocket.prototype.send = function (this: WebSocket, data: never) {
        if (this.readyState === 1 && (window as { tunnel?: boolean }).tunnel) return
        return send.call(this, data)
      }
      ;(window as { tunnel?: boolean }).tunnel = true
    })
    await typeLine(page, 'n=$((n+1)); echo "ran $n;"')
    await w.restartRelay()
    await page.evaluate(() => ((window as { tunnel?: boolean }).tunnel = false))
    await page.getByText('Your last input may not have arrived').waitFor()
    await shot(page, 'terminal-uncertain-light')
    await eventually(async () => (await page.locator('.status').getAttribute('hidden')) !== null)
    await typeLine(page, 'echo "total $n;"')
    await sees(page, 'total 0;')
    void b
  }
)

test(
  'pairing scrubs the secret, keeps keys that cannot be read, and survives a restart',
  { skip },
  async (t) => {
    const w = await world(t)
    const [a] = w.hosts
    const first = await w.phone()
    const { secret } = await w.pair(first.page, async (r) => {
      const s = await w.snapshot(r)
      await deliver(a.guest, a.target, s)
      return s
    })
    assert.equal(first.page.url(), w.site.origin + '/')
    await first.page.goBack().catch(() => {})
    assert.ok(!first.page.url().includes('#'))
    await first.page.goto(w.site.origin)
    const inside = () =>
      first.page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('nodia')
          r.onsuccess = () => resolve(r.result)
        })
        const all = await new Promise<unknown[]>((resolve) => {
          const r = db.transaction('records').objectStore('records').getAll()
          r.onsuccess = () => resolve(r.result)
        })
        db.close()
        const keys = all.find((v) => (v as { sign?: unknown }).sign) as {
          sign: CryptoKeyPair
          seal: CryptoKeyPair
        }
        const readable = await Promise.all(
          [keys.sign, keys.seal].map((k) =>
            crypto.subtle.exportKey('pkcs8', k.privateKey).then(
              () => true,
              () => false
            )
          )
        )
        const cached: string[] = []
        for (const name of await caches.keys())
          for (const request of await (await caches.open(name)).keys())
            cached.push(new URL(request.url).pathname)
        return {
          readable,
          stored: JSON.stringify(all) + JSON.stringify({ ...localStorage }) + document.cookie,
          cached
        }
      })
    const found = await inside()
    assert.deepEqual(found.readable, [false, false])
    assert.ok(
      !found.stored.includes(secret) &&
        !found.stored.includes('checkout-api') &&
        !found.stored.includes(a.target.workspace)
    )
    assert.ok(
      found.cached.length > 5 &&
        found.cached.every(
          (p) => p === '/' || /^\/(app|style|part|icon)[-.]/.test(p) || p === '/config.json'
        )
    )
    await first.page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    // What a phone stored before direct addresses existed still opens, and is rewritten once.
    const record = (old: boolean) =>
      first.page.evaluate(async (old) => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('nodia')
          r.onsuccess = () => resolve(r.result)
        })
        const store = db.transaction('records', 'readwrite').objectStore('records')
        const stored = await new Promise<Record<string, unknown>>((resolve) => {
          const r = store.get('paired')
          r.onsuccess = () => resolve(r.result)
        })
        const { v: _v, ...rest } = stored
        if (old) store.put({ ...rest, relay: 'https://relay.example/' }, 'paired')
        db.close()
        return Object.keys(stored).sort()
      }, old)
    assert.deepEqual(await record(true), ['name', 'network', 'owner', 'pairedAt', 'v'])
    await first.page.reload()
    await first.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
    assert.deepEqual(await record(false), ['name', 'network', 'owner', 'pairedAt', 'v'])
    // A stranger's invitation for this same app, opened by mistake, changes nothing by itself.
    const stranger = await actor()
    await first.page.goto(
      invitationLink(w.site.origin, {
        v: 1,
        meet: w.url,
        mailbox: await mailboxForSecret(secret),
        owner: stranger.me.key,
        secret,
        expiresAt: Date.now() + 60_000
      })
    )
    await first.page.reload()
    await first.page.goto(w.site.origin)
    await first.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
    await first.context.close()

    // No network at all: the app itself and the dated list still open.
    w.site.offline(true)
    await w.relay().close()
    const dark = await w.phone(true)
    await dark.page.goto(w.site.origin)
    await dark.page.getByText(/Nothing answered\. This list is from/).waitFor()
    await dark.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
    assert.equal(
      await dark.page.getByRole('button', { name: 'Open checkout-api' }).isDisabled(),
      true
    )
    await shot(dark.page, 'list-offline-dark')
  }
)

test(
  'stale, forked and foreign directories never replace a good one, and the list explains itself',
  { skip },
  async (t) => {
    const w = await world(t)
    const [a] = w.hosts
    const { page } = await w.phone()
    await w.pair(page, async () => w.snapshot(5))
    // A runtime that is behind.
    await deliver(
      a.guest,
      a.target,
      await w.snapshot(4, w.hosts, { change: (r) => ({ ...r, label: 'old-name' }) })
    )
    const refresh = () => page.getByRole('button', { name: 'Refresh' }).click()
    await page.getByText('Up to date').waitFor()
    assert.equal(await page.getByText('old-name').count(), 0)
    // A second truth for a revision the phone already has.
    await w.run(a, 'stop')
    await a.guest.run(`rm "$HOME/.nodia-runtime/${a.target.workspace}/directory.json"`)
    await deliver(
      a.guest,
      a.target,
      await w.snapshot(6, w.hosts, { change: (r) => ({ ...r, label: 'six' }) })
    )
    await eventually(async () => {
      await refresh().catch(() => {})
      return page.getByRole('heading', { name: 'six' }).count()
    })
    await w.run(a, 'stop')
    await a.guest.run(`rm "$HOME/.nodia-runtime/${a.target.workspace}/directory.json"`)
    await deliver(
      a.guest,
      a.target,
      await w.snapshot(7, w.hosts, {
        scopes: ['inventory'],
        change: (r) => ({ ...r, label: 'read-only' })
      })
    )
    await eventually(async () => {
      await refresh().catch(() => {})
      return page.getByRole('heading', { name: 'read-only' }).count()
    })
    await page.getByText('This phone can see the list only.').waitFor()
    assert.equal(await page.getByRole('button', { name: /^Open/ }).count(), 0)
  }
)

test('hostile terminal output stays inside the terminal', { skip }, async (t) => {
  const w = await world(t)
  const [a] = w.hosts
  const { page, context, problems } = await w.phone()
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: w.site.origin })
  await w.pair(page, async (r) => {
    const s = await w.snapshot(r, w.hosts, {
      change: (row) => ({ ...row, label: '<img src=x onerror=alert(1)>' })
    })
    await deliver(a.guest, a.target, s)
    return s
  })
  await page.evaluate(() => navigator.clipboard.writeText('mine'))
  await page.getByRole('button', { name: /^Open/ }).click()
  await page.getByRole('button', { name: 'Shell' }).click()
  await sees(page, '$')
  await typeLine(
    page,
    `printf '\\033]52;c;ZXZpbA==\\007\\033]0;Renamed\\007\\033]8;;https://evil.example\\033\\\\link\\033]8;;\\033\\\\ <b>bold</b> <script>alert(2)</script> done\\n'`
  )
  await sees(page, /<b>bold<\/b> <script>alert\(2\)<\/script> done/)
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'mine')
  assert.equal(await page.title(), 'Nodia')
  assert.equal(await page.locator('.screen a, .screen b, .screen script, .bar img').count(), 0)
  assert.deepEqual(problems, [])
})

test(
  'a paused workspace starts only after a confirmation, once, even across a reload',
  { skip },
  async (t) => {
    const w = await world(t)
    const [a] = w.hosts
    const service = await actor()
    const calls: string[] = []
    const operations = new Map<string, OperationView>()
    let state: OperationView['state'] = 'pending'
    const link = await connectRelay({
      url: w.url,
      identity: service.me,
      ticket: await (async () => (await w.net.routes(service.me.key, 'authority'))[0].ticket)(),
      incoming: (pipe) =>
        void accept<'authority'>(pipe, service.me, () => ({
          welcome: { software: 'test' },
          callers: () => ['inventory', 'wake'],
          handlers: {
            status: (target) => {
              calls.push('status')
              return {
                ...target,
                observed: { value: 'paused', source: 'provider', at: Date.now() },
                canWake: true,
                hourlyUsd: 0.333,
                maxLeaseMs: 4 * 3_600_000
              }
            },
            wake: ({ operation, consent: _consent, ...target }) => {
              calls.push('wake ' + operation)
              const view: OperationView = {
                operation,
                ...target,
                state,
                mayBeBilling: true,
                deadline: Date.now() + 900_000,
                updatedAt: Date.now()
              }
              operations.set(operation, view)
              return view
            },
            operation: ({ operation }) => {
              calls.push('operation ' + operation)
              return { ...operations.get(operation)!, state }
            }
          }
        })).catch(() => {})
    })
    t.after(() => link.close())
    const authority = {
      key: service.me.key,
      seal: service.seal,
      bindings: [] as Payloads['authority']['bindings']
    }
    const sleeping = (revision: number) =>
      w.snapshot(revision, w.hosts, {
        scopes: ['inventory', 'attach', 'wake'],
        authority,
        change: (r) => ({
          ...r,
          observed: { ...r.observed, value: 'paused' },
          capabilities: { ...r.capabilities, wake: true }
        })
      })
    const { page } = await w.phone()
    await w.pair(page, sleeping)
    await page.getByText("Can't reach it right now").waitFor()
    for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Refresh' }).click()
    await page.reload()
    await page.getByRole('button', { name: 'Start checkout-api' }).click()
    await page.getByText('$0.333 an hour while it runs').waitFor()
    await shot(page, 'start-confirm-light')
    assert.deepEqual(
      calls.filter((c) => c.startsWith('wake')),
      []
    )
    await page.getByRole('button', { name: 'Start and pay for it' }).click()
    await page.getByText('This may still be costing money.').waitFor()
    await shot(page, 'start-pending-light')
    await page.reload()
    await page.getByRole('button', { name: 'Start checkout-api' }).click()
    await page.getByText('Starting…').waitFor()
    assert.equal(calls.filter((c) => c.startsWith('wake')).length, 1)
    // The service says it is ready before the workspace answers this phone. Open has to wait.
    state = 'attach_ready'
    await page.getByText('Ready.').waitFor()
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal(await page.getByRole('button', { name: 'Open' }).count(), 0)
    await deliver(a.guest, a.target, await sleeping(1))
    await page.getByRole('button', { name: 'Open' }).click()
    await page.getByText('Nothing is running here yet.').waitFor()
    await shot(page, 'workspace-light')
    assert.equal(calls.filter((c) => c.startsWith('wake')).length, 1)
    void hex(random(1))
  }
)

test('a real owner and a real phone: typed code, then the workspace', { skip }, async (t) => {
  const site = await serveApp({ relay: null })
  t.after(site.close)
  const relay = await startRelay({ origins: [site.origin] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  site.config.relay = url
  const pc = computer(url, site.origin + '/')
  t.after(() => pc.close())
  await pc.up('storefront', 'one')
  const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
  const profile = join(scratch(), 'profile')
  t.after(() => sweep(join(profile, '..')))
  const { page, context } = await openPhone(profile)
  t.after(() => context.close())
  await page.goto(site.origin)
  await page.getByRole('heading', { name: 'Connect this phone' }).waitFor()
  await shot(page, 'welcome-light')
  await page.getByRole('button', { name: 'Enter a code instead' }).click()
  await page.getByLabel('Code').fill(invited.code!.toLowerCase().replace('-', ' '))
  await shot(page, 'code-light')
  await page.getByRole('button', { name: 'Connect' }).click()
  await page.waitForFunction(() =>
    /\d{3} \d{3}/.test(document.querySelector('.digits')?.textContent ?? '')
  )
  await shot(page, 'digits-light')
  const digits = (await page.textContent('.digits'))!.replace(' ', '')
  const status = await pc.rpc({ method: 'access.pair.status', invitation: invited.invitation })
  assert.equal(status.candidate?.verification, digits)
  await pc.rpc({
    method: 'access.pair.approve',
    invitation: invited.invitation,
    verification: digits,
    scopes: ['inventory', 'attach'],
    acceptShellAccess: true
  })
  await page.getByRole('heading', { name: 'storefront' }).waitFor()
  await page.getByRole('button', { name: 'Open storefront' }).click()
  await page.getByRole('button', { name: 'Shell' }).click()
  await sees(page, '$')
  await typeLine(page, 'cat a && pwd')
  await sees(page, /hi\s/)
  // Removed on the computer: the open terminal ends and says why.
  const [{ device }] = await pc.rpc({ method: 'access.devices.list' })
  await pc.rpc({ method: 'access.devices.revoke', device })
  // The relay turns the phone away before any workspace has proven its key, so the app can only say
  // what that suggests. It keeps what it has stored, and says how to connect again.
  await page.getByText(/refused this phone/).waitFor()
  await page.getByRole('button', { name: 'Connect again' }).waitFor()
  await shot(page, 'revoked-light')

  // Connecting again asks with keys the owner has never seen. The old ones stay refused for weeks.
  await page.getByRole('button', { name: 'Connect again' }).click()
  const again = await pc.rpc({ method: 'access.pair.start', include: 'all' })
  await page.getByRole('button', { name: 'Enter a code instead' }).click()
  await page.getByLabel('Code').fill(again.code!)
  await page.getByRole('button', { name: 'Connect' }).click()
  await page.waitForFunction(() =>
    /\d{3} \d{3}/.test(document.querySelector('.digits')?.textContent ?? '')
  )
  const shown = (await page.textContent('.digits'))!.replace(' ', '')
  const waiting = await pc.rpc({ method: 'access.pair.status', invitation: again.invitation })
  assert.equal(waiting.candidate?.verification, shown)
  // Nothing is approved yet, so what is stored is still the old pairing, whole. Another tab opens it.
  const other = await context.newPage()
  await other.goto(site.origin)
  await other.getByRole('heading', { name: 'storefront' }).waitFor()
  await other.close()
  const approved = await pc.rpc({
    method: 'access.pair.approve',
    invitation: again.invitation,
    verification: shown,
    scopes: ['inventory', 'attach'],
    acceptShellAccess: true
  })
  assert.notEqual(approved.device, device)
  await page.getByRole('heading', { name: 'storefront' }).waitFor()
  // The workspace lets the new keys in once it has stored the list that names them.
  await eventually(async () => (await pc.rpc({ method: 'access.list' })).replication.pending === 0)
  await page.getByRole('button', { name: 'Open storefront' }).click()
  await page.getByRole('button', { name: 'Shell', exact: true }).click()
  await sees(page, '$')
  await typeLine(page, 'echo "again $((6*7))"')
  await sees(page, 'again 42')
})

// Direct addresses ---------------------------------------------------------------------------------

type Direct = Host & { url: string }
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}
// Something that answers at an address and is not what the directory says is there. It speaks the
// relay's language, holds a key of its own that no directory names, and says whatever a test tells
// it to. Nothing it has is signed by the owner, except a copy that a test hands it.
async function impostor(t: TestContext, port?: number) {
  const who = await actor()
  const say: {
    hello?: string
    peers?: string[]
    open?: string
    greet?: FaultCode
    snapshot?: Snapshot
    slowMs?: number
  } = {}
  const seen = { connections: 0, greeted: 0, fetched: 0 }
  const server = await eventually(async () => {
    const listening = new WebSocketServer({ host: '127.0.0.1', port: port ?? 0 })
    await Promise.race([
      once(listening, 'listening'),
      once(listening, 'error').then(() => Promise.reject(new Error('Port in use')))
    ])
    return listening
  })
  t.after(() => {
    for (const socket of server.clients) socket.terminate()
    server.close()
  })
  server.on('connection', (socket) => {
    seen.connections++
    const tell = (message: FromRelay) => socket.send(JSON.stringify(message))
    let pipe: Pipe | undefined
    tell({ t: 'challenge', nonce: newNonce() })
    socket.on('message', (data, binary) => {
      if (binary)
        return pipe?.receive(unpack(new Uint8Array(data as Buffer)).bytes.slice() as Bytes)
      const message = JSON.parse(data.toString()) as { t: string; ref: number }
      if (message.t === 'hello')
        return say.hello
          ? tell({ t: 'refused', reason: say.hello })
          : tell({ t: 'welcome', expiresAt: Date.now() + 60_000 })
      if (message.t === 'list')
        return tell({
          t: 'peers',
          ref: message.ref,
          peers: (say.peers ?? [who.me.key]).map((peer) => ({ peer, role: 'node' as const }))
        })
      if (message.t !== 'open') return
      if (say.open) return tell({ t: 'refused', ref: message.ref, reason: say.open })
      pipe = new Pipe({ send: (bytes) => socket.send(pack(1, bytes)), close: () => {} })
      tell({ t: 'opened', ref: message.ref, circuit: 1 })
      void accept<'runtime'>(pipe, who.me, () => {
        seen.greeted++
        if (say.greet) throw new AccessFault(say.greet)
        return {
          welcome: { software: 'impostor' },
          callers: () => ['inventory'],
          handlers: {
            'directory.fetch': async () => {
              seen.fetched++
              await new Promise((resolve) => setTimeout(resolve, say.slowMs ?? 0))
              return { snapshot: say.snapshot }
            }
          } as unknown as Handlers<'runtime'>
        }
      }).catch(() => {})
    })
  })
  const address = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${address.port}/`, say, seen }
}
// Workspaces that each answer at an address of their own, as behind a public address or Tailscale
// Serve, and an app served the way GitHub Pages serves it. Nothing in the directory names a relay
// unless a test puts one there.
async function directWorld(t: TestContext, labels: string[]) {
  bundle()
  const site = await serveApp({ relay: null }, { pages: true })
  t.after(site.close)
  const net = await network([])
  const hosts: Direct[] = []
  // `slowMs` puts the workspace behind something that takes that long to let a connection through.
  async function create(label: string, slowMs?: number) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home, { PS1: '$ ' })
    const target = targetOf(hosts.length + 1)
    const port = await freePort()
    let url = `http://127.0.0.1:${port}/`
    if (slowMs) {
      const open = new Set<Socket>()
      const front = createServer((socket) => {
        const far = dial(port, '127.0.0.1')
        for (const end of [socket, far]) {
          open.add(end)
          end.on('error', () => {})
          end.on('close', () => (socket.destroy(), far.destroy()))
        }
        setTimeout(() => (socket.pipe(far), far.pipe(socket)), slowMs)
      }).listen(0, '127.0.0.1')
      await once(front, 'listening')
      t.after(() => {
        for (const end of open) end.destroy()
        front.close()
      })
      url = `http://127.0.0.1:${(front.address() as AddressInfo).port}/`
    }
    const { node, seal } = await install(guest, {
      network: net.id,
      owner: net.owner.me.key,
      target,
      direct: { listen: { host: '127.0.0.1', port }, url, origins: [site.origin + '/'] }
    })
    const host: Direct = { target, me: { key: node }, seal, home, guest, label, url }
    hosts.push(host)
    return host
  }
  for (const label of labels) await create(label)
  const profile = join(scratch(), 'profile')
  t.after(() => sweep(join(profile, '..')))
  let device: Actor | undefined
  // A route that the owner made after this one, with a key of its own.
  const later = await actor()
  // Every route is a ticket alone, unless `relay` names one, and every row carries the address of its
  // own workspace. `removed` takes the phone out again: with `refuse` every workspace's own server
  // also learns to turn it away, with `say` only the workspace itself knows. `rerouted` puts the
  // later route first in the phone's copy, which is what no workspace has heard of yet. `also` keeps
  // phones that were paired before as members beside the newest one.
  async function snapshot(
    revision: number,
    extra: {
      home?: string
      rows?: Row[]
      relay?: string
      removed?: 'refuse' | 'say'
      rerouted?: boolean
      change?: (row: Row) => Row
      also?: Actor[]
    } = {}
  ) {
    const issuedAt = Date.now()
    const until = issuedAt + day
    const common = { network: net.id, epoch: 1, revision, issuedAt }
    const scopes: Scope[] = ['inventory', 'attach']
    const rows = [
      ...hosts.map(
        (host): Row => ({
          ...host.target,
          label: host.label,
          provider: 'luxor',
          origin: 'cli',
          node: host.me.key,
          direct: [host.url],
          observed: { value: 'running', source: 'provider', at: issuedAt - 3 * 3_600_000 },
          capabilities: { attach: true, wake: false, idle: 'provider-deadline' }
        })
      ),
      ...(extra.rows ?? [])
    ].map(extra.change ?? ((row) => row))
    const members = extra.removed || !device ? [] : [device, ...(extra.also ?? [])]
    const audience: Parameters<typeof createSnapshot>[2] = []
    for (const member of members)
      audience.push({
        to: member.me.key,
        seal: member.seal,
        payload: {
          kind: 'device',
          ...common,
          complete: true,
          scopes,
          until,
          rows,
          tombstones: [],
          routes: [
            ...(extra.rerouted
              ? [
                  {
                    ticket: await sign(
                      'route-ticket',
                      {
                        route: await routeId(later.me.key),
                        peer: member.me.key,
                        role: 'device' as const,
                        issuedAt,
                        expiresAt: until
                      },
                      later.me
                    )
                  }
                ]
              : []),
            {
              ticket: await net.ticket(member.me.key, 'device'),
              ...(extra.relay ? { relay: extra.relay } : {})
            }
          ],
          ...(extra.home ? { home: extra.home } : {})
        }
      })
    for (const host of hosts)
      audience.push({
        to: host.me.key,
        seal: host.seal,
        payload: {
          kind: 'node',
          ...common,
          target: host.target,
          routes: [
            {
              ticket: await net.ticket(host.me.key, 'node'),
              ...(extra.removed === 'refuse'
                ? { denials: await net.denials(revision, [device!.me.key]) }
                : {})
            }
          ],
          siblings: []
        }
      })
    return createSnapshot(
      net.owner.me,
      {
        ...common,
        expiresAt: until,
        devices: members.map((member) => ({ key: member.me.key, scopes, until })),
        nodes: hosts.map((host) => host.me.key),
        revoked: extra.removed ? [device!.me.key] : []
      },
      audience
    )
  }
  // A workspace's own server cannot hold the pairing mailbox yet. Until it can, the two meet at a
  // server that exists for these few seconds only.
  async function pair(page: Page, first: () => Promise<Snapshot>) {
    const meet = await startRelay({ origins: [site.origin] })
    try {
      const at = { app: site.origin, meet: `http://127.0.0.1:${meet.port}/`, net }
      return await pairAt(page, at, (paired) => {
        device = paired
        return first()
      })
    } finally {
      await meet.close()
    }
  }
  async function phone() {
    const p = await openPhone(profile)
    t.after(() => p.context.close().catch(() => {}))
    return p
  }
  const stop = (host: Host) =>
    host.guest.run(
      `node "$HOME/.nodia-runtime/${host.target.workspace}/runtime.cjs" stop ${host.target.workspace}`
    )
  const member = () => device!
  const reader = () => device!.me.key
  return { site, net, hosts, create, snapshot, pair, phone, stop, member, reader }
}
// An address where something takes every connection and never says a word.
async function silence(t: TestContext) {
  const held = new Set<Socket>()
  const server = createServer((socket) => {
    held.add(socket)
    socket.on('error', () => {})
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of held) socket.destroy()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}
const line = (page: Page, label: string) => page.locator('li', { hasText: label }).innerText()
const ws = (url: string) => url.replace('http', 'ws')
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const refresh = (page: Page) => page.getByRole('button', { name: 'Refresh' }).click()

// Each has a world of its own, so they may run side by side.
describe('without a relay', { concurrency: 4 }, () => {
  // The two that take longest come first, so that the others fit beside them.
  test('hiding the app or leaving the list ends every check at once', { skip }, async (t) => {
    const w = await directWorld(t, [])
    // Two dozen workspaces that take a connection and say nothing for a second, then drop it.
    const asked: { row: number; at: number }[] = []
    const rows: Row[] = []
    for (let row = 0; row < 24; row++) {
      const server = createServer((socket) => {
        asked.push({ row, at: Date.now() })
        socket.on('error', () => {})
        setTimeout(() => socket.destroy(), 1000)
      }).listen(0, '127.0.0.1')
      await once(server, 'listening')
      t.after(() => server.close())
      rows.push({
        ...targetOf(100 + row),
        label: `sleeper-${String(row).padStart(2, '0')}`,
        provider: 'luxor',
        origin: 'cli',
        node: (await actor()).me.key,
        direct: [`http://127.0.0.1:${(server.address() as AddressInfo).port}/`],
        observed: { value: 'paused', source: 'provider', at: Date.now() - 3_600_000 },
        capabilities: { attach: true, wake: false, idle: 'provider-deadline' }
      })
    }
    const { page } = await w.phone()
    await w.pair(page, () => w.snapshot(1, { rows }))
    const scrollThrough = async () => {
      for (let step = 1; step <= 6; step++) {
        await page.evaluate((part) => scrollTo(0, (document.body.scrollHeight * part) / 6), step)
        await settle(220)
      }
    }
    // Nothing new starts once the checks have been called off, however many rows were waiting.
    const quiet = async () => {
      await settle(300)
      const before = asked.length
      await settle(1500)
      assert.equal(asked.length, before)
    }
    await scrollThrough()
    // The rows at the bottom are on screen now. They are asked before those that were scrolled past:
    // in the order of scrolling, all eleven in the middle would come before the last one.
    const last = await eventually(() => asked.find((ask) => ask.row === 23))
    const middle = new Set(
      asked.filter((ask) => ask.row > 7 && ask.row < 19 && ask.at < last.at).map((ask) => ask.row)
    )
    assert.ok(middle.size < 11, `${middle.size} rows in the middle were asked first`)

    await page.getByRole('button', { name: 'Settings' }).click()
    // Coming back to the app does not start anything either while another screen is showing.
    await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')))
    await quiet()
    await page.getByRole('button', { name: 'Back' }).click()
    const returned = asked.length
    await eventually(() => asked.length > returned)
    await scrollThrough()
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
      // Nor does the network coming back while nobody is looking.
      dispatchEvent(new Event('online'))
    })
    await quiet()
  })

  test(
    'a phone pairs, comes back later and opens a workspace at its own address',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api', 'billing-worker'])
      const [a, b] = w.hosts
      const first = await w.phone()
      // No relay is named, so there is no code to type. The link is the way in without a camera.
      await first.page.goto(w.site.origin)
      await first.page.getByText(/camera app/).waitFor()
      assert.equal(
        await first.page.getByRole('button', { name: 'Enter a code instead' }).count(),
        0
      )
      await shotBoth(first.page, 'welcome-direct')
      // Nor does a camera that cannot be used lead to a code form. It leads back to the link.
      await first.page.getByRole('button', { name: 'Scan the code' }).click()
      await first.page.getByRole('alert').waitFor()
      await first.page.getByText(/camera app/).waitFor()
      assert.equal(await first.page.getByLabel('Code').count(), 0)
      await shotBoth(first.page, 'welcome-no-camera')
      await w.pair(first.page, async () => {
        const one = await w.snapshot(1, { home: a.url })
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      await first.page.getByRole('heading', { name: 'billing-worker' }).waitFor()
      // The link arrived while the app was already open, and its secret is gone from the address too.
      assert.equal(first.page.url(), w.site.origin + '/')
      await first.context.close()

      // The server they met at is closed. From here on only the two workspaces listen anywhere.
      const again = await w.phone()
      await again.page.goto(w.site.origin)
      for (const { label } of w.hosts)
        await eventually(async () => /Online/.test(await line(again.page, label)))
      await again.page.getByText('Up to date').waitFor()
      await shotBoth(again.page, 'list-direct')

      // New answers change the rows that are there. The focus stays, and so does what a finger is on.
      await again.page.evaluate(() => {
        const open = document.querySelector<HTMLElement>('[aria-label="Open billing-worker"]')!
        const state = open.closest('li')!.querySelector('.state')!
        const kept = { open, row: open.closest('li')!, said: [state.textContent] }
        new MutationObserver(() => kept.said.push(state.textContent)).observe(state, {
          childList: true,
          characterData: true,
          subtree: true
        })
        open.focus()
        Object.assign(window, { kept })
        // As when the phone is picked up again: everything is asked afresh.
        document.dispatchEvent(new Event('visibilitychange'))
      })
      type Kept = { open: HTMLElement; row: HTMLElement; said: (string | null)[] }
      await again.page.waitForFunction(() => {
        const said = (window as unknown as { kept: Kept }).kept.said.join()
        return said.includes('Checking') && said.endsWith('Online')
      })
      assert.deepEqual(
        await again.page.evaluate(() => {
          const { open, row } = (window as unknown as { kept: Kept }).kept
          return [open.isConnected, row.isConnected, document.activeElement === open]
        }),
        [true, true, true]
      )

      await again.page.getByRole('button', { name: 'Open billing-worker' }).click()
      await again.page.getByRole('button', { name: 'Shell' }).click()
      await sees(again.page, '$')
      await typeLine(again.page, 'echo "direct $((6*7))"')
      await sees(again.page, 'direct 42')
      assert.deepEqual(again.problems, [])
      const allowed = [w.site.origin + '/', ...w.hosts.flatMap((h) => [h.url, ws(h.url)])]
      assert.deepEqual(
        again.requests.filter((r) => !allowed.some((address) => r.startsWith(address))),
        []
      )
      assert.ok(again.requests.includes(ws(b.url) + 'v1/connect'))
      assert.ok(again.requests.every((r) => !r.includes('#') && !r.includes('?')))
    }
  )

  test(
    'one workspace gone and one silent: the third answers at once, and names one created meanwhile',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api', 'billing-worker', 'storefront'])
      const [gone, silent, alive] = w.hosts
      // A machine in somebody's private network, which this phone is not connected to.
      const private_: Row = {
        ...targetOf(9),
        label: 'build-box',
        provider: 'ssh',
        origin: 'cli',
        node: (await actor()).me.key,
        direct: ['https://build-box.tail0a1b2c.ts.net/'],
        observed: { value: 'running', source: 'registry', at: Date.now() - 3_600_000 },
        capabilities: { attach: true, wake: false, idle: 'none' }
      }
      const first = await w.phone()
      await w.pair(first.page, async () => {
        const one = await w.snapshot(1, { rows: [private_] })
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      await first.context.close()

      // While the phone is closed: one stops for good, one accepts connections and never says a word,
      // and a new workspace is created. Only the third still answers.
      await w.stop(gone)
      await w.stop(silent)
      const held: Socket[] = []
      let askedAt = 0
      const hole = await eventually(async () => {
        const server = createServer((socket) => {
          askedAt ||= Date.now()
          held.push(socket)
          socket.on('error', () => {})
        })
        server.listen(Number(new URL(silent.url).port), '127.0.0.1')
        await once(server, 'listening')
        return server
      })
      t.after(() => {
        for (const socket of held) socket.destroy()
        hole.close()
      })
      const created = await w.create('reports')
      const two = await w.snapshot(2, { rows: [private_] })
      for (const host of [alive, created]) await deliver(host.guest, host.target, two)

      const again = await w.phone()
      await again.page.goto(w.site.origin)
      await again.page.getByRole('heading', { name: 'reports' }).waitFor()
      const shownAt = Date.now()
      // The silent one had been asked and nobody had given up on it yet. It held nothing up.
      await eventually(() => askedAt)
      assert.ok(shownAt - askedAt < 4000, `shown ${shownAt - askedAt} ms after asking`)
      assert.ok(held.some((socket) => !socket.destroyed))
      await eventually(async () =>
        /Can't reach it right now/.test(await line(again.page, 'checkout'))
      )
      await eventually(async () => /Online/.test(await line(again.page, 'reports')))
      // Nodia cannot know whether Tailscale is running. It only says what to check.
      await eventually(async () =>
        /Check that Tailscale is on/.test(await line(again.page, 'build'))
      )
      await shotBoth(again.page, 'list-partial', true)

      await again.page.getByRole('button', { name: 'Open reports' }).click()
      await again.page.getByRole('button', { name: 'Shell' }).click()
      await sees(again.page, '$')
      await typeLine(again.page, 'echo "new $((6*7))"')
      await sees(again.page, 'new 42')
      for (let i = 0; i < 2; i++) await again.page.getByRole('button', { name: 'Back' }).click()
      // Waiting for the silent one ends too, and it is the only row that waited.
      await eventually(async () =>
        /Can't reach it right now/.test(await line(again.page, 'billing'))
      )
      assert.deepEqual(again.problems, [])
    }
  )

  test(
    'only a workspace that has proven its key can say that the phone was removed',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api', 'billing-worker'])
      const [a, b] = w.hosts
      // What the owner's well-known address points at is not one of the owner's workspaces any more.
      const stranger = await impostor(t)
      // The first workspace has two addresses, and a stranger holds one of them: it lists the
      // workspace as present and turns the phone away as soon as it asks for it.
      const second = await impostor(t)
      second.say.peers = [a.me.key]
      second.say.open = 'revoked'
      const change = (row: Row): Row =>
        row.node === a.me.key ? { ...row, direct: [second.url, a.url] } : row
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1, { home: stranger.url, change })
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      const before = w.reader()
      // Another stranger has taken the only address of the second workspace.
      await w.stop(b)
      const squatter = await impostor(t, Number(new URL(b.url).port))
      squatter.say.peers = [b.me.key]
      squatter.say.open = 'revoked'
      const created = await w.create('reports')
      const two = await w.snapshot(2, { home: stranger.url, change })
      for (const host of [a, created]) await deliver(host.guest, host.target, two)
      await refresh(page)
      await page.getByRole('heading', { name: 'reports' }).waitFor()
      // One address that works is enough for the first workspace.
      await eventually(async () => /Online/.test(await line(page, 'checkout-api')))
      await settle(400)
      assert.match(await line(page, 'checkout-api'), /Online/)

      // The stranger hands out another list under the number of the one the phone has. Both carry
      // the owner's signature, so neither can be believed, and the app says so until that stops.
      stranger.say.snapshot = forReader(await w.snapshot(2, { home: a.url }), w.reader())
      await refresh(page)
      await page.getByText('This list cannot be trusted').waitFor()
      stranger.say.snapshot = undefined
      await refresh(page)
      await eventually(async () => !(await page.getByText('This list cannot be trusted').count()))

      // Now it proves a key that no list names and says that this phone was removed. Nothing follows
      // from that: a real workspace answered, and every other one can still be opened.
      stranger.say.greet = 'revoked'
      let greeted = stranger.seen.greeted
      await refresh(page)
      await eventually(() => stranger.seen.greeted > greeted)
      await eventually(async () => /refused this phone/.test(await line(page, 'billing-worker')))
      await settle(400)
      assert.equal(await page.getByText('This phone was removed').count(), 0)
      assert.equal(await page.getByText('This phone may have been removed').count(), 0)
      assert.equal(await page.getByRole('button', { name: 'Open checkout-api' }).isEnabled(), true)
      await shotBoth(page, 'list-refused-row', true)

      // A workspace of the owner's, named in the signed list, says the same. That is a fact.
      const three = await w.snapshot(3, { removed: 'say' })
      await deliver(a.guest, a.target, three)
      await refresh(page)
      await page.getByText('This phone was removed').waitFor()
      assert.equal(await page.getByRole('button', { name: /^Open/ }).count(), 0)
      // It stays one when nobody is left to repeat it, and when the app is opened again.
      for (const host of [a, created]) await w.stop(host)
      greeted = stranger.seen.greeted
      await refresh(page)
      await eventually(() => stranger.seen.greeted > greeted)
      await settle(400)
      assert.equal(await page.getByText('This phone was removed').count(), 1)
      await page.reload()
      await page.getByText('This phone was removed').waitFor()

      // The phone is connected again, with keys the owner has not seen. Nothing of the removal is
      // left from that moment on, although one place asked takes its time to say nothing.
      const sleeper: Row = {
        ...targetOf(9),
        label: 'sleeper',
        provider: 'luxor',
        origin: 'cli',
        node: (await actor()).me.key,
        direct: [await silence(t)],
        observed: { value: 'paused', source: 'provider', at: Date.now() - 3_600_000 },
        capabilities: { attach: true, wake: false, idle: 'provider-deadline' }
      }
      await w.pair(page, async () => {
        const four = await w.snapshot(4, { change, rows: [sleeper] })
        await deliver(a.guest, a.target, four)
        return four
      })
      assert.notEqual(w.reader(), before)
      await page.getByRole('button', { name: 'Open checkout-api' }).waitFor({ timeout: 3000 })
      assert.equal(await page.getByText('This phone was removed').count(), 0)
    }
  )

  test(
    "a stranger at the owner's home address can neither vouch for the list nor bring back an older one",
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api'])
      const [a] = w.hosts
      const stranger = await impostor(t)
      const { page } = await w.phone()
      let old: Snapshot | undefined
      await w.pair(page, async () => {
        old = await w.snapshot(1, { home: stranger.url })
        await deliver(a.guest, a.target, old)
        return old
      })
      const created = await w.create('reports')
      const two = await w.snapshot(2, { home: stranger.url })
      for (const host of [a, created]) await deliver(host.guest, host.target, two)
      await refresh(page)
      await page.getByRole('heading', { name: 'reports' }).waitFor()

      // Every workspace stops. Only the stranger still answers, with a key that no list names, and
      // says that it knows nothing newer. That is not an answer about this list.
      for (const host of w.hosts) await w.stop(host)
      let fetched = stranger.seen.fetched
      await refresh(page)
      await eventually(() => stranger.seen.fetched > fetched)
      await page.getByText(/Nothing answered/).waitFor()

      // Then it hands out the older list. It carries the owner's signature, and nobody else answers
      // who could put things right afterwards. The list stays as it was, and is still unanswered.
      stranger.say.snapshot = forReader(old!, w.reader())
      fetched = stranger.seen.fetched
      await refresh(page)
      await eventually(() => stranger.seen.fetched > fetched)
      await page.getByText(/Nothing answered/).waitFor()
      assert.equal(await page.getByRole('heading', { name: 'reports' }).count(), 1)
    }
  )

  test(
    'a phone that was removed is told so as a hint, keeps what it stored and goes on asking',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api', 'billing-worker'])
      const [a] = w.hosts
      // What answers at the owner's well-known address proves a key that no list names, and takes
      // longer to say that it knows nothing newer than the workspaces take to refuse.
      const stranger = await impostor(t)
      stranger.say.slowMs = 500
      const { page } = await w.phone()
      // The phone's list is newer than what the workspaces hold, and names a newer route first.
      // They refuse the ticket for that one, and let the phone in with the older one it also has.
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return w.snapshot(2, { rerouted: true, home: stranger.url })
      })
      await page.getByRole('button', { name: 'Open checkout-api' }).click()
      await page.getByRole('button', { name: 'Shell' }).click()
      await sees(page, '$')
      // Removed on the computer. Each workspace's own server now turns the phone away at the door,
      // before the workspace behind it has said or proven anything.
      const three = await w.snapshot(3, { removed: 'refuse' })
      for (const host of w.hosts) await deliver(host.guest, host.target, three)
      await page
        .locator('.status')
        .getByText(/refused this phone/)
        .waitFor()
      await page.locator('.status').getByRole('button', { name: 'Connect again' }).waitFor()
      await shotBoth(page, 'terminal-refused')
      for (let i = 0; i < 2; i++) await page.getByRole('button', { name: 'Back' }).click()
      await refresh(page)
      await page.getByText('This phone may have been removed').waitFor()
      for (const { label } of w.hosts)
        await eventually(async () => /refused this phone/.test(await line(page, label)))
      await shotBoth(page, 'list-refused', true)
      // Nobody has proven it, so nothing is thrown away. A stranger who fakes this costs a sentence.
      await page.reload()
      await page.getByRole('heading', { name: 'checkout-api' }).waitFor()
      await page.getByText('This phone may have been removed').waitFor()
      void a
    }
  )

  test(
    'a second tab neither loses a pairing that is being replaced nor overwrites the new one',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api'])
      const [a] = w.hosts
      const { page, context } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      const first = w.member()
      const other = await context.newPage()
      await other.goto(w.site.origin)
      await other.getByRole('heading', { name: 'checkout-api' }).waitFor()

      // The first tab pairs again, and the owner keeps the old keys as a member.
      await page.bringToFront()
      await w.pair(page, async () => {
        // Nothing is approved yet. What is stored is still the old pairing, and it still opens.
        await other.reload()
        await other.getByRole('heading', { name: 'checkout-api' }).waitFor()
        const two = await w.snapshot(2, { also: [first] })
        await deliver(a.guest, a.target, two)
        return two
      })
      assert.notEqual(w.reader(), first.me.key)

      // The other tab still works with the old keys. It asks, is given the newer list for those
      // keys, and finds that what is stored belongs to another pairing now: it loads that instead.
      await other.bringToFront()
      await other.evaluate(() => void Object.assign(window, { before: true }))
      await refresh(other)
      await eventually(() => other.evaluate(() => !('before' in window)))
      await other.getByRole('heading', { name: 'checkout-api' }).waitFor()
      const sealedFor = await other.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const r = indexedDB.open('nodia')
          r.onsuccess = () => resolve(r.result)
        })
        const list = await new Promise<{ value: Snapshot }>((resolve) => {
          const r = db.transaction('records').objectStore('records').get('snapshot')
          r.onsuccess = () => resolve(r.result)
        })
        db.close()
        return Object.keys(list.value.envelopes)
      })
      assert.deepEqual(sealedFor, [w.reader()])
      // And the next launch opens the new pairing.
      await context.close()
      const again = await w.phone()
      await again.page.goto(w.site.origin)
      await again.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
    }
  )

  test(
    'a relay that refuses does not end a slow connection to the workspace itself',
    { skip },
    async (t) => {
      const w = await directWorld(t, [])
      // Slower than the moment at which the app starts the relay beside the workspace's own address.
      await w.create('checkout-api', 1800)
      const relay = await impostor(t)
      relay.say.hello = 'unauthorized'
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1, { relay: relay.url })
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      await page.getByRole('button', { name: 'Open checkout-api' }).click()
      await page.getByText('Nothing is running here yet.').waitFor()
      assert.ok(relay.seen.connections > 0)
    }
  )
})

test(
  'inside another page the app says so, and touches neither its storage nor the network',
  { skip },
  async (t) => {
    // As on a host that cannot send the header which forbids framing.
    const site = await serveApp({ relay: null }, { pages: true })
    t.after(site.close)
    const outer = createSite((_request, response) =>
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          `<!doctype html><meta name="viewport" content="width=device-width"><title>Elsewhere</title><body style="margin:0"><iframe src="${site.origin}/" style="width:390px;height:844px;border:0"></iframe>`
        )
    ).listen(0, '127.0.0.1')
    await once(outer, 'listening')
    t.after(() => {
      outer.closeAllConnections()
      outer.close()
    })
    const profile = join(scratch(), 'profile')
    t.after(() => sweep(join(profile, '..')))
    const { page, context, requests, problems } = await openPhone(profile)
    t.after(() => context.close())
    await page.goto(`http://127.0.0.1:${(outer.address() as AddressInfo).port}/`)
    await page.frameLocator('iframe').getByRole('heading', { name: 'Open Nodia' }).waitFor()
    await shotBoth(page, 'framed')
    await page.waitForTimeout(500)
    const inner = page.frames().find((frame) => frame.url().startsWith(site.origin))!
    const touched = await inner.evaluate(async () => ({
      databases: (await indexedDB.databases()).length,
      workers: (await navigator.serviceWorker.getRegistrations()).length,
      caches: (await caches.keys()).length,
      local: localStorage.length
    }))
    assert.deepEqual(touched, { databases: 0, workers: 0, caches: 0, local: 0 })
    // Its own page, script and style were loaded, and nothing was asked for after them.
    const asked = requests
      .filter((r) => !r.startsWith('http://127.0.0.1:' + (outer.address() as AddressInfo).port))
      .map((r) => r.replace(site.origin, ''))
    assert.ok(asked.length >= 3, asked.join(' '))
    assert.deepEqual(
      asked.filter(
        (path) => path !== '/' && !/^\/(app|part|style)-[A-Z0-9]+\.(js|css)$/.test(path)
      ),
      []
    )
    assert.deepEqual(problems, [])
  }
)

test(
  'half of a new release leaves the installed version running, and all of it takes over on the next launch',
  { skip },
  async (t) => {
    const site = await serveApp({ relay: null }, { pages: true })
    t.after(site.close)
    const [installed, next] = [process.env.NODIA_TEST_APP!, process.env.NODIA_TEST_APP_NEXT!]
    const profile = join(scratch(), 'profile')
    t.after(() => sweep(join(profile, '..')))
    const launch = async () => {
      const phone = await openPhone(profile)
      t.after(() => phone.context.close().catch(() => {}))
      await phone.page.goto(site.origin)
      await phone.page.getByRole('heading', { name: 'Connect this phone' }).waitFor()
      await phone.page.waitForFunction(() => navigator.serviceWorker.controller !== null)
      return phone
    }
    const running = (page: Page) =>
      page.evaluate(() => document.querySelector<HTMLScriptElement>('script[type=module]')!.src)
    // Asks the host for a newer version, as a browser does by itself, and says what became of it.
    const update = (page: Page) =>
      page.evaluate(async () => {
        const registration = (await navigator.serviceWorker.getRegistration())!
        const outcome = new Promise<string>((resolve) => {
          registration.addEventListener('updatefound', () => {
            const worker = registration.installing!
            const settled = () =>
              ['installed', 'redundant'].includes(worker.state) && resolve(worker.state)
            worker.addEventListener('statechange', settled)
            settled()
          })
          setTimeout(() => resolve('nothing newer'), 8000)
        })
        await registration.update()
        return outcome
      })
    const first = await launch()
    const before = await running(first.page)

    // The host has the new worker and the new files, but still hands out the page of the release
    // before, as from a cache that has not expired. That release's own files are already gone.
    site.from = (path) =>
      path === '/' ? installed : existsSync(join(next, path)) ? next : undefined
    assert.equal(await update(first.page), 'redundant')
    await first.page.reload()
    await first.page.getByRole('heading', { name: 'Connect this phone' }).waitFor()
    assert.equal(await running(first.page), before)
    await first.context.close()
    const second = await launch()
    assert.equal(await running(second.page), before)
    assert.deepEqual(second.problems, [])

    // The whole release is there. It is fetched while the installed one keeps running.
    site.from = () => next
    assert.equal(await update(second.page), 'installed')
    assert.equal(await running(second.page), before)
    await second.context.close()
    const third = await launch()
    assert.notEqual(await running(third.page), before)
    assert.deepEqual(third.problems, [])
  }
)

test('the publishing build refuses an origin that the app would have to share', async (t) => {
  const dir = scratch()
  t.after(() => sweep(dir))
  const out = join(dir, 'out')
  const publish = (origin: string | null) => {
    writeFileSync(join(dir, 'site.json'), JSON.stringify({ origin }))
    return spawnSync(
      process.execPath,
      [join(process.env.NODIA_ROOT!, 'apps/mobile/pages.mjs'), out, join(dir, 'site.json')],
      { encoding: 'utf8' }
    )
  }
  // Not chosen yet, a shared github.io origin, and a folder of somebody else's origin.
  for (const origin of [null, 'https://swaplabs.github.io', 'https://example.com/nodia']) {
    assert.equal(publish(origin).status, 1)
    assert.equal(existsSync(out), false)
  }
  const built = publish('https://nodia.example.com')
  assert.equal(built.status, 0, built.stderr)
  const read = (name: string) => readFileSync(join(out, name), 'utf8')
  assert.equal(read('CNAME'), 'nodia.example.com\n')
  assert.equal(read('.nojekyll'), '')
  assert.equal(read('404.html'), read('index.html'))
  assert.deepEqual(JSON.parse(read('config.json')), { relay: null })
  assert.ok(read('_headers').includes("frame-ancestors 'none'"))
})
