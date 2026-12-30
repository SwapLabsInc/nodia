import { build } from 'esbuild'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { icon } from './icons.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
// Scripts only from this origin. xterm writes one <style> element for its theme, which is the single
// reason for 'unsafe-inline' on style elements. Hosts can narrow connect-src to their own relay.
export const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src-elem 'self' 'unsafe-inline'",
  // xterm paints 24-bit colours this way. Nothing here ever makes elements out of text.
  "style-src-attr 'unsafe-inline'",
  "img-src 'self'",
  "media-src 'self' blob:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "connect-src 'self' https: wss:",
  "base-uri 'none'",
  "form-action 'none'"
]

// The app's keys belong to its origin, and whatever else is served from that origin can use them. So
// a published app needs an origin to itself: its own host name, never a folder, and never a
// github.io name, where every project of an account shares one origin.
export function publishedHost(site) {
  const refuse = (why) => {
    throw new Error(`apps/mobile/site.json: ${why}`)
  }
  const parsed = z.strictObject({ origin: z.string().max(255).nullable() }).safeParse(site)
  if (!parsed.success) refuse('expected only "origin", an https:// address or null')
  const { origin } = parsed.data
  if (origin === null)
    refuse('set "origin" to the address the app will have, such as https://nodia.example.com')
  const url = URL.parse(origin)
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password)
    refuse('"origin" has to be a plain https:// address')
  if (
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    origin.endsWith('?') ||
    origin.endsWith('#')
  )
    refuse('"origin" must not have a path. The app needs a whole origin to itself')
  if (/(^|\.)github\.io$/.test(url.hostname))
    refuse('a github.io address is shared with other pages. Use a subdomain of your own')
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(url.hostname))
    refuse('"origin" has to be a host name')
  return url.hostname
}

// `pages` is the content of site.json. With it the result is ready for GitHub Pages, or it fails.
export async function buildApp(outdir, options = {}) {
  const host = options.pages === undefined ? undefined : publishedHost(options.pages)
  if (host && (options.config || options.loopback))
    throw new Error('A published build names no relay and allows no loopback address')
  await rm(outdir, { recursive: true, force: true })
  await mkdir(outdir, { recursive: true })
  // Local trials and tests talk to a relay on loopback, which https: does not cover.
  const csp = policy.map((p) =>
    options.loopback && p.startsWith('connect-src') ? p + ' http://127.0.0.1:* ws://127.0.0.1:*' : p
  )
  const common = {
    absWorkingDir: here,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    bundle: true,
    minify: true,
    legalComments: 'none',
    define: { VERSION: JSON.stringify(options.version ?? 'dev') }
  }
  const app = await build({
    ...common,
    entryPoints: { app: 'src/main.ts', style: 'src/style.css' },
    outdir,
    splitting: true,
    entryNames: '[name]-[hash]',
    chunkNames: 'part-[hash]',
    metafile: true
  })
  const names = Object.keys(app.metafile.outputs).map((p) => basename(p))
  const files = new Map()
  for (const name of names) files.set(name, await readFile(resolve(outdir, name)))
  const find = (pattern) => names.find((n) => pattern.test(n))
  const script = find(/^app-.*\.js$/)
  const digest = (bytes, encoding) => createHash('sha256').update(bytes).digest(encoding)
  const html = (await readFile(resolve(here, 'index.html'), 'utf8'))
    .replace('%CSP%', csp.join('; '))
    .replace('%STYLE%', '/' + find(/^style-.*\.css$/))
    .replace('%SCRIPT%', '/' + script)
    .replace('%INTEGRITY%', 'sha256-' + digest(files.get(script), 'base64'))
  const extra = {
    'index.html': Buffer.from(html),
    'app.webmanifest': await readFile(resolve(here, 'app.webmanifest')),
    'icon-180.png': icon(180, { round: false }),
    'icon-192.png': icon(192, { round: true }),
    'icon-512.png': icon(512, { round: true }),
    'icon-maskable-512.png': icon(512, { round: false })
  }
  for (const [name, bytes] of Object.entries(extra)) {
    files.set(name, bytes)
    await writeFile(resolve(outdir, name), bytes)
  }
  const assets = Object.fromEntries(
    [...files]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([n, b]) => [n === 'index.html' ? '/' : '/' + n, digest(b, 'hex')])
  )
  await build({
    ...common,
    entryPoints: { sw: 'src/sw.ts' },
    outdir,
    define: {
      ASSETS: JSON.stringify(assets),
      RELEASE: JSON.stringify(digest(JSON.stringify(assets), 'hex').slice(0, 16))
    }
  })
  await writeFile(
    resolve(outdir, 'config.json'),
    JSON.stringify(options.config ?? { relay: null }) + '\n'
  )
  // Read by several static hosts. Others need the same headers set by hand.
  await writeFile(
    resolve(outdir, '_headers'),
    `/*
  Content-Security-Policy: ${[...csp, "frame-ancestors 'none'"].join('; ')}
  Referrer-Policy: no-referrer
  X-Content-Type-Options: nosniff
  Permissions-Policy: camera=(self), microphone=(), geolocation=()
  Cross-Origin-Opener-Policy: same-origin
/sw.js
  Cache-Control: no-cache
/config.json
  Cache-Control: no-cache
/
  Cache-Control: no-cache
`
  )
  if (host) {
    // Pages takes the host name from the repository's settings when a workflow deploys. The file
    // keeps the two from drifting apart unnoticed, and a branch deployment reads it.
    await writeFile(resolve(outdir, 'CNAME'), host + '\n')
    await writeFile(resolve(outdir, '.nojekyll'), '')
    // Pages answers an unknown path with this file. Every address in it is absolute.
    await writeFile(resolve(outdir, '404.html'), html)
  }
  return { bytes: [...files.values()].reduce((n, b) => n + b.length, 0), script }
}
