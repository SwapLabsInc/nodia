import { createInterface } from 'node:readline'
import { execFile } from 'node:child_process'
import { z } from 'zod'
import { accessResults } from './access/contract'
import { powerResults } from './power-contract'
import { portableResults } from './workspaces/schema'
import { request, refSchema } from './contract'
import type { capabilities, onboard } from './setup'
import type { activity, monitor } from './fleet'

export type Request = z.input<typeof request>
export type Transport = (json: string) => Promise<{ stdout: string; code: number | null }>
const checkpoint = z.object({ ref: refSchema, createdAt: z.number().int().positive() })
const connection = z
  .object({
    accessScope: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    instanceId: z.string().regex(/^[\w-]+\.[\w-]+$/),
    id: z.string(),
    workspaceId: z.string().regex(/^ws-[a-f0-9]{24}$/),
    directory: z.string().min(1),
    ssh: z.object({
      host: z.string().min(1),
      port: z.number().int().positive(),
      user: z.string().min(1),
      identityFile: z.string().min(1),
      proxyCommand: z.string().min(1)
    })
  })
  .refine((v) => v.id === v.instanceId)
const agent = z.enum(['signed_in', 'needs_login', 'unavailable', 'unknown'])
const auth = z.object({
  git: z.enum(['local', 'brokered', 'rejected', 'unknown']),
  claude: agent,
  codex: agent,
  actions: z.array(
    z.object({
      where: z.enum(['guest', 'host']),
      command: z.enum(['claude auth login', 'codex login --device-auth', 'gh auth login'])
    })
  )
})
const setting = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.array(z.string()),
  value: z.string(),
  revision: z.string(),
  choices: z.array(z.object({ value: z.string(), label: z.string() }))
})
const settings = z.object({ settings: z.array(setting), problem: z.string().optional() })
const schemas = {
  ...portableResults,
  ...accessResults,
  // Without the link for a request that said `link: false`.
  'access.pair.start': accessResults['access.pair.start'].partial({ link: true }),
  ...powerResults,
  'workspace.create': connection,
  'workspace.restore': connection,
  'workspace.connect': connection,
  'workspace.resume': connection,
  'workspace.identify': z.object({ workspaceId: z.string().regex(/^ws-[a-f0-9]{24}$/) }),
  'workspace.review': z.object({
    running: z.boolean(),
    git: z.object({ changes: z.boolean(), unpushed: z.boolean() }).nullish(),
    credentials: auth.optional(),
    checkpoints: z.array(checkpoint.extend({ instance: z.string(), available: z.boolean() }))
  }),
  'workspace.inspect': z.object({ changes: z.boolean(), unpushed: z.boolean() }),
  'credentials.status': auth,
  'credentials.install': z.strictObject({ verified: z.literal(true) }),
  'credentials.renew': auth,
  'checkpoint.create': checkpoint,
  'checkpoint.list': z.object({
    checkpoints: z.array(checkpoint.extend({ instance: z.string(), available: z.boolean() }))
  }),
  'workspace.pause': z.null(),
  'workspace.destroy': z.null(),
  'workspace.cancel': z.null(),
  'settings.list': settings,
  'settings.set': settings
}
const failure = z.object({ code: z.string(), remediation: z.string(), retryable: z.boolean() })
const envelope = z.discriminatedUnion('ok', [
  z.object({ version: z.literal(1), ok: z.literal(false), error: failure }),
  z.object({ version: z.literal(1), ok: z.literal(true), result: z.json() })
])
export type Result<M extends Request['method']> = M extends keyof typeof schemas
  ? z.output<(typeof schemas)[M]>
  : M extends 'checkpoint.remove'
    ? z.output<(typeof schemas)['checkpoint.list']>
    : M extends 'capabilities'
      ? ReturnType<typeof capabilities>
      : M extends 'workspace.activity'
        ? Awaited<ReturnType<typeof activity>>
        : M extends 'workspace.list' | `fleet.${string}`
          ? Awaited<ReturnType<typeof monitor>>
          : Awaited<ReturnType<typeof onboard>>

export class NodiaError extends Error {
  constructor(readonly detail: z.output<typeof failure>) {
    super(detail.remediation)
  }
}

// Hosts can supply a sandboxed process runner. No shell or IDE dependency is required.
export function createClient(transport: Transport) {
  return async function call<R extends Request>(input: R): Promise<Result<R['method']>> {
    const parsed = request.safeParse(input)
    if (!parsed.success) throw new Error('Invalid Nodia request')
    const json = JSON.stringify({ version: 1, ...parsed.data })
    if (Buffer.byteLength(json) > 1048576) throw new Error('Nodia request too large')
    const { stdout, code } = await transport(json)
    let value: unknown
    try {
      value = JSON.parse(stdout)
    } catch {
      throw new Error('Invalid Nodia response')
    }
    const reply = envelope.safeParse(value)
    if (!reply.success) throw new Error('Invalid Nodia response')
    if (!reply.data.ok) throw new NodiaError(reply.data.error)
    if (code !== 0) throw new Error('Nodia exited unexpectedly')
    const method =
      parsed.data.method === 'checkpoint.remove' ? 'checkpoint.list' : parsed.data.method
    const schema = schemas[method as keyof typeof schemas]
    if (!schema) {
      const value = reply.data.result
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('Invalid Nodia result')
      return value as Result<R['method']>
    }
    const result = schema.safeParse(reply.data.result)
    if (!result.success) throw new Error('Invalid Nodia result')
    return result.data as Result<R['method']>
  }
}

export function nodeClient(
  cli: string,
  options: {
    cwd?: string
    timeoutMs?: number
    signal?: AbortSignal
    onProgress?: (line: string) => void
  } = {}
) {
  return createClient(
    (json) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [cli, 'rpc'],
          {
            cwd: options.cwd,
            timeout: options.timeoutMs ?? 660000,
            signal: options.signal,
            maxBuffer: 1048576,
            encoding: 'utf8'
          },
          (error, stdout) => {
            if (error && typeof error.code !== 'number')
              reject(new Error('Nodia process interrupted. Check workspace inventory.'))
            else resolve({ stdout, code: error ? Number(error.code) : 0 })
          }
        )
        if (options.onProgress && child.stderr) {
          createInterface({ input: child.stderr }).on('line', (line) => {
            if (/^nodia: [A-Za-z0-9 ,.()/]{1,128}$/.test(line)) options.onProgress?.(line.slice(7))
          })
        }
        child.stdin?.on('error', () => reject(new Error('Nodia input closed')))
        child.stdin?.end(json)
      })
  )
}
