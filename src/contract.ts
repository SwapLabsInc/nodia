import { accessRequests } from './access/contract'
import { label } from './access/protocol/schema'
import { awayChoices, powerRequests } from './power-contract'
import { portableRequests } from './workspaces/schema'
import { z } from 'zod'
export const refSchema = z.string().regex(/^cp-[a-f0-9]{32}$/)
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const workspaceId = z.string().regex(/^ws-[0-9a-f]{24}$/)
const instance = z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/)
const target = z.union([z.strictObject({ workspaceId }), z.strictObject({ name })])
const active = z.array(instance)
const approval = z.string().regex(/^[a-f0-9]{64}$/)
const token = z.string().trim().min(1).max(520)
const agent = z.enum(['claude', 'codex'])
const accessToken = z
  .string()
  .max(64 * 1024)
  .regex(/^[^\s]+$/)
const email = z
  .string()
  .max(320)
  .regex(/^[^\s@]+@[^\s@]+$/)
const login = z.discriminatedUnion('agent', [
  z.strictObject({
    agent: z.literal('claude'),
    accessToken,
    email,
    expiresAt: z.number().int().positive(),
    accountUuid: name.optional(),
    organizationUuid: name.optional(),
    scopes: z.array(z.string().min(1).max(256)).max(64).optional(),
    subscriptionType: name.optional()
  }),
  z.strictObject({
    agent: z.literal('codex'),
    accessToken,
    email,
    idToken: accessToken,
    accountId: name
  })
])
export type Login = z.infer<typeof login>

const borrowing = z.strictObject({
  agents: z
    .array(agent)
    .min(1)
    .max(2)
    .refine((a) => new Set(a).size === a.length),
  acceptCredentialAccess: z.literal(true)
})
export const request = z.discriminatedUnion('method', [
  ...portableRequests,
  ...accessRequests,
  ...powerRequests,
  z.strictObject({
    method: z.literal('setup.updateRelay'),
    approval,
    acceptDisconnect: z.literal(true)
  }),
  z.strictObject({ method: z.literal('settings.list') }),
  z.strictObject({
    method: z.literal('settings.set'),
    id: z.string().regex(/^[a-z]{1,32}$/),
    value: z.string().regex(/^[a-z0-9]{1,32}$/),
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    // What the setting's `detail` says is accepted with the value.
    accept: z.literal(true)
  }),
  z.strictObject({ method: z.enum(['capabilities', 'setup.status']) }),
  z.strictObject({
    method: z.literal('setup.acceleration'),
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    acceptProxyAndCharges: z.boolean()
  }),
  z.strictObject({ method: z.literal('workspace.identify'), name }),
  z.strictObject({
    method: z.literal('auth.login'),
    login: z.union([z.strictObject({ token }), z.strictObject({ browser: z.literal(true) })]),
    disconnect: z.boolean()
  }),
  z.strictObject({ method: z.literal('auth.logout'), disconnect: z.boolean() }),
  z.strictObject({
    method: z.literal('setup.install'),
    acceptPlugin: z.literal(true),
    token: token.optional()
  }),
  z.strictObject({
    method: z.literal('setup.prepare'),
    acceptPlugin: z.literal(true),
    acceptCharges: z.literal(true)
  }),
  z.strictObject({
    method: z.literal('workspace.create'),
    target,
    operationId: name,
    borrowing: borrowing.optional(),
    trustedRepository: z.literal(true).optional(),
    // The plan is made again and has to be the one that was shown. Without an approval it may
    // not ask for any consent. `awayMs` is the running time the person saw.
    setup: z
      .strictObject({
        approval: approval.optional(),
        awayMs: z.literal([...awayChoices]).optional(),
        acceptPlugin: z.literal(true),
        acceptCharges: z.literal(true)
      })
      .optional(),
    size: name.optional(),
    // The name a person gave the workspace. Only ever shown.
    label: label.optional()
  }),
  z.strictObject({ method: z.literal('checkpoint.list'), target }),
  z.strictObject({
    method: z.literal('checkpoint.remove'),
    target,
    ref: refSchema,
    confirm: z.literal(true)
  }),
  z.strictObject({
    method: z.literal('checkpoint.create'),
    target,
    expected: instance,
    acceptSnapshot: z.literal(true)
  }),
  z.strictObject({
    method: z.literal('workspace.restore'),
    target,
    expected: instance,
    ref: refSchema,
    operationId: name,
    acceptSnapshot: z.literal(true),
    acceptCharges: z.literal(true),
    size: name.optional()
  }),
  z.strictObject({
    method: z.literal('credentials.install'),
    target,
    expected: instance,
    login,
    acceptCredentialAccess: z.literal(true)
  }),
  z.strictObject({
    method: z.literal('credentials.renew'),
    target,
    expected: instance,
    agent,
    acceptCredentialAccess: z.literal(true)
  }),
  z.strictObject({
    method: z.enum(['credentials.status', 'workspace.inspect', 'workspace.review']),
    target,
    expected: instance
  }),
  z.strictObject({ method: z.literal('workspace.cancel'), target, operationId: name }),
  z.strictObject({
    method: z.literal('workspace.resume'),
    target,
    expected: instance,
    label: label.optional()
  }),
  z.strictObject({
    method: z.enum(['workspace.connect', 'workspace.pause', 'workspace.destroy']),
    target,
    expected: instance
  }),
  z.strictObject({ method: z.literal('workspace.activity'), active }),
  z.strictObject({ method: z.literal('workspace.list'), known: z.boolean().optional() }),
  z.strictObject({ method: z.literal('fleet.tick'), active, known: z.boolean().optional() }),
  z.strictObject({
    method: z.literal('fleet.discard'),
    id: instance,
    confirmLossOfWork: z.literal(true)
  }),
  z.strictObject({ method: z.literal('fleet.pauseAll') }),
  z.strictObject({
    method: z.enum(['fleet.reconnect', 'fleet.pause', 'fleet.destroy']),
    id: instance
  }),
  z.strictObject({
    method: z.literal('fleet.extend'),
    id: instance,
    limitAt: z.number().int().positive()
  })
])
