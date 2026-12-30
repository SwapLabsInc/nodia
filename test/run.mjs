import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { globSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApp } from '../apps/mobile/build.mjs'
import { claudeMod } from '../src/access/runtime/chat/claude-mod/files.mjs'

// Tests make files as most systems do. Where a new file may be changed by its group, as for a new
// account on Ubuntu, Nodia rightly mistrusts some of them.
process.umask(0o022)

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
  // The same guest program that build.mjs embeds in the CLI.
  await build({
    absWorkingDir: root,
    entryPoints: {
      runtime: 'src/access/runtime/main.ts',
      authority: 'src/access/authority/main.ts',
      cloud: 'test/access/fake-cloud.ts',
      claude: 'test/access/fake-claude.ts',
      relay: 'src/access/relay/main.ts'
    },
    define: claudeMod(),
    outdir: out,
    outExtension: { '.js': '.cjs' },
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    bundle: true,
    minifySyntax: true,
    minifyWhitespace: true,
    legalComments: 'none'
  })
  // Same app, except that it may talk to a relay on loopback.
  await buildApp(join(out, 'mobile'), { version: 'test', loopback: true })
  // The release after it, for what happens while a host serves parts of both.
  await buildApp(join(out, 'mobile-next'), { version: 'test-next', loopback: true })
  const cli = spawnSync(process.execPath, ['build.mjs', join(out, 'cli')], { cwd: root })
  if (cli.status !== 0) throw new Error('CLI build failed: ' + cli.stderr)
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
    define: claudeMod(),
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
      env: {
        ...process.env,
        NODIA_ROOT: root,
        ORCA_BACKGROUND_LAUNCH: '1',
        NODIA_TEST_RUNTIME: join(out, 'runtime.cjs'),
        NODIA_TEST_AUTHORITY: join(out, 'authority.cjs'),
        NODIA_TEST_RELAY: join(out, 'relay.cjs'),
        NODIA_TEST_CLOUD: join(out, 'cloud.cjs'),
        NODIA_TEST_FAKE_CLAUDE: join(out, 'claude.cjs'),
        NODIA_TEST_APP: join(out, 'mobile'),
        NODIA_TEST_APP_NEXT: join(out, 'mobile-next'),
        NODIA_TEST_CLI: join(out, 'cli', 'nodia.cjs')
      }
    }
  )
  process.exitCode = run.status ?? 1
} finally {
  rmSync(out, { recursive: true, force: true })
}
