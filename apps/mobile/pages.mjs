import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApp } from './build.mjs'

// Builds the app for GitHub Pages: node apps/mobile/pages.mjs [OUTPUT [SITE.json]]
const root = fileURLToPath(new URL('../..', import.meta.url))
const outdir = resolve(process.argv[2] ?? resolve(root, 'dist', 'mobile'))
const site = process.argv[3] ?? fileURLToPath(new URL('site.json', import.meta.url))
try {
  const pages = JSON.parse(await readFile(site, 'utf8'))
  const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const { bytes } = await buildApp(outdir, { version, pages })
  console.log(outdir + ' (' + Math.round(bytes / 1024) + ' KB)')
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The app could not be built')
  process.exitCode = 1
}
