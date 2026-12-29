import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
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
import { forReader } from '../../src/access/protocol/snapshot'
import { startRelay, type Relay } from '../../src/access/relay/server'
import { chromiumPath, openPhone, serveApp } from './browser'
import { bundle, eventually, localGuest, scratch, sweep } from './guest'
import { computer } from './owner-computer'
import { actor, network, targetOf, type Actor } from './network'

const skip = chromiumPath() ? false : 'Headless Chromium is not installed'
const shots = join(homedir(), '.cache', 'nodia-access', 'app', 'shots')
mkdirSync(shots, { recursive: true })
const shot = (page: Page, name: string) => page.screenshot({ path: join(shots, name + '.png') })

type Host = {
  target: Target
  me: { key: string }
  seal: string
  home: string
  guest: ReturnType<typeof localGuest>
  label: string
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
  // The owner's half of pairing, with the test deciding what the phone is told.
  async function pair(page: Page, first: (revision: number) => Promise<Snapshot>) {
    const secret = newNonce()
    const me = await identity((await generateKeys(false)).sign)
    let shown = ''
    const link = await connectRelay({
      url,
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
                device = { me: { key }, seal: begun.seal } as unknown as Actor
                await new Promise((resolve) => setTimeout(resolve, 400))
                return { owner: net.owner.me.key, snapshot: forReader(await first(1), key) }
              }
            }
          }
        }).catch(() => {})
      }
    })
    const invitation = {
      v: 1 as const,
      relay: url,
      mailbox: await mailboxForSecret(secret),
      owner: net.owner.me.key,
      secret,
      expiresAt: Date.now() + 60_000
    }
    await page.goto(invitationLink(site.origin, invitation))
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
    await w.pair(page, async (r) => {
      const s = await w.snapshot(r)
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
    // A stranger's invitation for this same app, opened by mistake, changes nothing by itself.
    const stranger = await actor()
    await first.page.goto(
      invitationLink(w.site.origin, {
        v: 1,
        relay: w.url,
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
  await page.getByLabel('Code').fill(invited.code.toLowerCase().replace('-', ' '))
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
