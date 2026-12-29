import { portableRequests } from './workspaces/schema'
import { z } from 'zod'
export const refSchema = z.string().regex(/^cp-[a-f0-9]{32}$/)
const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const workspaceId = z.string().regex(/^ws-[0-9a-f]{24}$/)
const instance = z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/)
const target = z.union([z.strictObject({ workspaceId }), z.strictObject({ name })])
const active = z.array(instance)
const token = z.string().trim().min(1).max(520)
const agent = z.enum(['claude', 'codex'])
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
    setup: z
      .strictObject({
        approval: z.string().regex(/^[a-f0-9]{64}$/),
        acceptPlugin: z.literal(true),
        acceptCharges: z.literal(true)
      })
      .optional(),
    size: name.optional()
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
    method: z.enum([
      'workspace.connect',
      'workspace.pause',
      'workspace.resume',
      'workspace.destroy'
    ]),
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
