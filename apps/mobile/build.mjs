import { build } from 'esbuild'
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
  "style-src-attr 'none'",
  "img-src 'self'",
  "media-src 'self' blob:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "connect-src 'self' https: wss:",
  "base-uri 'none'",
  "form-action 'none'"
]

export async function buildApp(outdir, options = {}) {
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
  return { bytes: [...files.values()].reduce((n, b) => n + b.length, 0), script }
}
