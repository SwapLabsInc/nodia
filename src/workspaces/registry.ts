import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { z } from 'zod'
import { atomic } from '../acceleration'
import { exclusive } from '../policy'

import { host, state, workspaceName } from './schema'
const socket = z.string().regex(/^unix:\/\/\/[^\r\n\0]+$/)
const container = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional()
const target = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('docker'), socket, container }),
  // Without a socket it is a directory in the account's home, from before SSH machines ran containers.
  z
    .strictObject({ provider: z.literal('ssh'), host, socket: socket.optional(), container })
    .refine((t) => t.socket !== undefined || t.container === undefined),
  z.strictObject({
    provider: z.literal('luxor'),
    instance: z
      .string()
      .regex(/^[\w-]{1,128}\.[\w-]{1,128}$/)
      .optional()
  })
])
const record = z.strictObject({
  version: z.literal(1),
  name: workspaceName,
  workspaceId: z.string().regex(/^ws-[0-9a-f]{24}$/),
  project: z.string().refine(isAbsolute),
  createdAt: z.number().int().positive(),
  state,
  target
})
export type Entry = z.infer<typeof record>
export type Target = Entry['target']
const root = join(homedir(), '.nodia', 'workspaces')
function file(name: string) {
  if (!workspaceName.safeParse(name).success)
    throw new Error('Invalid workspace name. Use letters, numbers, underscores or hyphens.')
  return join(root, name + '.json')
}
export function lookup(name: string) {
  const path = file(name)
  if (!existsSync(path)) return
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    /* Not a record at all. */
  }
  const read = record.safeParse(value)
  if (!read.success) {
    const version = (value as { version?: unknown } | null)?.version
    throw new Error(
      typeof version === 'number' && version > 1
        ? `A newer Nodia made the record of workspace ${name}. Update Nodia to use it.`
        : `The record of workspace ${name} is damaged: ${path}. Restore that file, or move it away to use the name again.`
    )
  }
  if (read.data.name !== name) throw new Error('Workspace registry name mismatch')
  return read.data
}
const names = () =>
  existsSync(root)
    ? readdirSync(root)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => f.slice(0, -5))
    : []
export function inventory() {
  return names().flatMap((name) => lookup(name) ?? [])
}
// Only for a question whose answer no record that cannot be read may hold up. What somebody acts
// on comes from `inventory`, where a damaged record is an error.
export function readable() {
  return names().flatMap((name) => {
    try {
      return lookup(name) ?? []
    } catch {
      return []
    }
  })
}
export function locked<T>(name: string, task: () => Promise<T>) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return exclusive(file(name), task)
}
export function save(entry: Entry) {
  atomic(file(entry.name), record.parse(entry))
}
export function remove(entry: Entry) {
  const current = lookup(entry.name)
  if (current?.workspaceId !== entry.workspaceId) throw new Error('Workspace was replaced')
  unlinkSync(file(entry.name))
}
