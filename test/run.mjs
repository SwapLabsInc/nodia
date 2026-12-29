import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { globSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Bundles the TypeScript tests that were named, or every access test, and runs them with node:test.
const root = fileURLToPath(new URL('..', import.meta.url))
const named = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const flags = process.argv.slice(2).filter((a) => a.startsWith('--'))
const files = named.length
  ? named.map((f) => resolve(f))
  : globSync('test/access/**/*.test.ts', { cwd: root }).map((f) => resolve(root, f))
if (!files.length) throw new Error('No tests found')
const out = join(root, 'dist', 'test-' + process.pid)
mkdirSync(out, { recursive: true })
try {
  await build({
    entryPoints: files,
    outdir: out,
    entryNames: '[name]',
    platform: 'node',
    target: 'node22',
    format: 'esm',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    sourcemap: 'inline',
    external: ['playwright-core'],
    banner: {
      js: "import{createRequire as __r}from'node:module';const require=__r(import.meta.url)"
    }
  })
  const run = spawnSync(
    process.execPath,
    [
      '--enable-source-maps',
      '--test',
      '--test-concurrency=2',
      '--test-timeout=120000',
      ...flags,
      ...files.map((f) => join(out, basename(f).replace(/\.ts$/, '.mjs')))
    ],
    {
      stdio: 'inherit',
      cwd: root,
      env: { ...process.env, NODIA_ROOT: root, ORCA_BACKGROUND_LAUNCH: '1' }
    }
  )
  process.exitCode = run.status ?? 1
} finally {
  rmSync(out, { recursive: true, force: true })
}
