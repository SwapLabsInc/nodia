import { z } from 'zod'

export const host = z
  .string()
  .max(255)
  .regex(/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
export const workspaceName = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/)
const workspaceId = z.string().regex(/^ws-[0-9a-f]{24}$/)
const provider = z.enum(['docker', 'ssh', 'luxor'])
export const state = z.enum(['creating', 'setting-up', 'running', 'paused'])
const summary = z.strictObject({
  name: workspaceName,
  workspaceId,
  provider,
  state,
  createdAt: z.number().int().positive()
})
export const portableResults = {
  'providers.list': z.array(z.strictObject({ provider, pause: z.boolean(), charges: z.boolean() })),
  'portable.list': z.array(summary),
  'portable.up': summary,
  'portable.pause': summary,
  'portable.resume': summary,
  'portable.destroy': z.null()
}
export const upRequest = z.strictObject({
  method: z.literal('portable.up'),
  name: workspaceName,
  provider: provider.optional(),
  host: host.optional(),
  size: z.enum(['small', 'medium', 'large']).optional(),
  acceptCharges: z.literal(true).optional(),
  trust: z.literal(true).optional(),
  ignoreConfig: z.literal(true).optional()
})
export const portableRequests = [
  z.strictObject({ method: z.enum(['providers.list', 'portable.list']) }),
  upRequest,
  z.strictObject({
    method: z.literal('portable.pause'),
    name: workspaceName,
    expected: workspaceId
  }),
  z.strictObject({
    method: z.literal('portable.resume'),
    name: workspaceName,
    expected: workspaceId,
    acceptCharges: z.literal(true).optional()
  }),
  z.strictObject({
    method: z.literal('portable.destroy'),
    name: workspaceName,
    expected: workspaceId,
    confirmLossOfWork: z.literal(true)
  })
] as const
export type PortableRequest = z.infer<(typeof portableRequests)[number]>
export type Up = z.infer<typeof upRequest>
