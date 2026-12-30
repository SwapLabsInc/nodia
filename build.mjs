import { build } from 'esbuild'
import { z } from 'zod'
import { chmod, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { buildApp } from './apps/mobile/build.mjs'
import { claudeMod } from './src/access/runtime/chat/claude-mod/files.mjs'

const root = fileURLToPath(new URL('.', import.meta.url))
const outdir = resolve(process.argv[2] || resolve(root, 'dist'))
const outfile = resolve(outdir, 'nodia.cjs')
const image = process.argv[3]
  ? z
      .strictObject({
        ref: z.string().regex(/^[a-z0-9-]+\/nodia-base@sha256:[a-f0-9]{64}$/),
        owner: z.string().min(1),
        imageId: z.string().min(1),
        snapshotId: z.string().min(1)
      })
      .parse(JSON.parse(await readFile(process.argv[3], 'utf8')))
  : null
const steps = z
  .array(z.strictObject({ name: z.string().regex(/^[a-z0-9-]+$/), command: z.string().min(1) }))
  .parse(JSON.parse(process.env.NODIA_IMAGE_STEPS ?? '[]'))
const hook = await build({
  entryPoints: [resolve(root, 'src/seed-provider.ts')],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  packages: 'external',
  write: false
})
const program = {
  absWorkingDir: root,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'none'
}
const runtime = await build({
  ...program,
  // The mod travels inside the guest program, which writes it out where Claude Code is started.
  define: claudeMod(),
  entryPoints: [resolve(root, 'src/access/runtime/main.ts')],
  write: false
})
await build({
  define: {
    NODIA_GIT_SHIM: JSON.stringify(await readFile(resolve(root, 'src/git-shim.sh'), 'utf8')),
    NODIA_IMAGE_STEPS: JSON.stringify(steps),
    NODIA_RELEASE_IMAGE: JSON.stringify(image),
    NODIA_SEED_MODULE: JSON.stringify(hook.outputFiles[0].text),
    // The CLI ships as one file, so the guest program travels inside it.
    NODIA_RUNTIME: JSON.stringify(runtime.outputFiles[0].text)
  },
  absWorkingDir: root,
  entryPoints: [resolve(root, 'src/main.ts')],
  outfile,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
  banner: { js: '#!/usr/bin/env node' }
})
await chmod(outfile, 0o755)
console.log(outfile)

// Embedders such as Orca pass an output directory and only need the CLI above.
if (!process.argv[2]) {
  await build({
    ...program,
    entryPoints: {
      'nodia-relay': resolve(root, 'src/access/relay/main.ts'),
      'nodia-authority': resolve(root, 'src/access/authority/main.ts'),
      'nodia-store': resolve(root, 'src/access/cold/main.ts')
    },
    outdir,
    outExtension: { '.js': '.cjs' }
  })
  const app = resolve(outdir, 'mobile')
  const { version } = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const { bytes } = await buildApp(app, { version })
  console.log(app + ' (' + Math.round(bytes / 1024) + ' KB)')
}
