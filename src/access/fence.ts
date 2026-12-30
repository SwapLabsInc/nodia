import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { atomic } from '../acceleration'
import { Fault } from '../errors'
import { exclusive } from '../policy'
import { key, target } from './protocol/schema'

// Instances whose lease an independent authority currently holds. Every local path that can pause,
// resume, extend, replace or destroy an instance asks first, so that each one has a single writer.
const delegation = z.strictObject({
  ...target.shape,
  instance: z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/),
  authority: key,
  epoch: z.number().int().nonnegative()
})
export type Delegation = z.infer<typeof delegation>
const file = z.strictObject({ version: z.literal(1), delegations: z.array(delegation).max(256) })

const root = join(homedir(), '.nodia', 'access')
const path = join(root, 'delegations.json')

export function delegations(): Delegation[] {
  // An unreadable file throws. Guessing "not delegated" could put two writers on one instance.
  if (!existsSync(path)) return []
  try {
    return file.parse(JSON.parse(readFileSync(path, 'utf8'))).delegations
  } catch {
    throw new Fault('delegations')
  }
}
export const delegationOf = (instance: string) => delegations().find((d) => d.instance === instance)

export async function changeDelegations(change: (current: Delegation[]) => Delegation[]) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return exclusive(path, async () => {
    const next = change(delegations())
    if (new Set(next.map((d) => d.instance)).size !== next.length)
      throw new Error('An instance can only have one authority')
    atomic(path, file.parse({ version: 1, delegations: next }))
    return next
  })
}
