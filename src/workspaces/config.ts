import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { Fault } from '../errors'

const spec = z.strictObject({
  version: z.literal(1),
  workspace: z
    .strictObject({
      image: z
        .string()
        .max(255)
        .regex(/^[\w][\w./:@-]*$/)
        .optional(),
      cpu: z.number().int().min(1).max(32).optional(),
      memory: z
        .string()
        .regex(/^(?:[1-9]|[1-5]\d|6[0-4])GB$/)
        .optional()
    })
    .optional(),
  ports: z
    .array(z.number().int().min(1).max(65535))
    .max(32)
    .refine((p) => new Set(p).size === p.length)
    .optional(),
  setup: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(8192)
        .refine((s) => !s.includes('\0'))
    )
    .max(32)
    .optional()
})
export type Manifest = z.infer<typeof spec>

export function init(project: string) {
  const path = join(project, 'nodia.yaml')
  writeFileSync(
    path,
    `version: 1
# Optional container settings, for local Docker and SSH machines
# workspace:
#   image: node:24-bookworm
#   cpu: 2
#   memory: 4GB
# ports: [3000]
# Optional commands for any provider. Review before using --trust.
# setup:
#   - npm ci
`,
    { flag: 'wx' }
  )
  return path
}

export function manifest(project: string, provider: string, trust: boolean): Manifest {
  const path = join(project, 'nodia.yaml')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return { version: 1 }
  if (!file.isFile() || file.size > 65536)
    throw new Error('nodia.yaml must be a regular file up to 64 KiB')
  const doc = parseDocument(readFileSync(path, 'utf8'), {
    prettyErrors: false,
    strict: true,
    version: '1.2'
  })
  if (doc.errors.length || doc.warnings.length || doc.directives.yaml.version !== '1.2')
    throw new Error(
      'Invalid nodia.yaml. Use one YAML 1.2 document without custom tags or duplicate fields.'
    )
  const parsed = spec.safeParse(doc.toJS({ maxAliasCount: 0 }))
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(
      'Invalid nodia.yaml at ' +
        (issue.path.join('.') || 'root') +
        '. Use version 1 with workspace, ports or setup only.'
    )
  }
  const value = parsed.data
  if (provider === 'luxor' && (value.workspace || value.ports?.length))
    throw new Error(
      'workspace and ports only apply to containers. Use --ignore-config to skip nodia.yaml.'
    )
  if (!trust && (value.setup?.length || value.workspace || value.ports?.length))
    throw new Fault('approval_required')
  return value
}
