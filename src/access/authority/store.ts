import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { durable } from '../local/files'
import { operationId, operationState, target } from '../protocol/schema'

const time = z.number().int().nonnegative()
const lease = z.strictObject({
  ...target.shape,
  instance: z.string(),
  node: z.string(),
  // Raised whenever another writer takes over. A decision made under an older epoch is dropped.
  epoch: z.number().int().nonnegative(),
  state: z.enum(['armed', 'pausing', 'paused']),
  idleAt: time,
  limitAt: time,
  // Nothing extends past this, whatever a runtime reports.
  budgetAt: time,
  // The deadline last confirmed by the provider.
  appliedAt: time,
  workingAt: time.optional(),
  protected: z.enum(['active', 'none', 'lost']),
  sequence: z.number().int().nonnegative(),
  ended: z.enum(['idle', 'budget']).optional(),
  // Until then the owner's computer may change the machine, and this service will not.
  ownerUntil: time.optional(),
  // The owner started or extended it by hand, which begins a new budget when its turn ends.
  fresh: z.boolean().optional(),
  // When the owner's directory stopped listing it. The lease waits here in case that was a mistake.
  lostAt: time.optional()
})
export type Lease = z.infer<typeof lease>
const operation = z.strictObject({
  operation: operationId,
  ...target.shape,
  device: z.string(),
  fingerprint: z.string(),
  state: operationState,
  reason: z.string().max(200).optional(),
  mayBeBilling: z.boolean(),
  deadline: time.optional(),
  createdAt: time,
  updatedAt: time,
  // On disk before the provider is asked. From then on a missing answer is never an empty one.
  submittedAt: time.optional()
})
export type Operation = z.infer<typeof operation>
const file = z.strictObject({
  version: z.literal(1),
  highestTime: time,
  leases: z.record(z.string(), lease),
  operations: z.record(operationId, operation)
})
export type Ledger = z.infer<typeof file>

// Another backend only has to keep this promise: a returned `save` survives a crash.
export type Store = { read: () => Ledger; save: (ledger: Ledger) => void }

export function memoryStore(): Store {
  let text = JSON.stringify({ version: 1, highestTime: 0, leases: {}, operations: {} })
  return { read: () => file.parse(JSON.parse(text)), save: (l) => void (text = JSON.stringify(l)) }
}
export function fileStore(directory: string): Store {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'ledger.json')
  if (!existsSync(path))
    durable(path, JSON.stringify({ version: 1, highestTime: 0, leases: {}, operations: {} }))
  return {
    read: () => file.parse(JSON.parse(readFileSync(path, 'utf8'))),
    save: (ledger) => durable(path, JSON.stringify(file.parse(ledger)))
  }
}
