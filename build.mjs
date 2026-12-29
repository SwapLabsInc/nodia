import { build } from 'esbuild'
import { z } from 'zod'
import { chmod, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('.', import.meta.url))
const outfile = resolve(process.argv[2] || resolve(root, 'dist'), 'nodia.cjs')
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
await build({
  define: { NODIA_RELEASE_IMAGE: JSON.stringify(image) },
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
