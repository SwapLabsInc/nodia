import { checkout, execute, type Command, type Provider, type Handle } from './provider'

function docker(args: string[]): Command {
  return { program: 'docker', args }
}

export function dockerTarget(): Handle<'docker'> {
  const context = process.env.DOCKER_CONTEXT
  const socket =
    (!context && process.env.DOCKER_HOST) ||
    execute(
      docker([
        'context',
        'inspect',
        '--format',
        '{{.Endpoints.docker.Host}}',
        ...(context ? ['--', context] : [])
      ])
    ).text
  if (!/^unix:\/\/\/[^\r\n\0]+$/.test(socket))
    throw new Error('Docker requires a local Unix socket. Select a local context.')
  execute(docker(['--host', socket, 'version', '--format', '{{.Server.Version}}']), {
    timeout: 15000
  })
  return { provider: 'docker', socket }
}

export function container(target: Handle<'docker'>, id: string): Provider {
  const name = 'nodia-' + id
  const label = 'io.swaplabs.nodia.workspace'
  const cmd = (...args: string[]) => docker(['--host', target.socket, ...args])
  const run = (...args: string[]) => execute(cmd(...args)).text
  function inspect() {
    const value = run(
      'container',
      'inspect',
      '--format',
      `{{.Id}} {{index .Config.Labels "${label}"}} {{.State.Status}}`,
      target.container ?? name
    )
    const [key, owner, state] = value.split(' ')
    if (
      !/^[a-f0-9]{64}$/.test(key) ||
      owner !== id ||
      (target.container && target.container !== key)
    )
      throw new Error('Docker workspace identity mismatch.')
    return { key, state }
  }
  return {
    seed: 'git',
    async create({ workspace, ports }, seed) {
      const image = workspace?.image ?? 'node:24-bookworm'
      const key = execute(
        cmd(
          'create',
          '--label',
          label + '=' + id,
          '--name',
          name,
          '--init',
          '--workdir',
          '/workspace',
          '--security-opt',
          'no-new-privileges',
          '--cap-drop',
          'ALL',
          '--pids-limit',
          '512',
          '--cpus',
          String(workspace?.cpu ?? 2),
          '--memory',
          (workspace?.memory ?? '4GB').slice(0, -1).toLowerCase(),
          ...(ports ?? []).flatMap((p) => ['--publish', `127.0.0.1:${p}:${p}`]),
          '--entrypoint',
          '/bin/sh',
          image,
          '-c',
          'while :; do sleep 3600; done'
        ),
        { timeout: 600000 }
      ).text
      if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Cannot verify Docker container ID.')
      target.container = key
      inspect()
      run('start', key)
      execute(cmd('exec', '-i', key, '/bin/sh', '-c', checkout), { input: seed })
    },
    async command(script, tty = script === undefined) {
      const { key, state } = inspect()
      if (state !== 'running') throw new Error('Run nodia resume first.')
      return cmd(
        'exec',
        '-i',
        ...(tty && process.stdin.isTTY ? ['-t'] : []),
        key,
        '/bin/sh',
        ...(script === undefined ? [] : ['-c', script])
      )
    },
    async pause() {
      const { key, state } = inspect()
      if (state !== 'paused') run('pause', key)
    },
    async resume() {
      const { key, state } = inspect()
      if (state === 'paused') run('unpause', key)
      else if (state !== 'running') run('start', key)
    },
    async destroy() {
      if (
        !run(
          'ps',
          '-aq',
          '--no-trunc',
          '--filter',
          target.container ? 'id=' + target.container : 'name=^/' + name + '$'
        )
      )
        return
      const { key } = inspect()
      run('rm', '--force', '--volumes', key)
    }
  }
}
