import { randomInt } from 'node:crypto'
import { z } from 'zod'
import {
  attempt,
  checkout,
  execute,
  settled,
  ssh,
  word,
  type Command,
  type Provider
} from './provider'

// Where `docker` runs: on this computer, or on a machine reached over SSH.
export type Engine = {
  host?: string
  docker: (args: string[], terminal?: boolean) => Command
  // A script on the machine that has the engine, outside every container.
  shell: (script: string) => Command
}
export const here: Engine = {
  docker: (args) => ({ program: 'docker', args }),
  shell: (script) => ({ program: '/bin/sh', args: ['-c', script] })
}
// `docker --host ssh://` would connect with options of its own. Ours have to apply.
export const there = (host: string): Engine => ({
  host,
  docker: (args, terminal) => ssh(host, 'exec docker ' + args.map(word).join(' '), terminal),
  shell: (script) => ssh(host, script)
})

export type Place = { socket: string; container?: string }
export const contained = <T extends { socket?: string }>(target: T): target is T & Place =>
  target.socket !== undefined

// Answers with one word, or with the socket, so that every way of being unusable has its own name.
function probe(engine: Engine) {
  const context = engine.host ? undefined : process.env.DOCKER_CONTEXT
  const chosen = engine.host || context ? undefined : process.env.DOCKER_HOST
  const find = chosen
    ? `at=${word(chosen)}`
    : `at=$(docker context inspect --format '{{.Endpoints.docker.Host}}'${
        context ? ' -- ' + word(context) : ''
      } 2>/dev/null) || at=`
  return `command -v docker >/dev/null 2>&1 || { echo missing; exit 0; }
${find}
case "$at" in unix:///*) ;; *) echo elsewhere; exit 0;; esac
if docker --host "$at" version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  printf 'ready %s\\n' "$at"
  exit 0
fi
at=\${at#unix://}
if [ -S "$at" ] && ! { [ -r "$at" ] && [ -w "$at" ]; }; then echo denied; else echo stopped; fi`
}

function refusal(problem: string, host?: string) {
  const machine = host ?? 'this computer'
  const again = ', then run nodia up again.'
  switch (problem) {
    case 'missing':
      return `No docker command on ${machine}: install Docker (https://docs.docker.com/engine/install/)${again}`
    case 'denied':
      return `Your account on ${machine} may not use Docker: ask its administrator for access${again} Whoever may use Docker on a machine has full control of it.`
    case 'stopped':
      return `Docker on ${machine} is not running: start it${again}`
    case 'unreachable':
      return `Cannot reach ${machine} over SSH: check that "ssh ${machine}" connects without a prompt${again}`
    default:
      return `Docker on ${machine} uses an engine on another machine: select a context with a local Unix socket${again}`
  }
}

export function dockerTarget(engine: Engine = here): { socket: string } {
  const r = attempt(engine.shell(probe(engine)), { timeout: 45000 })
  const answer =
    r.error || r.status !== 0 ? (engine.host ? 'unreachable' : 'stopped') : r.stdout.trim()
  const socket = /^ready (unix:\/\/\/[^\r\n\0]+)$/.exec(answer)?.[1]
  if (!socket) throw new Error(refusal(answer, engine.host))
  return { socket }
}

const label = 'io.swaplabs.nodia.workspace'
const reserved = 'io.swaplabs.nodia.access-port'
const format = `{"id":{{json .Id}},"state":{{json .State.Status}},"labels":{{json .Config.Labels}},"ports":{{json .HostConfig.PortBindings}}}`
const facts = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.string(),
  labels: z.record(z.string(), z.string()).nullable(),
  ports: z
    .record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable())
    .nullable()
})

// After a restart nobody may be there to start phone access again, so the container does it itself.
const main = `for dir in "$HOME"/.nodia-runtime/ws-*; do
  [ -f "$dir/runtime.cjs" ] && node "$dir/runtime.cjs" start "\${dir##*/}" >/dev/null 2>&1
done
while :; do sleep 3600; done`

export function container(engine: Engine, target: Place, id: string): Provider {
  const name = 'nodia-' + id
  const docker = (args: string[], terminal?: boolean) =>
    engine.docker(['--host', target.socket, ...args], terminal)
  const cmd = (...args: string[]) => docker(args)
  const run = (...args: string[]) => execute(cmd(...args)).text
  function inspect() {
    const text = run('container', 'inspect', '--format', format, target.container ?? name)
    let found
    try {
      found = facts.parse(JSON.parse(text))
    } catch {
      /* Not an answer we can check. */
    }
    if (
      !found ||
      found.labels?.[label] !== id ||
      (target.container && target.container !== found.id)
    )
      throw new Error('Docker workspace identity mismatch.')
    return found
  }
  return {
    seed: 'git',
    async create({ workspace, ports = [] }, seed) {
      const image = workspace?.image ?? 'node:24-bookworm'
      const tried = new Set(ports)
      for (let left = 5; ; left--) {
        // A phone's address contains this number, so Docker may not pick another after a restart.
        let access = 20000 + randomInt(10000)
        while (tried.has(access)) access = 20000 + randomInt(10000)
        tried.add(access)
        const key = execute(
          cmd(
            'create',
            '--label',
            label + '=' + id,
            '--label',
            reserved + '=' + access,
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
            ...[...ports, access].flatMap((p) => ['--publish', `127.0.0.1:${p}:${p}`]),
            // The owner's computer may be off when the machine comes back.
            ...(engine.host ? ['--restart', 'unless-stopped'] : []),
            '--entrypoint',
            '/bin/sh',
            image,
            '-c',
            main
          ),
          { timeout: 600000 }
        ).text
        if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Cannot verify Docker container ID.')
        target.container = key
        inspect()
        const start = cmd('start', key)
        const started = attempt(start)
        // Docker finds out that a port is taken only when the container starts.
        const taken =
          started.status !== 0 &&
          new RegExp(`127\\.0\\.0\\.1:${access}(?!\\d)`).test(started.stderr ?? '')
        if (!taken) {
          settled(start, started)
          break
        }
        run('rm', '--force', '--volumes', key)
        delete target.container
        if (left === 1)
          throw new Error(
            'Five ports in a row were taken. Run nodia destroy --confirm, then nodia up again.'
          )
      }
      execute(cmd('exec', '-i', target.container, '/bin/sh', '-c', checkout), { input: seed })
    },
    async command(script, tty = script === undefined) {
      const { id: key, state } = inspect()
      if (state !== 'running') throw new Error('Run nodia resume first.')
      const terminal = tty && process.stdin.isTTY
      return docker(
        [
          'exec',
          '-i',
          ...(terminal ? ['-t'] : []),
          key,
          '/bin/sh',
          ...(script === undefined ? [] : ['-c', script])
        ],
        terminal
      )
    },
    async host(script) {
      inspect()
      return engine.shell(script)
    },
    async port() {
      const { labels, ports } = inspect()
      const text = labels?.[reserved]
      if (text === undefined) return undefined
      const published = ports?.[text + '/tcp']
      if (
        !/^[1-9]\d{3,4}$/.test(text) ||
        published?.length !== 1 ||
        published[0].HostIp !== '127.0.0.1' ||
        published[0].HostPort !== text
      )
        throw new Error(
          'The port this workspace reserved for phone access is not published. Destroy it and run nodia up again.'
        )
      return Number(text)
    },
    async pause() {
      const { id: key, state } = inspect()
      if (state !== 'paused') run('pause', key)
    },
    async resume() {
      const { id: key, state } = inspect()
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
      const { id: key } = inspect()
      run('rm', '--force', '--volumes', key)
    }
  }
}
