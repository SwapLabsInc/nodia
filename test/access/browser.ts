import assert from 'node:assert/strict'
import { existsSync, globSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import { accept } from '../../src/access/protocol/channel'
import { generateKeys, identity } from '../../src/access/protocol/keys'
import {
  commitmentTo,
  invitationLink,
  mailboxForSecret,
  newNonce,
  verificationDigits
} from '../../src/access/protocol/pairing'
import { connectRelay } from '../../src/access/protocol/relay-client'
import type { Snapshot } from '../../src/access/protocol/schema'
import { forReader } from '../../src/access/protocol/snapshot'
import { eventually } from './guest'
import type { Actor, network } from './network'

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json'
}
// Serves the built app from its own origin with the headers its own `_headers` file asks for. With
// `pages` it behaves like GitHub Pages instead: none of those headers, and every file may be kept for
// ten minutes by whoever fetched it.
export async function serveApp(
  config: { relay: string | null },
  options: { pages?: boolean } = {}
) {
  const root = process.env.NODIA_TEST_APP!
  const headers: Record<string, string> = options.pages
    ? { 'cache-control': 'max-age=600' }
    : Object.fromEntries(
        readFileSync(join(root, '_headers'), 'utf8')
          .split('/sw.js')[0]
          .split('\n')
          .slice(1)
          .filter((l) => l.includes(': '))
          .map((l) =>
            l
              .trim()
              .split(/: (.*)/)
              .slice(0, 2)
          )
      )
  let up = true
  const site = {
    origin: '',
    config,
    // Which build a path is served from. A test replaces it to publish half of another release.
    from: (_path: string): string | undefined => root,
    offline: (value: boolean) => void (up = !value),
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
  const server = createServer((request, response) => {
    if (!up) return void request.socket.destroy()
    const path = new URL(request.url!, 'http://x').pathname
    if (path === '/config.json')
      return void response
        .writeHead(200, { ...headers, 'content-type': types['.json'] })
        .end(JSON.stringify(config))
    const dir = site.from(path)
    const file = dir && join(dir, path === '/' ? 'index.html' : path)
    if (path.includes('..') || !file || !existsSync(file)) return void response.writeHead(404).end()
    response
      .writeHead(200, { ...headers, 'content-type': types[extname(file)] ?? 'text/plain' })
      .end(readFileSync(file))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  site.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return site
}

export const chromiumPath = () =>
  globSync(
    join(
      homedir(),
      '.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell'
    )
  ).at(-1)

export type Browser = {
  context: BrowserContext
  page: Page
  requests: string[]
  problems: string[]
}
export async function openPhone(
  profile: string,
  options: { dark?: boolean } = {}
): Promise<Browser> {
  const { chromium } = await import('playwright-core')
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(),
    headless: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
    colorScheme: options.dark ? 'dark' : 'light',
    // A name under ts.net belongs to somebody's private network. No test may look one up for real.
    args: ['--host-resolver-rules=MAP *.ts.net ~NOTFOUND']
  })
  context.setDefaultTimeout(12_000)
  const requests: string[] = []
  const problems: string[] = []
  context.on('request', (r) => requests.push(r.url()))
  const page = context.pages()[0] ?? (await context.newPage())
  page.on('websocket', (w) => requests.push(w.url()))
  page.on('pageerror', (e) => problems.push('error: ' + e.message))
  page.on('console', (m) => {
    if (/Content Security Policy|Refused/.test(m.text())) problems.push(m.text())
  })
  return { context, page, requests, problems }
}

const shots = join(homedir(), '.cache', 'nodia-direct', 'design')
mkdirSync(shots, { recursive: true })
// Looks at a screen the way the browser describes it to assistive technology, and at the colours
// and sizes it computed: every control has a name and room for a finger, every text can be read
// against what is behind it, nothing is wider than the screen, there is one title, and the focus
// is somewhere on the screen that is showing.
export async function audit(page: Page, name: string) {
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
export async function shot(page: Page, name: string, fullPage = false) {
  for (const frame of page.frames())
    await frame.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)).then())
  // A page that only holds the app in a frame has nothing of its own to look at.
  if (page.frames().length === 1) await audit(page, name)
  await page.screenshot({ path: join(shots, name + '.png'), fullPage })
}
// The same screen in both colour schemes, without opening the phone twice.
export async function shotBoth(page: Page, name: string, fullPage = false) {
  await shot(page, name + '-light', fullPage)
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, name + '-dark', fullPage)
  await page.emulateMedia({ colorScheme: 'light' })
}

type Net = Awaited<ReturnType<typeof network>>
// The owner's half of pairing at `meet`, with the test deciding what the phone is told.
export async function pairAt(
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
  // The phone shows its digits as soon as it has them. On a slow route the owner's are a moment
  // behind: it works them out when the phone asks for the next step.
  await eventually(() => shown !== '')
  assert.equal(digits, shown)
  await page.getByRole('heading', { name: 'Workspaces', exact: true }).waitFor()
  link.close()
  return { secret, digits }
}
