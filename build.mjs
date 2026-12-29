import { build } from 'esbuild'
import { chmod } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('.', import.meta.url))
const outfile = resolve(process.argv[2] || resolve(root, 'dist'), 'nodia.cjs')
await build({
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
