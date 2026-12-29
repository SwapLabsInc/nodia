import { z } from 'zod'
import { failure, Fault } from './errors'
import { machineFor, machineName, workspaceId as logicalId } from './identity'
import { activity, monitor } from './fleet'
import { onboard, capabilities } from './setup'
import { resources } from './policy'

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const workspaceId = z.string().regex(/^ws-[0-9a-f]{24}$/)
const instance = z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/)
const target = z.union([z.strictObject({ workspaceId }), z.strictObject({ name })])
const active = z.array(instance)
const token = z.string().trim().min(1).max(520)
const request = z.discriminatedUnion('method', [
  z.strictObject({ method: z.enum(['capabilities', 'setup.status']) }),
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
    size: name.optional()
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
export type WorkspaceCommand = {
  mode: string
  name: string
  expected?: { boxId: string; sandboxId: string }
  size?: string
  operationId?: string
}
type Workspace = (input: WorkspaceCommand) => Promise<unknown>

async function dispatch(r: z.infer<typeof request>, workspace: Workspace) {
  switch (r.method) {
    case 'capabilities':
      return capabilities()
    case 'workspace.identify':
      return { workspaceId: logicalId(machineName(r.name)) }
    case 'setup.status':
      return onboard('status', ['--json'], {})
    case 'auth.login': {
      const key = 'token' in r.login ? r.login.token : undefined
      return onboard(
        'login',
        [
          'tenki',
          '--json',
          key ? '--token-stdin' : '--browser',
          ...(r.disconnect ? ['--stop-hub'] : [])
        ],
        { token: key }
      )
    }
    case 'auth.logout':
      return onboard('logout', ['tenki', '--json', ...(r.disconnect ? ['--stop-hub'] : [])], {})
    case 'setup.install':
      return onboard(
        'setup',
        ['--json', '--accept-plugin', ...(r.token ? ['--token-stdin'] : [])],
        { token: r.token }
      )
    case 'setup.prepare':
      return onboard('setup', ['--json', '--accept-plugin', '--prepare'], {})
    case 'workspace.activity':
      return activity(r.active)
    case 'workspace.list':
      return monitor({ action: 'list', known: r.known })
    case 'fleet.tick':
      return monitor({ action: 'tick', active: r.active, known: r.known })
    case 'fleet.pauseAll':
      return monitor({ action: 'pauseAll' })
    case 'fleet.pause':
    case 'fleet.destroy':
    case 'fleet.reconnect':
    case 'fleet.extend':
      return monitor({
        action: r.method.slice(6),
        id: r.id,
        limitAt: 'limitAt' in r ? r.limitAt : undefined
      })
    default: {
      const name =
        'name' in r.target ? machineName(r.target.name) : machineFor(r.target.workspaceId)
      if (r.method === 'workspace.create')
        return workspace({
          mode: 'create',
          name,
          size: resources(r.size),
          operationId: r.operationId
        })
      if (r.method === 'workspace.cancel')
        return workspace({ mode: 'destroy', name, operationId: r.operationId })
      const [boxId, sandboxId] = r.expected.split('.')
      return workspace({ mode: r.method.slice(10), name, expected: { boxId, sandboxId } })
    }
  }
}

async function readRequest() {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Fault('invalid_request')
    chunks.push(chunk)
  }
  try {
    const { version, ...body } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (version !== 1) throw new Fault('unsupported_version')
    return request.parse(body)
  } catch (error) {
    if (error instanceof Fault) throw error
    throw new Fault('invalid_request')
  }
}

export async function rpc(workspace: Workspace, extraArgs: boolean) {
  let readOnly = false
  try {
    if (extraArgs) throw new Fault('invalid_request')
    const input = await readRequest()
    readOnly = ['capabilities', 'setup.status', 'workspace.list', 'workspace.connect'].includes(
      input.method
    )
    const result = await dispatch(input, workspace)
    console.log(JSON.stringify({ version: 1, ok: true, result: result ?? null }))
  } catch (error) {
    // SDK exceptions and validation details can contain credentials or fragments of stdin.
    console.log(JSON.stringify({ version: 1, ok: false, error: failure(error, readOnly) }))
    process.exitCode = 1
  }
}
