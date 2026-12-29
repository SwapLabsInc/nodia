import { nodeClient } from '../sdk'
import { ssh, word, type Handle, type Provider } from './provider'
import { localHub } from '../hub'
import { checkRemote } from '../seed-plan'
import { quote } from '../identity'

export async function luxorTarget(): Promise<Handle<'luxor'>> {
  checkRemote(process.cwd())
  await localHub().doctor(AbortSignal.timeout(10000))
  return { provider: 'luxor' }
}

export function luxor(handle: Handle<'luxor'>, workspaceId: string, size?: string): Provider {
  const call = nodeClient(process.argv[1])
  const target = { workspaceId }
  function current() {
    if (!handle.instance)
      throw new Error('Incomplete Luxor creation. Check the fleet before cleanup.')
    return { target, expected: handle.instance }
  }
  return {
    seed: 'managed',
    async create() {
      const ready = await call({
        method: 'workspace.create',
        target,
        operationId: workspaceId,
        size
      })
      if (ready.workspaceId !== workspaceId) throw new Error('Unexpected Luxor workspace identity.')
      handle.instance = ready.instanceId
    },
    async command(script, tty = script === undefined) {
      const { ssh: connection, directory } = await call({
        method: 'workspace.connect',
        ...current()
      })
      return {
        luxorProxy: true,
        ...ssh(
          connection.user + '@' + connection.host,
          'cd ' +
            quote(directory) +
            ' && ' +
            (script === undefined ? 'exec /bin/sh -i' : 'exec /bin/sh -c ' + word(script)),
          tty,
          [
            '-F',
            'none',
            '-i',
            connection.identityFile,
            '-p',
            String(connection.port),
            '-o',
            'IdentitiesOnly=yes',
            '-o',
            'ProxyCommand=' + connection.proxyCommand
          ]
        )
      }
    },
    async pause() {
      await call({ method: 'workspace.pause', ...current() })
    },
    async resume() {
      await call({ method: 'workspace.resume', ...current() })
    },
    async destroy() {
      if (handle.instance) await call({ method: 'workspace.destroy', ...current() })
      else await call({ method: 'workspace.cancel', target, operationId: workspaceId })
    }
  }
}
