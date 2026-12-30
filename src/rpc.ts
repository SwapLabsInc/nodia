import { writeSync } from 'node:fs'
import { supportsAgentBox } from './runtime'
import { launchSetup, configureAcceleration, updateRelay } from './launch'
import { access } from './access/owner'
import { scheduleSync } from './access/owner/schedule'
import { power } from './power'
import { portable } from './workspaces/service'
import { request, type Login } from './contract'
import { z } from 'zod'
import { failure, Fault } from './errors'
import { machineFor, machineName, workspaceId as logicalId } from './identity'
import { activity, monitor } from './fleet'
import { onboard, capabilities } from './setup'
import { settings } from './settings'
import { resources } from './policy'

export type WorkspaceCommand = {
  mode: string
  name: string
  expected?: { boxId: string; sandboxId: string }
  size?: string
  operationId?: string
  agent?: 'claude' | 'codex'
  trustedRepository?: boolean
  login?: Login
  borrowCredentials?: string[]
  ref?: string
  // The running time that was approved for a new VM. Without it the setting is read.
  awayMs?: number
  label?: string
}
type Workspace = (input: WorkspaceCommand) => Promise<unknown>

async function dispatch(r: z.infer<typeof request>, workspace: Workspace) {
  // Phones learn about it afterwards. The caller never waits for that and never sees it fail.
  async function changed(input: WorkspaceCommand) {
    const result = await workspace(input)
    scheduleSync()
    return result
  }
  switch (r.method) {
    case 'providers.list':
    case 'portable.list':
    case 'portable.up':
    case 'portable.pause':
    case 'portable.resume':
    case 'portable.destroy':
      return portable(r)
    case 'access.pair.start': {
      const result = await access(r)
      if (r.link !== false || !result || typeof result !== 'object') return result
      const { link: _, ...shown } = result as { link?: string }
      return shown
    }
    case 'access.capabilities':
    case 'access.pair.status':
    case 'access.pair.approve':
    case 'access.pair.cancel':
    case 'access.devices.list':
    case 'access.devices.revoke':
    case 'access.list':
    case 'access.enroll':
    case 'access.sync':
    case 'access.disable':
      return access(r)
    case 'power.get':
    case 'power.set':
      return power(r)
    case 'settings.list':
    case 'settings.set':
      return settings(r)
    case 'capabilities':
      return capabilities()
    case 'workspace.identify':
      return { workspaceId: logicalId(machineName(r.name)) }
    case 'setup.updateRelay':
      await updateRelay(r.approval)
      return onboard('status', ['--json'], {})
    case 'setup.acceleration':
      await configureAcceleration(r.revision, r.acceptProxyAndCharges)
      return onboard('status', ['--json'], {})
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
    case 'fleet.discard':
    case 'fleet.reconnect':
    case 'fleet.extend':
      return monitor({
        action: r.method.slice(6),
        id: r.id,
        confirmLossOfWork: 'confirmLossOfWork' in r ? r.confirmLossOfWork : undefined,
        limitAt: 'limitAt' in r ? r.limitAt : undefined
      })
    default: {
      const name =
        'name' in r.target ? machineName(r.target.name) : machineFor(r.target.workspaceId)
      if (r.method === 'workspace.create') {
        const size = resources(r.size)
        const approved = r.setup && (await launchSetup(r.setup.approval, r.size, r.setup.awayMs))
        return changed({
          mode: 'create',
          name,
          size,
          awayMs: approved?.awayMs,
          label: r.label,
          trustedRepository: r.trustedRepository,
          borrowCredentials: r.borrowing?.agents,
          operationId: r.operationId
        })
      }
      if (r.method === 'workspace.cancel')
        return changed({ mode: 'destroy', name, operationId: r.operationId })
      if (r.method === 'checkpoint.list' || r.method === 'checkpoint.remove')
        return workspace({ mode: r.method, name, ref: 'ref' in r ? r.ref : undefined })
      const [boxId, sandboxId] = r.expected.split('.')
      const lifecycle = [
        'workspace.pause',
        'workspace.resume',
        'workspace.restore',
        'workspace.destroy'
      ]
      return (lifecycle.includes(r.method) ? changed : workspace)({
        mode: r.method.replace(/^workspace\./, ''),
        name,
        expected: { boxId, sandboxId },
        ref: 'ref' in r ? r.ref : undefined,
        agent: 'agent' in r ? r.agent : undefined,
        login: r.method === 'credentials.install' ? r.login : undefined,
        label: r.method === 'workspace.resume' ? r.label : undefined,
        ...(r.method === 'workspace.restore'
          ? { operationId: r.operationId, size: resources(r.size) }
          : {})
      })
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
  let answered = false
  // Something that was left running can fail by itself and end this process. Whoever asked still gets
  // an answer that they can show, and nothing of the error.
  process.once('uncaughtException', () => {
    if (!answered) {
      const code = supportsAgentBox(process.versions.node) ? 'crashed' : 'node_version'
      const error = failure(new Fault(code), false)
      writeSync(1, JSON.stringify({ version: 1, ok: false, error }) + '\n')
      process.exitCode = 1
    }
    process.exit()
  })
  try {
    if (extraArgs) throw new Fault('invalid_request')
    const input = await readRequest()
    readOnly = [
      'providers.list',
      'portable.list',
      'power.get',
      'settings.list',
      'access.capabilities',
      'access.pair.status',
      'access.devices.list',
      'access.list',
      'capabilities',
      'setup.status',
      'workspace.list',
      'workspace.connect',
      'workspace.inspect',
      'credentials.status',
      'checkpoint.list'
    ].includes(input.method)
    const result = await dispatch(input, workspace)
    answered = true
    console.log(JSON.stringify({ version: 1, ok: true, result: result ?? null }))
  } catch (error) {
    answered = true
    // SDK exceptions and validation details can contain credentials or fragments of stdin.
    console.log(JSON.stringify({ version: 1, ok: false, error: failure(error, readOnly) }))
    process.exitCode = 1
  }
}
