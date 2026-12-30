import { z } from 'zod'
import { key, label, networkId, relayUrl, row, scope, target, tombstone } from './protocol/schema'

const time = z.number().int().positive()
const workspace = target.shape.workspace
// Clients such as Orca know better names than the hashed ones Nodia stores for their workspaces.
const labels = z.array(z.strictObject({ workspace, label })).max(256).optional()
const invitation = z.string().regex(/^iv-[a-f0-9]{32}$/)
const scopes = z
  .array(scope)
  .min(1)
  .max(3)
  .refine((s) => new Set(s).size === s.length && s.includes('inventory'))

// Owner-only. These run on the owner's computer through `nodia rpc`. No remote peer can reach them.
export const accessRequests = [
  z.strictObject({
    method: z.enum(['access.capabilities', 'access.devices.list', 'access.list', 'access.sync'])
  }),
  z.strictObject({
    method: z.literal('access.pair.start'),
    // Remembered after the first use. Nodia has no hosted default.
    relay: relayUrl.optional(),
    app: relayUrl.optional(),
    labels,
    // The two choices offered. `all` also covers workspaces created later.
    include: z.enum(['all', 'selected']),
    workspaces: z.array(workspace).max(256).optional(),
    // A client that only shows the code asks not to be handed the secret as text at all. Its
    // answer is this one without `link`.
    link: z.literal(false).optional()
  }),
  z.strictObject({ method: z.enum(['access.pair.status', 'access.pair.cancel']), invitation }),
  z.strictObject({
    method: z.literal('access.pair.approve'),
    invitation,
    // Typed or confirmed by a person who compared both screens.
    verification: z.string().regex(/^\d{6}$/),
    scopes,
    acceptShellAccess: z.literal(true).optional()
  }),
  z.strictObject({ method: z.literal('access.devices.revoke'), device: key }),
  z.strictObject({
    method: z.literal('access.enroll'),
    workspaces: z.array(workspace).max(256).optional(),
    labels
  }),
  z.strictObject({ method: z.literal('access.disable'), confirm: z.literal(true) })
] as const
export type AccessRequest = z.infer<(typeof accessRequests)[number]>

const replication = z.strictObject({
  revision: z.number().int().nonnegative(),
  // Runtimes that have written this revision to disk and said so.
  acknowledged: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  // False means that losing this computer now would leave phones with only what they have cached.
  independentCopy: z.boolean()
})
const device = z.strictObject({
  device: key,
  label,
  platform: label,
  scopes,
  pairedAt: time,
  until: time,
  revocation: z.enum(['pending', 'acknowledged']).optional()
})
const enrollment = z.strictObject({
  workspace,
  label,
  state: z.enum(['enrolled', 'deferred', 'excluded', 'failed', 'stale']),
  reason: z.string().max(200).optional()
})
export const accessResults = {
  'access.capabilities': z.strictObject({
    protocol: z.literal(1),
    enabled: z.boolean(),
    // Worked out from local records only, so it answers at once. Starting to pair checks for real.
    pairing: z.enum(['ready', 'needs_app', 'needs_workspace']),
    network: networkId.optional(),
    relay: relayUrl.optional(),
    app: relayUrl.optional(),
    wake: z.boolean(),
    idle: z.boolean()
  }),
  'access.pair.start': z.strictObject({
    invitation,
    expiresAt: time,
    // Secret until used. Show it as a QR code. Never log, copy or store it.
    link: z.string().max(2048),
    // The same link as an SVG path, so a UI does not need its own QR encoder.
    qr: z.strictObject({ size: z.number().int().positive(), path: z.string().max(64_000) }),
    // Only with a relay. A short code has no room for the address of a workspace.
    code: z
      .string()
      .regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
      .optional(),
    preview: z.array(enrollment).max(256)
  }),
  'access.pair.status': z.strictObject({
    invitation,
    state: z.enum(['waiting', 'verify', 'paired', 'expired', 'cancelled', 'failed']),
    expiresAt: time,
    candidate: z
      .strictObject({
        label,
        platform: label,
        verification: z.string().regex(/^\d{6}$/),
        // The Tailscale account the phone is signed in to, when it is the one this computer uses.
        account: label.optional()
      })
      .optional(),
    device: key.optional(),
    reason: z.string().max(200).optional()
  }),
  'access.pair.approve': z.strictObject({ device: key, replication }),
  'access.pair.cancel': z.null(),
  'access.devices.list': z.array(device).max(64),
  'access.devices.revoke': z.strictObject({ device, replication }),
  'access.list': z.strictObject({
    enrollment: z.array(enrollment).max(256),
    rows: z.array(row).max(256),
    tombstones: z.array(tombstone).max(256),
    replication
  }),
  'access.enroll': z.strictObject({ enrollment: z.array(enrollment).max(256), replication }),
  'access.sync': z.strictObject({ replication }),
  'access.disable': z.strictObject({ removed: z.array(workspace), pending: z.array(workspace) })
}
export type AccessResult<M extends keyof typeof accessResults> = z.infer<(typeof accessResults)[M]>
