import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer as createSite } from 'node:http'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { deliver, install } from '../../src/access/enroll'
import { accept } from '../../src/access/protocol/channel'
import { hex, random } from '../../src/access/protocol/bytes'
import { identity, generateKeys } from '../../src/access/protocol/keys'
import {
  commitmentTo,
  invitationLink,
  mailboxForSecret,
  newNonce,
  verificationDigits
} from '../../src/access/protocol/pairing'
import { connectRelay } from '../../src/access/protocol/relay-client'
import type {
  OperationView,
  Payloads,
  Row,
  Scope,
  Snapshot,
  Target
} from '../../src/access/protocol/schema'
import { createSnapshot, forReader } from '../../src/access/protocol/snapshot'
import { startRelay, type Relay } from '../../src/access/relay/server'
import { chromiumPath, openPhone, serveApp } from './browser'
import { bundle, eventually, localGuest, scratch, sweep } from './guest'
import { computer } from './owner-computer'
import { actor, day, network, targetOf, type Actor } from './network'

const skip = chromiumPath() ? false : 'Headless Chromium is not installed'
const shots = join(homedir(), '.cache', 'nodia-direct', 'shots')
mkdirSync(shots, { recursive: true })
const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: join(shots, name + '.png'), fullPage })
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
    // Every row also names an address of its own where nothing listens, so opening falls back.
    const dead = `http://127.0.0.1:${await freePort()}/`
    await w.pair(page, async (r) => {
      const s = await w.snapshot(r, w.hosts, { change: (row) => ({ ...row, direct: [dead] }) })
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
  await page.getByText('This phone was removed').waitFor()
  await shot(page, 'revoked-light')
  await page.getByRole('button', { name: 'Back' }).click()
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
// Workspaces that each answer at an address of their own, as behind a public address or Tailscale
// Serve, and an app served the way GitHub Pages serves it. Nothing in the directory names a relay.
async function directWorld(t: TestContext, labels: string[]) {
  bundle()
  const site = await serveApp({ relay: null }, { pages: true })
  t.after(site.close)
  const net = await network([])
  const hosts: Direct[] = []
  async function create(label: string) {
    const home = scratch()
    t.after(() => sweep(home))
    const guest = localGuest(home, { PS1: '$ ' })
    const target = targetOf(hosts.length + 1)
    const port = await freePort()
    const url = `http://127.0.0.1:${port}/`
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
  // Every route is a ticket alone, and every row carries the address of its own workspace.
  async function snapshot(revision: number, extra: { home?: string; rows?: Row[] } = {}) {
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
    ]
    const audience: Parameters<typeof createSnapshot>[2] = []
    if (device)
      audience.push({
        to: device.me.key,
        seal: device.seal,
        payload: {
          kind: 'device',
          ...common,
          complete: true,
          scopes,
          until,
          rows,
          tombstones: [],
          routes: [{ ticket: await net.ticket(device.me.key, 'device') }],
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
          routes: [{ ticket: await net.ticket(host.me.key, 'node') }],
          siblings: []
        }
      })
    return createSnapshot(
      net.owner.me,
      {
        ...common,
        expiresAt: until,
        devices: device ? [{ key: device.me.key, scopes, until }] : [],
        nodes: hosts.map((host) => host.me.key),
        revoked: []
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
  return { site, net, hosts, create, snapshot, pair, phone, stop }
}
const line = (page: Page, label: string) => page.locator('li', { hasText: label }).innerText()
const ws = (url: string) => url.replace('http', 'ws')

test(
  'with no relay anywhere, a phone pairs, comes back later and opens a workspace at its own address',
  { skip },
  async (t) => {
    const w = await directWorld(t, ['checkout-api', 'billing-worker'])
    const [a, b] = w.hosts
    const first = await w.phone()
    // No relay is named, so there is no code to type. The link is the way in without a camera.
    await first.page.goto(w.site.origin)
    await first.page.getByText(/camera app/).waitFor()
    assert.equal(await first.page.getByRole('button', { name: 'Enter a code instead' }).count(), 0)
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
    await eventually(async () => /Check that Tailscale is on/.test(await line(again.page, 'build')))
    await shotBoth(again.page, 'list-partial', true)

    await again.page.getByRole('button', { name: 'Open reports' }).click()
    await again.page.getByRole('button', { name: 'Shell' }).click()
    await sees(again.page, '$')
    await typeLine(again.page, 'echo "new $((6*7))"')
    await sees(again.page, 'new 42')
    for (let i = 0; i < 2; i++) await again.page.getByRole('button', { name: 'Back' }).click()
    // Waiting for the silent one ends too, and it is the only row that waited.
    await eventually(async () => /Can't reach it right now/.test(await line(again.page, 'billing')))
    assert.deepEqual(again.problems, [])
  }
)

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
