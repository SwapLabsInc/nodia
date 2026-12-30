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
import { hex, random, toBase64, type Bytes } from '../../src/access/protocol/bytes'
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
import { bundle, eventually, localGuest, patient, scratch, sweep } from './guest'
import { computer } from './owner-computer'
import { actor, day, network, targetOf, type Actor } from './network'

const skip = chromiumPath() ? false : 'Headless Chromium is not installed'
const shots = join(homedir(), '.cache', 'nodia-direct', 'design')
mkdirSync(shots, { recursive: true })
// Looks at a screen the way the browser describes it to assistive technology, and at the colours
// and sizes it computed: every control has a name and room for a finger, every text can be read
// against what is behind it, nothing is wider than the screen, there is one title, and the focus
// is somewhere on the screen that is showing.
async function audit(page: Page, name: string) {
  const cdp = await page.context().newCDPSession(page)
  const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as {
    nodes: { ignored: boolean; role?: { value: string }; name?: { value: string } }[]
  }
  await cdp.detach()
  const controls = ['button', 'link', 'textbox', 'searchbox', 'radio', 'switch', 'checkbox']
  const unnamed = nodes
    .filter((n) => !n.ignored && controls.includes(n.role?.value ?? '') && !n.name?.value.trim())
    .map((n) => n.role!.value)
  const found = await page.evaluate(() => {
    const light = (rgb: number[]) => {
      const [r, g, b] = rgb.map((c) =>
        c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4
      )
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const read = (color: string) => {
      const parts = color.match(/[\d.]+/g)!.map(Number)
      return { rgb: parts.slice(0, 3), alpha: parts[3] ?? 1 }
    }
    const behind = (element: Element) => {
      const layers = []
      for (let e: Element | null = element; e; e = e.parentElement) {
        const layer = read(getComputedStyle(e).backgroundColor)
        if (layer.alpha > 0) layers.push(layer)
        if (layer.alpha === 1) break
      }
      return layers.reduceRight(
        (under, { rgb, alpha }) => rgb.map((c, i) => c * alpha + under[i] * (1 - alpha)),
        [255, 255, 255]
      )
    }
    const shown = (element: Element) =>
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      !element.closest('.xterm, .visually-hidden, [aria-disabled=true], [inert]') &&
      // Whatever is behind an open sheet is out of reach and dimmed.
      (!document.querySelector('dialog[open]') || element.closest('dialog[open]') !== null)
    const contrast: string[] = []
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const element = node.parentElement!
      if (!node.textContent!.trim() || !shown(element)) continue
      const style = getComputedStyle(element)
      const ink = read(style.color)
      const ground = behind(element)
      const mixed = ink.rgb.map((c, i) => c * ink.alpha + ground[i] * (1 - ink.alpha))
      const [a, b] = [light(mixed), light(ground)].sort((x, y) => y - x)
      const ratio = (a + 0.05) / (b + 0.05)
      const size = parseFloat(style.fontSize)
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
      if (ratio < (large ? 3 : 4.5))
        contrast.push(`${node.textContent!.trim().slice(0, 30)} ${ratio.toFixed(2)}`)
    }
    const small: string[] = []
    for (const control of document.querySelectorAll<HTMLElement>('button, a[href], input')) {
      // A radio button or a switch is pressed on its label.
      const target = control.closest('label') ?? control
      if (!shown(target)) continue
      const { width, height } = target.getBoundingClientRect()
      if (width < 43.5 || height < 43.5)
        small.push(
          `${control.ariaLabel ?? control.textContent} ${Math.round(width)}x${Math.round(height)}`
        )
    }
    const on = document.activeElement
    return {
      contrast,
      small,
      // A title may be only for those who hear the screen. It still has to be there, and be one.
      titles: [...document.querySelectorAll('#app h1')].filter((title) => title.checkVisibility())
        .length,
      wide: document.documentElement.scrollWidth - innerWidth,
      focused: on !== null && on !== document.body && on.closest('#app, dialog') !== null
    }
  })
  const fine = { unnamed: [], contrast: [], small: [], titles: 1, wide: 0, focused: true }
  const sheet = (await page.locator('dialog[open]').count()) > 0
  assert.deepEqual({ unnamed, ...found, titles: sheet ? 1 : found.titles }, fine, name)
}
// A button caught halfway through a change of colour is not a state anybody sees for long.
async function shot(page: Page, name: string, fullPage = false) {
  for (const frame of page.frames())
    await frame.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then())
  // A page that only holds the app in a frame has nothing of its own to look at.
  if (page.frames().length === 1) await audit(page, name)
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
  input: { app: string; meet: string; net: Net; asked?: () => Promise<void> },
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
  await page.getByRole('button', { name: 'Connect' }).waitFor()
  await input.asked?.()
  await page.getByRole('button', { name: 'Connect' }).click()
  await page.waitForFunction(() =>
    /\d{3} \d{3}/.test(document.querySelector('.digits')?.textContent ?? '')
  )
  const digits = (await page.textContent('.digits'))!.replace(' ', '')
  assert.equal(digits, shown)
  await page.getByRole('heading', { name: 'Workspaces', exact: true }).waitFor()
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

// One row of the list. It says in a word or two how things stand. The sentence that explains it, and
// whatever can be done about it, is in the sheet that its menu opens.
const row = (page: Page, label: string) => page.locator('li[data-workspace]', { hasText: label })
const says = (page: Page, label: string, words: RegExp) =>
  eventually(async () => words.test(await row(page, label).innerText()))
const online = /Online|sessions?$/
const unreachable = /Not reachable/
async function about(page: Page, label: string) {
  await row(page, label)
    .getByRole('button', { name: /^More for/ })
    .click()
  return page.getByRole('dialog')
}
async function explains(page: Page, label: string, sentence: string | RegExp) {
  const sheet = await about(page, label)
  await sheet.getByText(sentence).waitFor()
  await page.keyboard.press('Escape')
  await sheet.waitFor({ state: 'detached' })
}
const upToDate = (page: Page) => page.locator('.top').getByText('Up to date').waitFor()
// For two minutes after pairing a refusal is taken to mean that a workspace has not heard of the
// phone yet. Whatever is about a refusal that means more starts with a pairing older than that.
async function aged(page: Page) {
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open('nodia')
      r.onsuccess = () => resolve(r.result)
    })
    const store = db.transaction('records', 'readwrite').objectStore('records')
    const stored = await new Promise<{ pairedAt: number }>((resolve) => {
      const r = store.get('paired')
      r.onsuccess = () => resolve(r.result)
    })
    await new Promise((resolve) => {
      const r = store.put({ ...stored, pairedAt: stored.pairedAt - 600_000 }, 'paired')
      r.onsuccess = resolve
    })
    db.close()
  })
  await page.reload()
  await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
}

// Each has a relay and a world of its own, so they may run side by side too.
describe('through a relay', { concurrency: 3 }, () => {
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
            await says(again.page, 'checkout-api', unreachable)
            await explains(again.page, 'checkout-api', "Can't reach it right now")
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
        const s = await w.snapshot(r, w.hosts, {
          change: (row) => ({ ...row, direct: [other.url] })
        })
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
      await shot(page, 'terminal-output-light')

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
    'storage that fails or goes away is said as what it is, and a second tab loses the phone too',
    { skip },
    async (t) => {
      const w = await world(t)
      const [a] = w.hosts
      const { page, context } = await w.phone()
      await context.addInitScript(() => {
        const open = indexedDB.open.bind(indexedDB)
        const kept: IDBDatabase[] = []
        Object.assign(window, { kept })
        indexedDB.open = (name, version) => {
          const request = open(name, version)
          request.addEventListener('success', () => kept.push(request.result))
          return request
        }
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, key) {
          if (key === 'paired' && sessionStorage.full)
            throw new DOMException('', 'QuotaExceededError')
          return put.call(this, value, key)
        }
      })
      const list = async (r: number) => {
        const s = await w.snapshot(r)
        await deliver(a.guest, a.target, s)
        return s
      }
      // Approved on the computer, and there is no room here to keep it.
      await page.goto(w.site.origin)
      await page.evaluate(() => (sessionStorage.full = '1'))
      const failed = w.pair(page, list)
      failed.catch(() => {})
      await page.getByText('could not store the connection').waitFor()
      await assert.rejects(failed)
      await page.evaluate(() => sessionStorage.clear())
      await w.pair(page, () => list(2))
      await says(page, 'checkout-api', /No sessions/)

      // Safari takes the database away from an app that was in the background for long.
      await page.evaluate(() => {
        for (const db of (window as unknown as { kept: IDBDatabase[] }).kept) db.close()
      })
      await refresh(page)
      await says(page, 'checkout-api', /No sessions/)
      await settle(500)
      assert.equal(await page.getByText('Nothing answered').count(), 0)

      // An old link changes nothing for a phone that is connected.
      const stale = toBase64(random(32))
      const old = await context.newPage()
      await old.goto(
        invitationLink(w.site.origin, {
          v: 1,
          meet: w.url,
          mailbox: await mailboxForSecret(stale),
          owner: w.net.owner.me.key,
          secret: stale,
          expiresAt: Date.now() - 60_000
        })
      )
      await old.getByText('expired').waitFor()
      await old.getByRole('button', { name: 'Not now' }).click()
      await old.getByRole('heading', { name: 'checkout-api' }).waitFor()

      // Disconnected in one tab, the other one holds nothing any more either.
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.getByRole('button', { name: 'Disconnect this phone…' }).click()
      await settle(600)
      await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
      await old.getByRole('heading', { name: 'Connect this phone' }).waitFor()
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
      // The same once more, except that another tab pairs again between this one reading the old
      // record and rewriting it. What that tab stored is what stays, not the old record made new.
      const pairedAt = () =>
        first.page.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('nodia')
            r.onsuccess = () => resolve(r.result)
          })
          const stored = await new Promise<{ pairedAt: number }>((resolve) => {
            const r = db.transaction('records').objectStore('records').get('paired')
            r.onsuccess = () => resolve(r.result)
          })
          db.close()
          return stored
        })
      const mine = await pairedAt()
      await first.page.addInitScript(() => {
        sessionStorage.setItem('loads', String(Number(sessionStorage.getItem('loads') ?? 0) + 1))
        const transaction = IDBDatabase.prototype.transaction
        IDBDatabase.prototype.transaction = function (this: IDBDatabase, names, mode, options) {
          const other = sessionStorage.getItem('other tab')
          // Queued ahead of the first thing this tab is about to write.
          if (mode === 'readwrite' && other) {
            sessionStorage.removeItem('other tab')
            transaction
              .call(this, names, 'readwrite')
              .objectStore('records')
              .put(JSON.parse(other), 'paired')
          }
          return transaction.call(this, names, mode, options)
        } as typeof transaction
      })
      await first.page.evaluate(
        (other) => sessionStorage.setItem('other tab', JSON.stringify(other)),
        { ...mine, pairedAt: mine.pairedAt + 1 }
      )
      // The old record is put back and the page loaded again in one go. Otherwise this tab, which
      // is still asking around, may find its record changed and load itself anew at any moment,
      // across whatever the test does next.
      await Promise.all([
        first.page.waitForEvent('load'),
        first.page
          .evaluate(async () => {
            const db = await new Promise<IDBDatabase>((resolve) => {
              const r = indexedDB.open('nodia')
              r.onsuccess = () => resolve(r.result)
            })
            const transaction = db.transaction('records', 'readwrite')
            const store = transaction.objectStore('records')
            const stored = store.get('paired')
            stored.onsuccess = () => {
              const { v: _v, ...rest } = stored.result
              store.put({ ...rest, relay: 'https://relay.example/' }, 'paired')
            }
            transaction.oncomplete = () => location.reload()
          })
          .catch(() => {})
      ])
      // This tab started with the old pairing. The first time it has something to store it finds
      // the other one there and loads that, which is the second load from here.
      await eventually(() =>
        first.page.evaluate(() => Number(sessionStorage.getItem('loads')) >= 2)
      )
      await first.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
      assert.equal(await first.page.evaluate(() => sessionStorage.getItem('other tab')), null)
      assert.deepEqual(await pairedAt(), { ...mine, pairedAt: mine.pairedAt + 1 })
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
      await dark.page.getByRole('heading', { name: 'Nothing answered' }).waitFor()
      await dark.page.getByText(/This list is from/).waitFor()
      await dark.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
      // Nothing offers to open it. Its row leads to what is known about it instead.
      await says(dark.page, 'checkout-api', unreachable)
      assert.equal(await dark.page.getByRole('button', { name: 'Open checkout-api' }).count(), 0)
      await dark.page.getByRole('button', { name: 'About checkout-api' }).waitFor()
      await shot(dark.page, 'list-offline-one-dark')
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
      await upToDate(page)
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
      await explains(page, 'read-only', 'This phone can see the list only.')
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
    assert.equal(await page.locator('.screen a, .screen b, .screen script, #app img').count(), 0)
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
      await says(page, 'checkout-api', /Paused/)
      for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Refresh' }).click()
      await page.reload()
      // A row that cannot be opened leads to what can be done about it.
      const start = async () => {
        await page.getByRole('button', { name: 'About checkout-api' }).click()
        await page.getByText("Can't reach it right now").waitFor()
        await page.getByRole('button', { name: 'Start checkout-api' }).click()
      }
      await start()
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
      await start()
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
      await shot(page, 'start-opened-light')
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
    await shot(page, 'welcome-code-light')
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
    await eventually(
      async () => (await pc.rpc({ method: 'access.list' })).replication.pending === 0
    )
    // The shell from before is the one thing running there, so opening leads straight back into it.
    await page.getByRole('button', { name: 'Open storefront' }).click()
    await sees(page, /hi\s/)
    await typeLine(page, 'echo "again $((6*7))"')
    await sees(page, 'again 42')
  })
})

// Direct addresses ---------------------------------------------------------------------------------

// `calls` are the connections made to a workspace that stands behind something slow.
type Direct = Host & { url: string; calls: { at: number; closed?: number }[] }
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
    // In place of the real program: it reports what the test wrote down for it, as the real one
    // does through the hooks it is given, and then waits for its person.
    mkdirSync(join(home, 'bin'))
    writeFileSync(
      join(home, 'bin', 'claude'),
      '#!/bin/sh\nnode "$HOME"/.nodia-runtime/*/runtime.cjs hook "$(cat "$HOME/agent-says")"\necho "Ready."\nexec cat\n',
      { mode: 0o755 }
    )
    writeFileSync(join(home, 'agent-says'), 'idle')
    const guest = localGuest(home, { PS1: '$ ', PATH: `${join(home, 'bin')}:${process.env.PATH}` })
    const target = targetOf(hosts.length + 1)
    const port = await freePort()
    let url = `http://127.0.0.1:${port}/`
    const calls: Direct['calls'] = []
    if (slowMs) {
      const open = new Set<Socket>()
      const front = createServer((socket) => {
        const call: Direct['calls'][number] = { at: Date.now() }
        calls.push(call)
        socket.on('close', () => (call.closed = Date.now()))
        const far = dial(port, '127.0.0.1')
        for (const end of [socket, far]) {
          open.add(end)
          end.on('error', () => {})
          end.on('close', () => (socket.destroy(), far.destroy()))
        }
        // Read from the start, so that a caller who hangs up while waiting is noticed then.
        const early: Buffer[] = []
        const keep = (chunk: Buffer) => void early.push(chunk)
        socket.on('data', keep)
        setTimeout(() => {
          socket.off('data', keep)
          for (const chunk of early) far.write(chunk)
          socket.pipe(far)
          far.pipe(socket)
        }, slowMs)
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
    const host: Direct = { target, me: { key: node }, seal, home, guest, label, url, calls }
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
      // A list with no workspace in it.
      none?: boolean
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
    ]
      .filter(() => !extra.none)
      .map(extra.change ?? ((row) => row))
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
  async function pair(page: Page, first: () => Promise<Snapshot>, asked?: () => Promise<void>) {
    const meet = await startRelay({ origins: [site.origin] })
    try {
      const at = { app: site.origin, meet: `http://127.0.0.1:${meet.port}/`, net, asked }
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
const ws = (url: string) => url.replace('http', 'ws')
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const refresh = (page: Page) => page.getByRole('button', { name: 'Refresh' }).click()

// Each has a world of its own, so they may run side by side.
describe('without a relay', { concurrency: 4 }, () => {
  // The two that take longest come first, so that the others fit beside them.
  test('hiding the app or leaving the list ends every check at once', { skip }, async (t) => {
    const w = await directWorld(t, [])
    // Six dozen workspaces that take a connection and say nothing for a second, then drop it. Some
    // five screens of rows, so that most of them are only ever scrolled past.
    const asked: { row: number; at: number }[] = []
    const rows: Row[] = []
    for (let row = 0; row < 72; row++) {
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
    // What is on screen now is asked before the rows that were scrolled past. In the order of scrolling
    // those would come first, and of what is on screen only what a round picks at random: of the next
    // eleven rows some seven are on screen, and without that order none to two.
    const before = new Set(asked.map((ask) => ask.row))
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll('*')].flatMap((element) => {
        const row = !element.childElementCount && /^sleeper-(\d\d)$/.exec(element.textContent)
        if (!row) return []
        const { top, bottom } = element.getBoundingClientRect()
        return bottom > 0 && top < innerHeight ? [Number(row[1])] : []
      })
    )
    const next = await eventually(() => {
      const rows = new Set(asked.map((ask) => ask.row).filter((row) => !before.has(row)))
      return rows.size >= 11 && [...rows].slice(0, 11)
    }, 40_000)
    const first = next.filter((row) => shown.includes(row))
    // On a busy machine some of them were asked while the page was still scrolling.
    const missing = shown.filter((row) => !before.has(row)).length
    assert.ok(
      first.length >= Math.min(4, Math.ceil(missing / 2)),
      `${first.length} of the next eleven rows asked were among the ${missing} on screen`
    )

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
      for (const { label } of w.hosts) await says(again.page, label, online)
      await upToDate(again.page)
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
        return said.includes('Checking') && /Online|sessions?$/.test(said)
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
      await says(again.page, 'checkout-api', unreachable)
      await explains(again.page, 'checkout-api', "Can't reach it right now")
      await says(again.page, 'reports', online)
      // Nodia cannot know whether Tailscale is running. It only says what to check.
      await says(again.page, 'build-box', unreachable)
      await explains(again.page, 'build-box', /Check that Tailscale is on/)
      await shotBoth(again.page, 'list-partial', true)

      await again.page.getByRole('button', { name: 'Open reports' }).click()
      await again.page.getByRole('button', { name: 'Shell' }).click()
      await sees(again.page, '$')
      await typeLine(again.page, 'echo "new $((6*7))"')
      await sees(again.page, 'new 42')
      // Nothing else runs there, so back leads to the list.
      await again.page.getByRole('button', { name: 'Back' }).click()
      // Waiting for the silent one ends too, and it is the only row that waited.
      await says(again.page, 'billing-worker', unreachable)
      await explains(again.page, 'billing-worker', "Can't reach it right now")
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
      await aged(page)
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
      await says(page, 'checkout-api', online)
      await settle(400)
      assert.match(await row(page, 'checkout-api').innerText(), online)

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
      await says(page, 'billing-worker', /Refused/)
      await explains(page, 'billing-worker', /refused this phone/)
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
      const { page, requests } = await w.phone()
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
      await page.getByRole('button', { name: 'Back' }).click()
      await refresh(page)
      // So soon after connecting, a refusal most likely means that a workspace has not heard of
      // this phone yet. Nothing is said about removal, and it is asked again without being told to.
      for (const { label } of w.hosts) await says(page, label, /Getting ready/)
      await settle(400)
      assert.equal(await page.getByText('This phone may have been removed').count(), 0)
      const asked = requests.length
      await eventually(() => requests.length > asked)
      await shotBoth(page, 'list-getting-ready')
      // With a pairing older than that, the same refusals are a hint that the phone was removed.
      await aged(page)
      await page.getByText('This phone may have been removed').waitFor()
      for (const { label } of w.hosts) {
        await says(page, label, /Refused/)
        await explains(page, label, /refused this phone/)
      }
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
  test(
    'one tap anywhere on a row leads into the only running session, and back leads to the list',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api'])
      const [a] = w.hosts
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      // Nothing runs there yet, so the first visit offers what to start.
      await page.getByRole('button', { name: 'Open checkout-api' }).click()
      await page.getByRole('button', { name: 'Shell' }).click()
      await sees(page, '$')
      await typeLine(page, 'echo "kept $((6*7))"')
      await sees(page, 'kept 42')
      // A program that asks the terminal is answered, and 24-bit colours are painted.
      await typeLine(
        page,
        `stty raw -echo min 0 time 20; printf '\\033[?1004h\\033[6n'; sleep 0.2; x=$(dd bs=32 count=1 2>/dev/null | tr -d '\\033'); printf '\\033[?1004l'; stty sane; echo "live $x"; printf '\\033[48;2;0;90;0mX\\033[0m\\n'`
      )
      await sees(page, /live \[I\[\d+;\d+R/)
      await page.waitForFunction(() =>
        [...document.querySelectorAll('.xterm-rows span')].some(
          (span) => getComputedStyle(span).backgroundColor === 'rgb(0, 90, 0)'
        )
      )
      await page.getByRole('button', { name: 'Back' }).click()
      await says(page, 'checkout-api', /1 session/)

      // The picture at the left, and the empty space between the name and the menu: not the text.
      for (const at of [0.06, 0.7]) {
        const box = (await row(page, 'checkout-api').boundingBox())!
        await page.touchscreen.tap(box.x + box.width * at, box.y + box.height / 2)
        // Straight into the shell that was left running, with what it had on screen.
        await sees(page, 'kept 42')
        assert.equal(await page.getByRole('button', { name: 'Shell' }).count(), 0)
        // What was asked back then is not answered a second time, as if somebody had typed it.
        await typeLine(page, `echo "clean $((${Math.round(at * 100)}+1))"`)
        await sees(page, `clean ${Math.round(at * 100) + 1}`)
        const screen = await page.locator('.xterm-rows').innerText()
        assert.doesNotMatch(
          screen.slice(screen.indexOf('kept 42')),
          /not found|\$\s*\^\[|\$\s*\[?\d+;\d+R/
        )
        await page.getByRole('button', { name: 'Back' }).click()
        await page.getByRole('heading', { name: 'Workspaces' }).waitFor()
        // Whoever cannot see the list is put back on the row they came from.
        assert.equal(
          await page.evaluate(() => document.activeElement?.ariaLabel),
          'Open checkout-api'
        )
      }
    }
  )

  test(
    'an option is still set after a restart, and a damaged one falls back without taking the others',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api'])
      const [a] = w.hosts
      const first = await w.phone()
      await w.pair(first.page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      const settings = async (page: Page) => {
        await page.getByRole('button', { name: 'Settings' }).click()
        return {
          theme: await page
            .getByRole('radiogroup', { name: 'Theme' })
            .getByRole('radio', { checked: true })
            .evaluate((e) => e.parentElement!.textContent),
          size: await page
            .getByRole('group', { name: 'Terminal text size' })
            .locator('output')
            .textContent(),
          applied: await page.evaluate(() => document.documentElement.dataset.theme ?? 'system')
        }
      }
      assert.deepEqual(await settings(first.page), {
        theme: 'System',
        size: '13',
        applied: 'system'
      })
      // A second tab read the settings before any was changed. What it changes afterwards takes
      // nothing that the first one set with it.
      const beside = await first.context.newPage()
      await beside.goto(w.site.origin)
      await beside.getByRole('button', { name: 'Settings' }).click()
      await first.page.getByRole('radio', { name: 'Dark', exact: true }).check()
      await beside.getByRole('button', { name: 'Larger text' }).click()
      await beside.getByRole('button', { name: 'Larger text' }).click()
      // The first grid is full, so one key makes room for another.
      const keys = first.page.getByRole('group', { name: 'Keys above the keyboard' })
      await keys.getByRole('button', { name: 'Alt' }).click()
      await keys.getByRole('button', { name: '^C' }).click()
      // Closed as soon as it is written down, as when somebody puts the phone away.
      await eventually(() =>
        first.page.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('nodia')
            r.onsuccess = () => resolve(r.result)
          })
          const kept = await new Promise<{ textSize: number; keys: string[] }>((resolve) => {
            const r = db.transaction('records').objectStore('records').get('options')
            r.onsuccess = () => resolve(r.result)
          })
          db.close()
          return kept?.textSize === 15 && kept.keys.includes('^c')
        })
      )
      await first.context.close()

      const again = await w.phone()
      await again.page.goto(w.site.origin)
      await again.page.getByRole('heading', { name: 'Workspaces' }).waitFor()
      assert.deepEqual(await settings(again.page), { theme: 'Dark', size: '15', applied: 'dark' })
      // The key that was chosen is one tap away in a terminal, and the one it replaced is a hold away.
      await again.page.getByRole('button', { name: 'Back' }).click()
      await again.page.getByRole('button', { name: 'Open checkout-api' }).click()
      await again.page.getByRole('button', { name: 'Shell' }).click()
      await sees(again.page, '$')
      await again.page.getByRole('button', { name: 'Interrupt, control C' }).waitFor()
      assert.equal(await again.page.getByRole('button', { name: 'Alt' }).isVisible(), false)
      assert.equal(
        await again.page.evaluate(
          () => getComputedStyle(document.querySelector('.xterm-rows')!).fontSize
        ),
        '15px'
      )
      await again.page.getByRole('button', { name: 'Back' }).click()

      // Somebody, or a later version, left values there that this version does not know.
      const store = (value: unknown) =>
        again.page.evaluate(async (value) => {
          const db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('nodia')
            r.onsuccess = () => resolve(r.result)
          })
          await new Promise((resolve) => {
            const r = db
              .transaction('records', 'readwrite')
              .objectStore('records')
              .put(value, 'options')
            r.onsuccess = resolve
          })
          db.close()
        }, value)
      await store({ v: 1, theme: 'sepia', textSize: 15, keys: 'all of them', sort: 7 })
      await again.page.reload()
      await again.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
      assert.deepEqual(await settings(again.page), {
        theme: 'System',
        size: '15',
        applied: 'system'
      })
      await store('not a record at all')
      await again.page.reload()
      await again.page.getByRole('heading', { name: 'checkout-api' }).waitFor()
      assert.deepEqual(await settings(again.page), {
        theme: 'System',
        size: '13',
        applied: 'system'
      })
      assert.deepEqual(again.problems, [])
    }
  )

  test('a finger selects text in the terminal and copies it', { skip }, async (t) => {
    const w = await directWorld(t, ['checkout-api'])
    const [a] = w.hosts
    const { page, context } = await w.phone()
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: w.site.origin })
    await w.pair(page, async () => {
      const one = await w.snapshot(1)
      await deliver(a.guest, a.target, one)
      return one
    })
    await page.evaluate(() => navigator.clipboard.writeText('before'))
    await page.getByRole('button', { name: 'Open checkout-api' }).click()
    await page.getByRole('button', { name: 'Shell' }).click()
    await sees(page, '$')
    await typeLine(page, 'clear; echo "token-$((6*7))-abc and the rest"')
    await sees(page, 'token-42-abc')
    // Where two words of the output are on the glass.
    const at = (word: string) =>
      page.evaluate((word) => {
        const texts = document.createTreeWalker(
          document.querySelector('.xterm-rows')!,
          NodeFilter.SHOW_TEXT
        )
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          const start = node.textContent!.indexOf(word)
          if (start < 0) continue
          const range = document.createRange()
          range.setStart(node, start)
          range.setEnd(node, start + word.length)
          const { left, right, top, height } = range.getBoundingClientRect()
          return { x: (left + right) / 2, y: top + height / 2, end: right - 2 }
        }
        throw new Error('Not on screen')
      }, word)
    const from = await at('token-42-abc')
    // The finger ends on the last letter of the line.
    const last = await at('rest')
    const to = { x: last.end, y: last.y }
    const touch = await context.newCDPSession(page)
    const finger = (type: string, points: { x: number; y: number }[]) =>
      touch.send('Input.dispatchTouchEvent', {
        type: type as 'touchStart',
        touchPoints: points.map(({ x, y }, id) => ({ x, y, id }))
      })
    // A finger that rests takes the word under it. Nothing is copied by that alone.
    const copy = page.getByRole('button', { name: 'Copy' })
    await finger('touchStart', [from])
    await copy.waitFor()
    await finger('touchEnd', [])
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'before')
    await copy.click()
    await eventually(
      async () => (await page.evaluate(() => navigator.clipboard.readText())) === 'token-42-abc'
    )
    await copy.waitFor({ state: 'hidden' })
    // Resting and then moving takes everything up to where the finger went.
    await finger('touchStart', [from])
    await copy.waitFor()
    await finger('touchMove', [to])
    await finger('touchEnd', [])
    await copy.click()
    await eventually(
      async () =>
        (await page.evaluate(() => navigator.clipboard.readText())) === 'token-42-abc and the rest'
    )
    // A finger that moves at once scrolls, as before, and selects nothing.
    await finger('touchStart', [from])
    await finger('touchMove', [{ x: from.x, y: from.y + 60 }])
    await finger('touchEnd', [])
    await settle(600)
    assert.equal(await copy.isVisible(), false)
    // Two fingers moving apart make the text larger, and select nothing either.
    const size = () =>
      page.evaluate(() =>
        parseFloat(getComputedStyle(document.querySelector('.xterm-rows')!).fontSize)
      )
    assert.equal(await size(), 13)
    await finger('touchStart', [from, { x: from.x + 40, y: from.y }])
    await finger('touchMove', [from, { x: from.x + 60, y: from.y }])
    await finger('touchEnd', [])
    await eventually(async () => (await size()) === 20)
    await settle(600)
    assert.equal(await copy.isVisible(), false)
  })

  test(
    'every screen names its controls, leaves room for a finger, can be read and takes the focus, in both themes',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api', 'billing-worker', 'storefront', 'reports'])
      const [working, waiting, idle, down] = w.hosts
      writeFileSync(join(working.home, 'agent-says'), 'active')
      // Something that lists a workspace as present and then lets nobody through to it.
      const dud = await impostor(t)
      const ghost = await actor()
      dud.say.peers = [ghost.me.key]
      dud.say.open = 'unavailable'
      const base = {
        origin: 'cli' as const,
        observed: {
          value: 'running' as const,
          source: 'registry' as const,
          at: Date.now() - 7_200_000
        },
        capabilities: { attach: true, wake: false, idle: 'none' as const }
      }
      const rows: Row[] = [
        {
          ...targetOf(8),
          ...base,
          label: 'build-box',
          provider: 'ssh',
          node: (await actor()).me.key,
          direct: ['https://build-box.tail0a1b2c.ts.net/']
        },
        { ...targetOf(9), ...base, label: 'notes', provider: 'docker' },
        {
          ...targetOf(10),
          ...base,
          label: 'ghost',
          provider: 'luxor',
          node: ghost.me.key,
          direct: [dud.url]
        }
      ]
      const { page } = await w.phone()
      await page.goto(w.site.origin)
      await page.getByText(/camera app/).waitFor()
      await shotBoth(page, 'welcome')
      await page.getByRole('button', { name: 'Scan the code' }).click()
      await page.getByRole('alert').waitFor()
      await shotBoth(page, 'welcome-problem')
      await w.pair(
        page,
        async () => {
          await shotBoth(page, 'pairing-digits')
          const one = await w.snapshot(1, { rows })
          for (const host of w.hosts) await deliver(host.guest, host.target, one)
          return one
        },
        () => shotBoth(page, 'pairing-asked')
      )
      await w.stop(down)
      // The same screen at the narrowest width, lying down, and with text twice the size.
      const everySize = async (name: string) => {
        await shotBoth(page, name)
        for (const [suffix, width, height, text] of [
          ['-320', 320, 700, ''],
          ['-landscape', 844, 390, ''],
          ['-large', 390, 844, '200%'],
          ['-320-large', 320, 700, '200%']
        ] as const) {
          await page.setViewportSize({ width, height })
          await page.evaluate((text) => (document.documentElement.style.fontSize = text), text)
          await settle(150)
          await shotBoth(page, name + suffix)
        }
        await page.setViewportSize({ width: 390, height: 844 })
        await page.evaluate(() => (document.documentElement.style.fontSize = ''))
        await settle(150)
        // For people who asked their phone for more contrast, or for its own few colours.
        await page.emulateMedia({ contrast: 'more' })
        await shotBoth(page, name + '-contrast')
        await page.emulateMedia({ contrast: 'no-preference', forcedColors: 'active' })
        await shot(page, name + '-forced-colors')
        await page.emulateMedia({ forcedColors: 'none' })
      }
      const sheet = page.getByRole('dialog')
      const close = async () => {
        await page.keyboard.press('Escape')
        await sheet.waitFor({ state: 'detached' })
      }
      const startIn = async (label: string, kind: string) => {
        await says(page, label, online)
        await page.getByRole('button', { name: 'Start something new' }).click()
        await sheet.getByRole('radio', { name: new RegExp(label) }).check()
        return sheet.getByRole('button', { name: kind })
      }

      // An agent at work, an agent that waits, two shells, and three that cannot be reached.
      // What moves does so briefly, and not at all for somebody who asked for that.
      const moving = () =>
        page.evaluate(() =>
          document.getAnimations().map((a) => Number(a.effect?.getComputedTiming().duration))
        )
      await says(page, 'checkout-api', online)
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.getByRole('button', { name: 'Start something new' }).click()
      assert.deepEqual(await moving(), [])
      await close()
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await page.getByRole('button', { name: 'Start something new' }).click()
      const lasting = await moving()
      assert.ok(lasting.length > 0 && lasting.every((ms) => ms < 200), lasting.join())
      await close()
      const claude = await startIn('checkout-api', 'Claude')
      await shotBoth(page, 'sheet-start')
      await claude.click()
      await sees(page, 'Ready.')
      await page.getByRole('button', { name: 'Back' }).click()
      await (await startIn('billing-worker', 'Claude')).click()
      await sees(page, 'Ready.')
      await page.getByRole('button', { name: 'Back' }).click()

      await page.getByRole('button', { name: 'Open storefront' }).click()
      await page.getByText('Nothing is running here yet.').waitFor()
      await shotBoth(page, 'workspace-empty')
      await page.getByRole('button', { name: 'Shell' }).click()
      await sees(page, '$')
      await typeLine(
        page,
        'printf "%s\\n" "On branch main" "nothing to commit, working tree clean"; ls /'
      )
      await sees(page, 'working tree clean')
      await everySize('terminal')
      await page.getByRole('button', { name: 'Shift' }).click()
      await page.getByRole('button', { name: 'More', exact: true }).click()
      await shotBoth(page, 'sheet-terminal')
      await sheet.getByRole('button', { name: 'More keys' }).click()
      await page.getByRole('button', { name: 'Interrupt, control C' }).waitFor()
      await shotBoth(page, 'terminal-more-keys')
      await page.getByRole('button', { name: /^Keyboard/ }).click()
      await page.getByRole('button', { name: 'Shift' }).click()
      await page.getByRole('button', { name: /^1 session/ }).click()
      await sheet.getByRole('button', { name: /Open now/ }).waitFor()
      await shotBoth(page, 'sheet-sessions')
      await sheet.getByRole('button', { name: 'Shell', exact: true }).click()
      await page.getByRole('button', { name: /^2 sessions/ }).waitFor()
      await sees(page, '$')
      await typeLine(page, 'exit')
      await page.getByText(/Finished with code/).waitFor()
      await shotBoth(page, 'terminal-finished')
      await page.getByRole('button', { name: 'Back' }).click()
      await page.getByRole('heading', { name: 'Running' }).waitFor()
      await shotBoth(page, 'workspace')
      await page.getByRole('button', { name: 'Back' }).click()

      await says(page, 'checkout-api', /1 session/)
      await says(page, 'reports', unreachable)
      await says(page, 'build-box', unreachable)
      const pin = await about(page, 'storefront')
      await shotBoth(page, 'sheet-row')
      await pin.getByRole('button', { name: 'Pin to the top' }).click()
      await close()
      for (const group of ['Pinned', 'Needs input', 'Working', 'Not available'])
        await page.getByRole('button', { name: new RegExp('^' + group) }).waitFor()
      await everySize('list')
      const why = await about(page, 'build-box')
      await why.getByText(/Check that Tailscale is on/).waitFor()
      await shotBoth(page, 'sheet-row-unreachable')
      await why.getByRole('button', { name: 'Connection details' }).click()
      await sheet.getByText('Tailscale', { exact: true }).waitFor()
      await shotBoth(page, 'sheet-connection')
      await close()
      await page.getByRole('button', { name: 'Search' }).click()
      await page.getByRole('searchbox').fill('check')
      await shotBoth(page, 'list-search')
      await page.getByRole('searchbox').fill('nothing like it')
      await shotBoth(page, 'list-search-none')
      await page.getByRole('button', { name: 'Close search' }).click()
      await page.getByRole('button', { name: /^Not available/ }).click()
      await shotBoth(page, 'list-folded')
      await page.getByRole('button', { name: /^Not available/ }).click()
      await page.getByRole('button', { name: 'More', exact: true }).click()
      await shotBoth(page, 'sheet-list')
      await close()

      // It answers where it is asked whether it is there, and nothing comes of opening it.
      await page.getByRole('button', { name: 'Open ghost' }).click()
      await page.getByRole('button', { name: 'Try again' }).waitFor()
      await shotBoth(page, 'workspace-error')
      await page.getByRole('button', { name: 'Back' }).click()

      await page.getByRole('button', { name: 'Settings' }).click()
      await shotBoth(page, 'settings', true)
      await page.setViewportSize({ width: 320, height: 700 })
      await page.evaluate(() => (document.documentElement.style.fontSize = '200%'))
      await shotBoth(page, 'settings-320-large', true)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.evaluate(() => (document.documentElement.style.fontSize = ''))
      await page.getByRole('button', { name: 'Check for an update' }).click()
      await page.getByText('This is the newest version.').waitFor()
      await page.getByRole('button', { name: 'Disconnect this phone…' }).click()
      await shotBoth(page, 'sheet-disconnect')
      await sheet.getByRole('button', { name: 'Keep it' }).click()
      await page.getByRole('button', { name: 'Back' }).click()

      for (const host of [working, waiting, idle]) await w.stop(host)
      await refresh(page)
      await page.getByRole('heading', { name: 'Nothing answered' }).waitFor()
      await shotBoth(page, 'list-offline')
      // Connected again, to a computer that has made no workspace yet.
      await w.pair(
        page,
        () => w.snapshot(2, { none: true }),
        () => shotBoth(page, 'pairing-asked-again')
      )
      await page.getByRole('heading', { name: 'No workspaces yet' }).waitFor()
      await shotBoth(page, 'list-empty')
    }
  )
  test(
    'a row that a search or a turned screen brings up is asked whether it answers',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['checkout-api'])
      // Three screens of workspaces that answer where they are asked and stay where they are listed.
      // One address names sixteen at most.
      const far = await Promise.all(Array.from({ length: 30 }, () => actor()))
      const duds = [await impostor(t), await impostor(t)]
      duds.forEach((dud, half) => {
        dud.say.open = 'unavailable'
        dud.say.peers = far.filter((_, i) => i % 2 === half).map((who) => who.me.key)
      })
      const rows = far.map(
        (who, i): Row => ({
          ...targetOf(100 + i),
          label: `far-${String(i).padStart(2, '0')}`,
          provider: 'luxor',
          origin: 'cli',
          node: who.me.key,
          direct: [duds[i % 2].url],
          observed: { value: 'running', source: 'provider', at: Date.now() },
          capabilities: { attach: false, wake: false, idle: 'none' }
        })
      )
      const { page } = await w.phone()
      const [real] = w.hosts
      // The one that really answers is asked for the list every time, so the list is up to date
      // and nothing is asked again for half a minute, unless something else comes on screen.
      await w.pair(page, async () => {
        const one = await w.snapshot(1, { rows, home: real.url })
        await deliver(real.guest, real.target, one)
        return one
      })
      await says(page, 'checkout-api', /No sessions/)
      // Nothing is under way any more: no address has been dialled for half a second.
      const dialled = () => duds[0].seen.connections + duds[1].seen.connections
      const quiet = () =>
        eventually(async () => {
          const before = dialled()
          await settle(500)
          return dialled() === before
        })
      // The last row that nobody has asked. Each round asks a few of them for the list.
      const unasked = async () => {
        await quiet()
        const waiting = row(page, 'Checking').last()
        return (await waiting.count()) ? waiting.locator('h2').textContent() : undefined
      }
      const answers = (label: string) =>
        row(page, label).getByText('Online').waitFor({ timeout: 10_000 })
      const found = await unasked()
      assert.ok(found)
      await page.getByRole('button', { name: 'Search' }).click()
      await page.getByRole('searchbox').fill(found)
      await answers(found)
      // A search asks only what it shows, so afterwards there is still one that waits below.
      const below = await unasked()
      assert.ok(below)
      await page.getByRole('button', { name: 'Close search' }).click()
      await page.setViewportSize({ width: 390, height: 3000 })
      await answers(below)
    }
  )
  test(
    'the start sheet keeps the workspace that was chosen, whoever answers first, and says when it is gone',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      // Always the slower of the two to answer.
      const bravo = await w.create('bravo', 900)
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      // As when the phone is picked up again: everything is asked afresh, and alpha answers first.
      const again = () =>
        page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')))
      const sheet = page.getByRole('dialog')
      const choice = (label: string) => sheet.getByRole('radio', { name: new RegExp(label) })
      const shell = sheet.getByRole('button', { name: 'Shell', exact: true })
      // Alpha is the one opened last, and so the one chosen to begin with.
      await page.getByRole('button', { name: 'Open alpha' }).click()
      await page.getByText('Nothing is running here yet.').waitFor()
      await page.getByRole('button', { name: 'Back' }).click()
      await says(page, 'bravo', online)
      await page.getByRole('button', { name: 'Start something new' }).click()
      assert.equal(await choice('alpha').isChecked(), true)
      await choice('bravo').check()
      await again()
      // Alpha has answered and bravo has not yet. The choice is still bravo, and nothing starts.
      await eventually(() => choice('alpha').isEnabled())
      assert.equal(await choice('bravo').isChecked(), true)
      assert.equal(await shell.getAttribute('aria-disabled'), 'true')
      await sheet.getByText('Waiting for bravo to answer…').waitFor()
      const where = () => sheet.locator('label', { hasText: 'bravo' }).boundingBox()
      const waiting = (await where())!
      await eventually(async () => (await shell.getAttribute('aria-disabled')) === 'false')
      assert.equal(await choice('bravo').isChecked(), true)
      // The line about waiting is gone and the rows are where they were.
      assert.equal(await sheet.getByText('Waiting for bravo to answer…').count(), 0)
      assert.deepEqual(await where(), waiting)
      await shell.click()
      await page.locator('.top').getByText('bravo · Luxor').waitFor()
      await sees(page, '$')
      await page.getByRole('button', { name: 'Back' }).click()

      // Bravo is now the one opened last. It is chosen although alpha is again the first to answer.
      await again()
      await page.getByRole('button', { name: 'Start something new' }).click()
      await eventually(() => choice('alpha').isEnabled())
      assert.equal(await choice('bravo').isChecked(), true)
      assert.equal(await choice('alpha').isChecked(), false)
      // It stops answering. The sheet says so and chooses nothing in its place.
      await eventually(async () => (await shell.getAttribute('aria-disabled')) === 'false')
      await w.stop(bravo)
      await again()
      await sheet.getByText('bravo does not answer any more. Choose another workspace.').waitFor()
      assert.equal(await sheet.getByRole('radio', { checked: true }).count(), 0)
      assert.equal(await shell.getAttribute('aria-disabled'), 'true')
      // It comes back. Nothing is said about it any more, and choosing is still left to the person.
      await bravo.guest.run(
        `node "$HOME/.nodia-runtime/${bravo.target.workspace}/runtime.cjs" start ${bravo.target.workspace}`
      )
      await again()
      await sheet.getByText('Choose a workspace.').waitFor()
      await eventually(() => choice('bravo').isEnabled())
      await eventually(async () =>
        /Luxor/.test(await sheet.locator('label', { hasText: 'bravo' }).innerText())
      )
      assert.equal(await sheet.getByText(/does not answer any more/).count(), 0)
      assert.equal(await sheet.getByRole('radio', { checked: true }).count(), 0)
      await choice('alpha').check()
      await shell.click()
      await page.locator('.top').getByText('alpha · Luxor').waitFor()
    }
  )

  test(
    'a second tap does not reach the sheet the first one opened, and nothing final lies under it',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      const [a] = w.hosts
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      const sheet = page.getByRole('dialog')
      const twice = async (x: number, y: number) => {
        await page.touchscreen.tap(x, y)
        await page.touchscreen.tap(x, y)
      }
      const paired = () =>
        page.evaluate(async () => {
          const db = await new Promise<IDBDatabase>((resolve) => {
            const r = indexedDB.open('nodia')
            r.onsuccess = () => resolve(r.result)
          })
          const stored = await new Promise((resolve) => {
            const r = db.transaction('records').objectStore('records').get('paired')
            r.onsuccess = () => resolve(r.result !== undefined)
          })
          db.close()
          return stored
        })
      // Whether one of the buttons that cannot be taken back lies where this point is.
      const finalAt = (x: number, y: number) =>
        page.evaluate(
          ([x, y]) =>
            [...document.querySelectorAll('dialog [data-final]')].some((final) => {
              const box = final.getBoundingClientRect()
              return box.left <= x && x <= box.right && box.top <= y && y <= box.bottom
            }),
          [x, y]
        )

      // The menu of the list puts one of its rows where the button that opens it is. A second tap
      // of the same finger does not press that row, which would lead away from the list.
      const more = (await page.getByRole('button', { name: 'More', exact: true }).boundingBox())!
      const [mx, my] = [more.x + more.width / 2, more.y + more.height / 2]
      await twice(mx, my)
      await settle(700)
      await sheet.getByRole('button', { name: /^Sort by/ }).waitFor()
      assert.equal(
        await page.evaluate(
          ([x, y]) => document.elementFromPoint(x, y)?.closest('.item')?.textContent,
          [mx, my]
        ),
        'Connect to another computer'
      )
      await page.keyboard.press('Escape')
      await sheet.waitFor({ state: 'detached' })

      // A screen so short that the sheet's own Disconnect would lie where the button behind it is.
      await page.setViewportSize({ width: 390, height: 600 })
      await page.getByRole('button', { name: 'Settings' }).click()
      const opener = page.getByRole('button', { name: 'Disconnect this phone…' })
      await opener.evaluate((button) => button.scrollIntoView({ block: 'end' }))
      const box = (await opener.boundingBox())!
      const [x, y] = [box.x + 40, box.y + box.height / 2]
      await twice(x, y)
      await settle(700)
      await sheet.getByRole('button', { name: 'Keep it' }).waitFor()
      assert.equal(await paired(), true)
      // Nor does a slow third tap in the same place find the button there.
      assert.equal(await finalAt(x, y), false)
      await page.touchscreen.tap(x, y)
      await settle(500)
      assert.equal(await paired(), true)
      await page.reload()
      await page.getByRole('heading', { name: 'alpha' }).waitFor()

      // At the narrowest width the round button sits over where the sheet puts what it starts.
      await page.setViewportSize({ width: 320, height: 700 })
      await says(page, 'alpha', online)
      const plus = (await page.getByRole('button', { name: 'Start something new' }).boundingBox())!
      const [px, py] = [plus.x + plus.width / 2, plus.y + plus.height / 2]
      await twice(px, py)
      await settle(700)
      await sheet.getByRole('heading', { name: 'Start something new' }).waitFor()
      assert.equal(await sheet.getByRole('radio', { name: /alpha/ }).isChecked(), true)
      assert.equal(await finalAt(px, py), false)
      await page.touchscreen.tap(px, py)
      await settle(700)
      assert.equal(await page.locator('.screen').count(), 0)
      assert.equal(await page.getByText('Starting…').count(), 0)
    }
  )

  test(
    'asking what runs in a workspace ends with leaving the list or hiding the app, also for those still waiting',
    { skip },
    async (t) => {
      const w = await directWorld(t, [])
      // Six workspaces behind something that takes a second to let a connection through. Two are
      // asked at a time, so when the first has answered two are being asked and two still wait.
      const slow: Direct[] = []
      for (const label of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'])
        slow.push(await w.create(label, 1000))
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        for (const host of w.hosts) await deliver(host.guest, host.target, one)
        return one
      })
      const calls = () => slow.flatMap((host) => host.calls)
      // From `at` on nothing new is connected to, and whatever was open then is closed at once and
      // not a second later when it would have been answered.
      const quiet = async (at: number) => {
        await settle(2600)
        assert.deepEqual(
          calls().filter((call) => call.at > at + 100),
          []
        )
        const late = calls().filter((call) => call.closed === undefined || call.closed > at + 500)
        assert.deepEqual(late, [])
      }
      await page.locator('li[data-workspace]', { hasText: 'No sessions' }).first().waitFor()
      assert.ok(calls().some((call) => call.closed === undefined))
      await page.getByRole('button', { name: 'Settings' }).click()
      await quiet(Date.now())

      // Back on the list they are asked again, and hiding the app ends that in the same way.
      const returned = calls().length
      await page.getByRole('button', { name: 'Back' }).click()
      await eventually(() => calls().length > returned)
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await quiet(Date.now())
    }
  )

  test(
    'opening a workspace takes over the answer that is already on its way',
    { skip },
    async (t) => {
      const w = await directWorld(t, [])
      const a = await w.create('alpha', 1200)
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      // It answers, and is asked at once what runs in it. That takes 1.2 s like every connection
      // to it. Most of that time has passed when somebody opens it.
      // First it is found, and asked for a newer list. Those connections are over when the list
      // says that it is up to date, and the one still open after that is the question.
      await says(page, 'alpha', /Online/)
      await upToDate(page)
      await eventually(() => {
        const open = a.calls.filter((call) => call.closed === undefined)
        return open.length === 1 && Date.now() - open[0].at >= 700
      })
      const tapped = Date.now()
      await page.getByRole('button', { name: 'Open alpha' }).click()
      await page.getByText('Nothing is running here yet.').waitFor()
      const took = Date.now() - tapped
      // A connection of its own would have taken the whole 1.2 s again.
      assert.ok(took < 1000 * patient, `opened after ${took} ms`)
    }
  )

  test(
    'the list never shows a count that no workspace gave, and asks again when somebody returns to it',
    { skip },
    async (t) => {
      const w = await directWorld(t, [])
      const a = await w.create('alpha', 800)
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      // Everything that a row of the list ever says about itself, from here on.
      await page.evaluate(() => {
        const said: string[] = []
        const note = () => {
          for (const state of document.querySelectorAll('li[data-workspace] .state'))
            if (said.at(-1) !== state.textContent) said.push(state.textContent!)
        }
        new MutationObserver(note).observe(document.getElementById('app')!, {
          subtree: true,
          childList: true,
          characterData: true
        })
        Object.assign(window, { said })
      })
      await says(page, 'alpha', /No sessions/)
      // An agent is started there. It reports that it waits for its person.
      await page.getByRole('button', { name: 'Start something new' }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Claude' }).click()
      await sees(page, 'Ready.')
      await page.evaluate(() => void ((window as unknown as { said: string[] }).said.length = 0))
      // Back on the list the workspace is asked, and before it can answer the list is left again.
      await page.getByRole('button', { name: 'Back' }).click()
      const asked = a.calls.length
      await eventually(() => a.calls.length > asked)
      await page.getByRole('button', { name: 'Settings' }).click()
      await page.getByRole('button', { name: 'Back' }).click()
      // The answer that was called off is asked for again, well before the next round in 30 s.
      const waiting = page
        .locator('section', { has: page.getByRole('button', { name: /^Needs input/ }) })
        .locator('li', { hasText: 'alpha' })
      await waiting.getByText('1 session').waitFor({ timeout: 6000 })
      const said = await page.evaluate(() => (window as unknown as { said: string[] }).said)
      assert.ok(said.includes('1 session'), said.join())
      assert.ok(!said.includes('No sessions'), said.join())
    }
  )

  test(
    'a sticky key lets go after the next key, and an arrow repeats while it is held',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      const [a] = w.hosts
      const { page, context } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      await page.getByRole('button', { name: 'Open alpha' }).click()
      await page.getByRole('button', { name: 'Shell' }).click()
      await sees(page, '$')
      // Shows whatever it is sent, keys that move the cursor included.
      await typeLine(page, 'cat -v')
      const up = (await page.getByRole('button', { name: 'Up' }).boundingBox())!
      const touch = await context.newCDPSession(page)
      const finger = (type: 'touchStart' | 'touchEnd') =>
        touch.send('Input.dispatchTouchEvent', {
          type,
          touchPoints:
            type === 'touchEnd' ? [] : [{ x: up.x + up.width / 2, y: up.y + up.height / 2 }]
        })
      const ups = async () =>
        (await page.locator('.xterm-rows').innerText()).split('^[[A').length - 1
      await page.getByRole('button', { name: 'Up' }).click()
      await eventually(async () => (await ups()) === 1)
      await settle(600)
      assert.equal(await ups(), 1)
      await finger('touchStart')
      await settle(1000)
      await finger('touchEnd')
      await settle(300)
      const held = await ups()
      assert.ok(held >= 5, `${held} arrows after a second`)
      // Lifting the finger ends it, and is not one more press.
      await settle(400)
      assert.equal(await ups(), held)

      // Ctrl stays down for one key: with D it ends the program, and what is typed next is text.
      const control = page.getByRole('button', { name: 'Control' })
      await control.click()
      assert.equal(await control.getAttribute('aria-pressed'), 'true')
      await page.keyboard.type('u')
      assert.equal(await control.getAttribute('aria-pressed'), 'false')
      await control.click()
      await page.keyboard.type('d')
      assert.equal(await control.getAttribute('aria-pressed'), 'false')
      await page.keyboard.type('echo "let $((6*7)) go"')
      await page.keyboard.press('Enter')
      await sees(page, 'let 42 go')
    }
  )

  test(
    'an invitation that arrives while the app is starting is asked about, paired or not',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      const [a] = w.hosts
      const { page } = await w.phone()
      // The app itself is the last thing to arrive, so a link can be opened before it has started.
      await page.route(/\/part-[^/]+\.js$/, async (route) => {
        await settle(300)
        await route.continue()
      })
      const invitation = async () =>
        new URL(
          invitationLink(w.site.origin, {
            v: 1,
            meet: 'http://127.0.0.1:9/',
            mailbox: await mailboxForSecret(newNonce()),
            owner: w.net.owner.me.key,
            secret: newNonce(),
            expiresAt: Date.now() + 60_000
          })
        ).hash
      const early = async () => {
        const hash = await invitation()
        // The page is there and listens. The app behind it is still on its way. Once it is stored on
        // the phone nothing holds it up, and on a busy machine it can be there before we look.
        await eventually(async () => {
          await page.goto(w.site.origin)
          return (await page.locator('#app > *').count()) === 0
        })
        await page.evaluate((hash) => void (location.hash = hash), hash)
      }
      await early()
      await page.getByRole('heading', { name: 'Connect this phone?' }).waitFor()
      await page.getByRole('button', { name: 'Connect', exact: true }).waitFor()
      assert.equal(page.url(), w.site.origin + '/')

      await page.unroute(/\/part-[^/]+\.js$/)
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      // Paired, it has a list to open while it starts. The list does not take the question's place.
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
      await page.context().route(/\/part-[^/]+\.js$/, async (route) => {
        await settle(300)
        await route.continue()
      })
      await early()
      await page.getByRole('heading', { name: 'Connect to another computer?' }).waitFor()
      await settle(1500)
      await page.getByRole('heading', { name: 'Connect to another computer?' }).waitFor()
      assert.equal(await page.getByRole('heading', { name: 'alpha' }).count(), 0)
    }
  )
  test(
    'a workspace reached only through a relay is not called online after it has stopped',
    { skip },
    async (t) => {
      const w = await world(t, { hosts: ['checkout-api', 'billing-worker'] })
      const [a] = w.hosts
      // The second one never starts, and at its own address something turns the phone away. So
      // soon after pairing that reads as getting ready, and has the list ask again every few
      // seconds without anybody tapping Refresh.
      const other = await impostor(t)
      other.say.hello = 'revoked'
      const { page } = await w.phone()
      await w.pair(page, async (r) => {
        const s = await w.snapshot(r, w.hosts, {
          change: (row) => (row.label === 'billing-worker' ? { ...row, direct: [other.url] } : row)
        })
        await deliver(a.guest, a.target, s)
        return s
      })
      // It is there at the relay, and has itself said what runs in it.
      await says(page, 'checkout-api', /No sessions/)
      await says(page, 'billing-worker', /Getting ready/)
      await w.run(a, 'stop')
      // The next look does not find it. What it said before that look does not count any more.
      await says(page, 'checkout-api', unreachable)
      assert.equal(await page.getByRole('button', { name: 'Open checkout-api' }).count(), 0)
      await explains(page, 'checkout-api', "Can't reach it right now")
    }
  )

  test(
    'the rows of the start sheet stay where they are while answers arrive',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      const [a] = w.hosts
      // A dozen more than fit: eleven that drop the connection after a second, one after another,
      // and a last one that says nothing for longer than this test looks.
      const rows: Row[] = []
      const sleeper = async (label: string, url: string): Promise<Row> => ({
        ...targetOf(100 + rows.length),
        label,
        provider: 'luxor',
        origin: 'cli',
        node: (await actor()).me.key,
        direct: [url],
        observed: { value: 'paused', source: 'provider', at: Date.now() - 3_600_000 },
        capabilities: { attach: true, wake: false, idle: 'provider-deadline' }
      })
      for (let i = 0; i < 11; i++) {
        const server = createServer((socket) => {
          socket.on('error', () => {})
          setTimeout(() => socket.destroy(), 1000)
        }).listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => server.close())
        const { port } = server.address() as AddressInfo
        rows.push(
          await sleeper(`sleeper-${String(i).padStart(2, '0')}`, `http://127.0.0.1:${port}/`)
        )
      }
      rows.push(await sleeper('quiet-one', await silence(t)))
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1, { rows })
        await deliver(a.guest, a.target, one)
        return one
      })
      await says(page, 'alpha', online)
      const sheet = page.getByRole('dialog')
      const list = sheet.getByRole('radiogroup')
      const row = (label: string) => sheet.locator('label', { hasText: label })
      // Everything is asked afresh, as when the phone is picked up again, with the sheet open and
      // scrolled to its end.
      await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')))
      await page.getByRole('button', { name: 'Start something new' }).click()
      await row('quiet-one').waitFor()
      // Measured where the sheet comes to rest, not on its way there.
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then())
      await list.evaluate((choices) => choices.scrollTo(0, choices.scrollHeight))
      const scrolled = await list.evaluate((choices) => choices.scrollTop)
      assert.ok(scrolled > 0)
      const box = (await row('quiet-one').boundingBox())!
      await page.evaluate(() => {
        const rows = [...document.querySelectorAll('dialog label')]
        Object.assign(window, { rows })
      })
      // Answers have arrived, and rows above have changed what they say.
      await eventually(async () => /Paused/.test(await row('sleeper-00').innerText()))
      assert.equal(await list.evaluate((choices) => choices.scrollTop), scrolled)
      // They are the rows that were there, each changed where it stands.
      assert.deepEqual(
        await page.evaluate(() => {
          const before = (window as unknown as { rows: Element[] }).rows
          const now = [...document.querySelectorAll('dialog label')]
          return [before.length, before.every((row, index) => row === now[index])]
        }),
        [13, true]
      )
      // A finger that was on its way to the last row lands on the last row.
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
      await sheet.getByText('Waiting for quiet-one to answer…').waitFor()
      assert.equal(await sheet.getByRole('radio', { name: /quiet-one/ }).isChecked(), true)
      assert.equal(await sheet.getByRole('radio', { checked: true }).count(), 1)
    }
  )
  test(
    'a second tap that lands elsewhere does not disconnect the phone, and a later one does',
    { skip },
    async (t) => {
      const w = await directWorld(t, ['alpha'])
      const [a] = w.hosts
      const { page } = await w.phone()
      await w.pair(page, async () => {
        const one = await w.snapshot(1)
        await deliver(a.guest, a.target, one)
        return one
      })
      const sheet = page.getByRole('dialog')
      const middle = (box: { x: number; y: number; width: number; height: number } | null) => ({
        x: box!.x + box!.width / 2,
        y: box!.y + box!.height / 2
      })
      await page.getByRole('button', { name: 'Settings' }).click()
      const opener = page.getByRole('button', { name: 'Disconnect this phone…' })
      // Where the sheet puts the button that ends it all: looked up once, and the sheet put away.
      await opener.click()
      const final = sheet.getByRole('button', { name: 'Disconnect', exact: true })
      await final.waitFor()
      await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then())
      const [from, to] = [middle(await opener.boundingBox()), middle(await final.boundingBox())]
      await sheet.getByRole('button', { name: 'Keep it' }).click()
      await sheet.waitFor({ state: 'detached' })
      assert.ok(Math.hypot(from.x - to.x, from.y - to.y) > 60)

      // A hurried finger, twice: on the button, and 140 ms later where the sheet has meanwhile put
      // its own. Not the same spot, so nothing that only guards the first spot is in the way.
      await page.touchscreen.tap(from.x, from.y)
      await settle(140)
      await page.touchscreen.tap(to.x, to.y)
      await settle(800)
      await sheet.getByRole('button', { name: 'Keep it' }).waitFor()
      await page.getByRole('heading', { name: 'Settings' }).waitFor()
      assert.equal(await final.getAttribute('aria-disabled'), 'false')
      // Read, and then meant: the same spot now does what it says.
      await page.touchscreen.tap(to.x, to.y)
      await page.getByRole('heading', { name: 'Connect this phone' }).waitFor()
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

test('a terminal that this phone already types in gets its size with every connection', async () => {
  const { TerminalSession } = await import('../../apps/mobile/src/session')
  const info = {
    terminal: 'tm-0123456789abcdef',
    life: 'lf-0123456789abcdef',
    kind: 'shell',
    title: 'Shell',
    state: 'running',
    createdAt: 1,
    cols: 80,
    rows: 24,
    writer: 'you',
    activity: 'unknown'
  } as const
  const sent: unknown[] = []
  let closed = () => {}
  let hold: Promise<void> | undefined
  let left = 0
  let asked = 0
  const open = async () =>
    ({
      open: true,
      closed: new Promise<void>((resolve) => (closed = resolve)),
      close: () => (left++, closed()),
      call: async (method: string, params: object) => {
        asked++
        await hold
        if (method === 'terminal.resize') sent.push(params)
        return { cursor: 0, gap: false, info }
      }
    }) as never
  const quiet = () => {}
  const listener = { output: quiet, skipped: quiet, info: quiet, uncertain: quiet, status: quiet }
  const session = new TerminalSession({} as never, info, open, listener)
  // The screen is there before the connection is.
  session.resize({ cols: 40, rows: 30 })
  const running = session.run()
  await eventually(() => sent.length === 1)
  session.reconnect()
  await eventually(() => sent.length === 2)
  session.close()
  await running
  const { terminal, life } = info
  assert.deepEqual(sent[1], { terminal, life, cols: 40, rows: 30 })

  // Left before the workspace has answered: its connection goes too, and nothing is sent there.
  const slow = Promise.withResolvers<void>()
  hold = slow.promise
  left = asked = 0
  const brief = new TerminalSession({} as never, info, open, listener)
  brief.resize({ cols: 40, rows: 30 })
  const opening = brief.run()
  await eventually(() => asked === 1)
  brief.close()
  slow.resolve()
  await opening
  assert.ok(left > 0 && sent.length === 2, `closed ${left} times, sent ${sent.length}`)

  // Back in the app while the answer is still out: that connection may be dead, so it is given up.
  const never = Promise.withResolvers<void>()
  hold = never.promise
  left = asked = 0
  const back = new TerminalSession({} as never, info, open, listener)
  const again = back.run()
  await eventually(() => asked === 1)
  back.reconnect()
  assert.equal(left, 1)
  back.close()
  never.resolve()
  await again
})

test('a long paste arrives whole, or stops where it was refused and says so', async () => {
  const { TerminalSession } = await import('../../apps/mobile/src/session')
  const info = {
    terminal: 'tm-0123456789abcdef',
    life: 'lf-0123456789abcdef',
    writer: 'you',
    state: 'running'
  } as never
  let refuseAt = Infinity
  let serving = 0
  let taken = ''
  // As a workspace does it: more than 32 requests at once are refused.
  const call = async (method: string, { data }: { data: string }) => {
    if (method !== 'terminal.write') return { cursor: 0, gap: false, info }
    if (serving >= 32 || taken.length >= refuseAt) throw new AccessFault('limit')
    serving++
    taken += Buffer.from(data, 'base64url').toString()
    await new Promise((resolve) => setTimeout(resolve, 1))
    serving--
  }
  let live = false
  let uncertain = 0
  const session = new TerminalSession(
    {} as never,
    info,
    async () => ({ open: true, closed: new Promise(() => {}), close() {}, call }) as never,
    {
      output() {},
      skipped() {},
      info() {},
      status: ({ kind }) => void (live = kind === 'live'),
      uncertain: () => void uncertain++
    }
  )
  void session.run()
  await eventually(() => live)
  const paste = Array.from({ length: 250_000 }, (_, i) => String(i)).join(' ')
  assert.ok(paste.length > 40 * 32_768)
  assert.ok(session.type(paste))
  // Typed while the paste is still on its way: it comes after it.
  const typed = ' and then some'
  for (const letter of typed) session.type(letter)
  await eventually(() => taken.length >= paste.length + typed.length)
  assert.ok(taken === paste + typed && uncertain === 0)

  taken = ''
  refuseAt = 10 * 32_768
  session.type(paste)
  await eventually(() => uncertain > 0)
  await new Promise((resolve) => setTimeout(resolve, 100))
  // Nothing behind the gap came through, and it is said once.
  assert.equal(taken, paste.slice(0, taken.length))
  assert.equal(uncertain, 1)

  // Whoever goes back at once has still typed what they typed.
  refuseAt = Infinity
  taken = ''
  const command = 'git commit --all --message "Before I go"\n'
  for (const letter of command) session.type(letter)
  session.close()
  await eventually(() => taken.length >= command.length)
  assert.ok(taken === command && uncertain === 1)
})

test('a terminal whose process is gone is not shown as live, and leaves no connection behind', async () => {
  const { TerminalSession } = await import('../../apps/mobile/src/session')
  const terminal = { terminal: 'tm-0123456789abcdef', life: 'lf-0123456789abcdef' }
  const run = async (state: 'running' | 'exited') => {
    const info = { ...terminal, writer: 'you', state } as never
    const open = new Set<{ onevent?: (event: object) => void }>()
    const seen: string[] = []
    let gone = false
    const connect = async () => {
      const closed = Promise.withResolvers<void>()
      const channel = {
        open: true,
        closed: closed.promise,
        onevent: undefined as ((event: object) => void) | undefined,
        close() {
          open.delete(channel)
          closed.resolve()
        },
        async call() {
          if (gone) throw new AccessFault('not_found', 'This terminal is no longer running')
          return { cursor: 0, gap: false, info }
        }
      }
      open.add(channel)
      return channel as never
    }
    const session = new TerminalSession({} as never, info, connect, {
      output() {},
      skipped() {},
      info() {},
      uncertain() {},
      status: (status) => void seen.push(status.kind === 'ended' ? status.code! : status.kind)
    })
    const running = session.run()
    await eventually(() => seen.includes('live'))
    gone = true
    const [channel] = open
    channel.onevent!({ event: 'terminal.detached', ...terminal, reason: 'ended' })
    return { session, running, open, seen }
  }
  const cut = await run('running')
  await cut.running
  assert.equal(cut.seen.at(-1), 'not_found')
  assert.equal(cut.open.size, 0)

  // One that had finished keeps its last screen. Nothing says that it is lost.
  const finished = await run('exited')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(finished.seen.at(-1), 'live')
  finished.session.close()
  await finished.running
  assert.equal(finished.open.size, 0)
})

test(
  'an app that is still open from its first visit changes to a newer version when it is told to',
  { skip },
  async (t) => {
    const site = await serveApp({ relay: null }, { pages: true })
    t.after(site.close)
    const profile = join(scratch(), 'profile')
    t.after(() => sweep(join(profile, '..')))
    const { page, context, problems } = await openPhone(profile)
    t.after(() => context.close())
    await page.goto(site.origin)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    const running = () =>
      page.evaluate(() => document.querySelector<HTMLScriptElement>('script[type=module]')!.src)
    const before = await running()
    site.from = () => process.env.NODIA_TEST_APP_NEXT!
    await page.evaluate(async () => {
      await (await navigator.serviceWorker.getRegistration())!.update()
    })
    // What the Update button does, which only the list and the settings of a paired phone show.
    await eventually(() =>
      page.evaluate(async () => {
        const { waiting } = (await navigator.serviceWorker.getRegistration())!
        waiting?.postMessage('activate')
        return waiting !== null
      })
    )
    await eventually(async () => (await running().catch(() => before)) !== before)
    await page.getByRole('heading', { name: 'Connect this phone' }).waitFor()
    assert.deepEqual(problems, [])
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
