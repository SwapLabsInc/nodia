import { existsSync, globSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'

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
