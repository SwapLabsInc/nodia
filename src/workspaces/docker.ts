import { randomInt } from 'node:crypto'
import { z } from 'zod'
import {
  attempt,
  attempted,
  checkout,
  settled,
  ssh,
  word,
  type Command,
  type Options,
  type Outcome,
  type Provider
} from './provider'

// A session over SSH that is not a terminal often has a shorter PATH than a terminal there, on a
// Mac above all. These places are looked in when the session's own has no docker.
const places = ['/usr/local/bin', '/opt/homebrew/bin', '$HOME/.docker/bin', '/usr/bin']
const each = places.map((p) => `"${p}"`).join(' ')
// On a machine that others use too, a docker that one of them put there, or can replace, would run
// as this account. So one is taken from outside the PATH only when it and its folder belong to root
// or to the account itself and nobody else may write to them, which is asked again every time.
// The admin group of a Mac (80) may: its members can become root, and Homebrew's folders are theirs.
const usual = `if ! command -v docker >/dev/null 2>&1; then
  nodia_own() {
    set -- $(ls -ldnL "$1" 2>/dev/null)
    case "$1" in
      ????????w*) return 1;;
      ?????w*) [ "$4" = 0 ] || [ "$(uname -s) $4" = "Darwin 80" ] || return 1;;
    esac
    [ "$3" = 0 ] || [ "$3" = "$(id -u)" ]
  }
  for place in ${each}; do
    if [ -x "$place/docker" ] && nodia_own "$place" && nodia_own "$place/docker"; then
      PATH="$PATH:$place"
      break
    fi
  done
fi
`

// Where `docker` runs: on this computer, or on a machine reached over SSH.
export type Engine = {
  host?: string
  // Goes in front of a script, so that it finds `docker` where the session's PATH does not reach.
  path: string
  docker: (args: string[], terminal?: boolean) => Command
  // A script on the machine that has the engine, outside every container. It finds `words` in
  // "$1" and after. On this computer they are arguments of their own, which no quoting makes
  // longer: one argument has a limit, and a quote inside quotes takes four times its room.
  shell: (script: string, terminal?: boolean, words?: string[]) => Command
}
export const here: Engine = {
  path: '',
  docker: (args) => ({ program: 'docker', args }),
  shell: (script, _terminal, words = []) => ({
    program: '/bin/sh',
    args: ['-c', script, 'sh', ...words]
  })
}
// `docker --host ssh://` would connect with options of its own. Ours have to apply.
export const there = (host: string): Engine => ({
  host,
  path: usual,
  docker: (args, terminal) =>
    ssh(host, usual + 'exec docker ' + args.map(word).join(' '), terminal),
  shell: (script, terminal, words = []) =>
    ssh(host, (words.length ? `set -- ${words.map(word).join(' ')}\n` : '') + script, terminal)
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
  // Something called docker that cannot be run, or that was not taken because another account has
  // a hand in it, is not the same as no Docker at all.
  const broken = engine.path
    ? `  for place in ${each}; do
    if [ -x "$place/docker" ]; then echo foreign; exit 0; fi
    if [ -e "$place/docker" ] || [ -L "$place/docker" ]; then echo broken; exit 0; fi
  done
`
    : ''
  return `${engine.path}if ! command -v docker >/dev/null 2>&1; then
${broken}  echo missing
  exit 0
fi
${find}
line='
'
case "$at" in
  ''|*"$line"*) echo unclear; exit 0;;
  unix:///*) ;;
  *) echo elsewhere; exit 0;;
esac
if docker --host "$at" version --format '{{.Server.Version}}' >/dev/null 2>&1; then
  printf 'ready %s\\n' "$at"
  exit 0
fi
at=\${at#unix://}
if [ -S "$at" ] && ! { [ -r "$at" ] && [ -w "$at" ]; }; then echo denied; else echo stopped; fi`
}

export const control = (host: string) =>
  `Whoever may use Docker on ${host} has full control of that machine.`

function refusal(problem: string, host?: string) {
  const machine = host ?? 'this computer'
  const again = ', then run nodia up again.'
  switch (problem) {
    case 'missing':
      return `No docker command on ${machine}: install Docker (https://docs.docker.com/engine/install/)${again}`
    case 'broken':
      return `The docker on ${machine} is outside the PATH of an SSH session and cannot be run: repair Docker there${again}`
    case 'foreign':
      return `The docker on ${machine} is outside the PATH of an SSH session, and it or its folder belongs to another account or can be changed by one, so it is not run: put a docker that you trust in the PATH of SSH sessions there${again}`
    case 'denied':
      return `Your account on ${machine} may not use Docker: ask its administrator for access${again} Whoever may use Docker on a machine has full control of it.`
    case 'stopped':
      return `Docker on ${machine} is not running: start it${again}`
    case 'unreachable':
      return `Cannot reach ${machine} over SSH: check that "ssh ${machine}" connects without a prompt${again}`
    case 'elsewhere':
      return `Docker on ${machine} uses an engine on another machine: select a context with a local Unix socket${again}`
    default:
      return `Docker on ${machine} gave no clear answer: check that "${
        host ? `ssh ${host} ` : ''
      }docker version" prints its versions and nothing else${again}`
  }
}

export function dockerTarget(engine: Engine = here): { socket: string } {
  const r = attempt(engine.shell(probe(engine)), { timeout: 45000 })
  // Only 255 is SSH itself failing. With any other outcome the machine was reached.
  const lost = r.status === 255 || (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
  const answer =
    engine.host && lost ? 'unreachable' : r.error || r.status !== 0 ? 'unclear' : r.stdout.trim()
  const socket = /^ready (unix:\/\/\/[^\r\n\0]+)$/.exec(answer)?.[1]
  if (!socket) throw new Error(refusal(answer, engine.host))
  return { socket }
}

const label = 'io.swaplabs.nodia.workspace'
const reserved = 'io.swaplabs.nodia.access-port'
const format = `{"id":{{json .Id}},"state":{{json .State.Status}},"failed":{{json .State.Error}},"labels":{{json .Config.Labels}},"ports":{{json .HostConfig.PortBindings}},"live":{{json .NetworkSettings.Ports}},"network":{{json .HostConfig.NetworkMode}},"networks":{{json .NetworkSettings.Networks}}}`
// The identity on one line, for a script that has to check it without a parser.
const brief = `{{.Id}} {{.State.Status}} {{index .Config.Labels "${label}"}}`
const bindings = z
  .record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable())
  .nullable()
const facts = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.string(),
  // Why the last start failed. A container that has run since says nothing here.
  failed: z.string(),
  labels: z.record(z.string(), z.string()).nullable(),
  ports: bindings,
  live: bindings,
  // The network it was made on, and those it is on now.
  network: z.string(),
  networks: z.record(z.string(), z.unknown()).nullable()
})
type Facts = z.infer<typeof facts>
// Docker names the address it could not bind, and finds that out only when a container starts.
const taken = (start: Outcome, port: number | string) =>
  start.status !== 0 && new RegExp(`127\\.0\\.0\\.1:${port}(?!\\d)`).test(start.stderr ?? '')
const on = (found: Facts) => Object.keys(found.networks ?? {})
// What the engine says of a start that failed while it put the container on its networks. A
// container that is on none cannot fail there, so one that says this was on a network before.
const dropped = /network|endpoint/i
// Whether something the container is set to publish is not out at the moment.
const unpublished = ({ ports, live }: Facts) =>
  Object.entries(ports ?? {}).some(([port, wanted]) =>
    (wanted ?? []).some(
      (w) => !live?.[port]?.some((l) => l.HostIp === w.HostIp && l.HostPort === w.HostPort)
    )
  )

// After a restart nobody may be there to start phone access again, so the container does it itself.
const main = `for dir in "$HOME"/.nodia-runtime/ws-*; do
  [ -f "$dir/runtime.cjs" ] && node "$dir/runtime.cjs" start "\${dir##*/}" >/dev/null 2>&1
done
while :; do sleep 3600; done`

export function container(engine: Engine, target: Place, id: string): Provider {
  const name = 'nodia-' + id
  const at = ['--host', target.socket]
  const cmd = (...args: string[]) => engine.docker([...at, ...args])
  // Over SSH only 255 is the connection failing. Any other code is Docker's own.
  const blamed = (command: Command, r: Outcome): Command =>
    engine.host && !r.error && r.status !== 255 ? { ...command, program: 'docker' } : command
  function call(command: Command, options?: Options) {
    const r = attempt(command, options)
    return settled(blamed(command, r), r).text
  }
  const run = (...args: string[]) => call(cmd(...args))
  const reading = () => cmd('container', 'inspect', '--format', format, target.container ?? name)
  function read(text: string) {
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
  const inspect = () => read(call(reading()))
  const refuse = (message: string) => `{ echo ${word('Nodia: ' + message)} >&2; exit 1; }`
  // The start of a script that makes sure of the container itself: one round trip for the check
  // and the command, with nothing able to change in between. `$key` is the container from there.
  function verified(running: boolean) {
    const known = target.container
      ? `[ "$key" = ${word(target.container)} ]`
      : `[ \${#key} -eq 64 ] && case "$key" in *[!0-9a-f]*) false;; esac`
    return `${engine.path}found=$(docker ${at.map(word).join(' ')} container inspect --format ${word(brief)} ${word(
      target.container ?? name
    )} 2>/dev/null) || ${refuse('docker failed. Check connectivity, permissions and workspace ownership.')}
key=\${found%% *}
rest=\${found#* }
[ "\${rest#* }" = ${word(id)} ] && ${known} || ${refuse('Docker workspace identity mismatch.')}
${running ? `[ "\${rest%% *}" = running ] || ${refuse('Run nodia resume first.')}\n` : ''}`
  }
  const where = engine.host ? ' on ' + engine.host : ''
  const occupied = (port: string) =>
    `Port ${port}${where} belongs to this workspace and another program is using it. Stop that program, then run nodia resume again.`
  // The network a container was made on, where it is one that a container can join.
  const made = ({ network }: Facts) =>
    /^(host|none|container:.*)$/.test(network)
      ? undefined
      : network === 'default'
        ? 'bridge'
        : network
  // Those of the networks that the engine does not let the container join.
  const refused = (key: string, networks: string[]) =>
    networks.filter((network) => attempt(cmd('network', 'connect', network, key)).status !== 0)
  // After a start that failed: puts the container back on what that start took it off, at once,
  // while it is known which networks those were. Says which of them the engine refused.
  function restored(before: Facts) {
    let left
    try {
      left = on(inspect())
    } catch {
      // That the start failed is what there is to say.
      return ''
    }
    const missing = refused(
      before.id,
      on(before).filter((network) => !left.includes(network))
    )
    return missing.length
      ? ` That start also took this workspace off ${missing.join(', ')}, and Docker does not let it back on: run "docker network connect NETWORK ${name}"${where} for each.`
      : ''
  }
  // Only a machine that may come back while its owner is away restarts containers by itself.
  const policy = engine.host ? 'unless-stopped' : undefined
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
        const key = call(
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
            ...(policy ? ['--restart', policy] : []),
            '--entrypoint',
            '/bin/sh',
            image,
            '-c',
            main
          ),
          { timeout: 600000 }
        )
        if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Cannot verify Docker container ID.')
        target.container = key
        inspect()
        const start = cmd('start', key)
        const started = attempt(start)
        if (!taken(started, access)) {
          const used = ports.find((port) => taken(started, port))
          if (used !== undefined)
            throw new Error(
              `Port ${used}${where} from nodia.yaml is in use by another program. Stop that program, run nodia destroy --confirm, then nodia up again.`
            )
          settled(blamed(start, started), started)
          break
        }
        run('rm', '--force', '--volumes', key)
        delete target.container
        if (left === 1)
          throw new Error(
            'Five ports in a row were taken. Run nodia destroy --confirm, then nodia up again.'
          )
      }
      call(cmd('exec', '-i', target.container, '/bin/sh', '-c', checkout), { input: seed })
    },
    async command(script, tty = script === undefined) {
      const terminal = tty && process.stdin.isTTY
      const exec = ['docker', ...at, 'exec', '-i', ...(terminal ? ['-t'] : [])].map(word).join(' ')
      return engine.shell(
        `${verified(true)}exec ${exec} "$key" /bin/sh${script === undefined ? '' : ' -c "$1"'}`,
        terminal,
        script === undefined ? [] : [script]
      )
    },
    async host(script) {
      return engine.shell(`(\n${verified(false)}) || exit 1\n${script}`)
    },
    async port(limit = 10000) {
      // One machine that does not answer must not hold up whoever is asking about the others.
      const asked = reading()
      const r = await attempted(asked, Math.min(limit, 10000))
      const found = read(settled(blamed(asked, r), r).text)
      const port = found.labels?.[reserved]
      if (port === undefined) return undefined
      // A stopped container publishes nothing. Then only what it will publish can be checked.
      const running = found.state === 'running' || found.state === 'paused'
      const out = (where: Facts['ports']) => {
        const there = where?.[port + '/tcp']
        return there?.length === 1 && there[0].HostIp === '127.0.0.1' && there[0].HostPort === port
      }
      if (!/^[1-9]\d{3,4}$/.test(port) || !out(found.ports) || (running && !out(found.live)))
        throw new Error(
          'The port this workspace reserved for phone access is not published. Run nodia resume to publish it again.'
        )
      return Number(port)
    },
    async pause() {
      const { id: key, state } = inspect()
      // A machine that restarts must not start what was paused. Resume puts the policy back, and
      // either of the two repairs what the other left half done.
      if (policy) run('update', '--restart', 'no', key)
      if (state === 'paused') return
      try {
        run('pause', key)
      } catch (error) {
        // It goes on running, and has to come back by itself as before.
        if (policy) attempt(cmd('update', '--restart', policy, key))
        throw error
      }
    },
    async resume() {
      const found = inspect()
      const { id: key, state } = found
      if (state === 'paused') run('unpause', key)
      else if (state !== 'running') {
        // Docker 29 takes a container off a network when a start fails there, and from then on
        // starts it without: with no port out, if that was its only one. Whoever made that start,
        // its failure stays on record until the container runs again. Then nothing tells a network
        // that was lost from one that somebody took the container off on purpose, so this is the
        // moment to put it back on the one it was made on.
        const home = made(found)
        if (home && !on(found).length && dropped.test(found.failed) && refused(key, [home]).length)
          throw new Error(
            'This workspace lost its Docker network when a start failed, and Docker does not let it back on. Nothing was started, and your work is still there. Run nodia resume to try once more.'
          )
        const start = cmd('start', key)
        const started = attempt(start)
        if (started.error || started.status !== 0) {
          const lost = restored(found)
          const port = Object.values(found.ports ?? {})
            .flatMap((to) => (to ?? []).map((b) => b.HostPort))
            .find((port) => /^\d+$/.test(port) && taken(started, port))
          if (port) throw new Error(occupied(port) + lost)
          try {
            settled(blamed(start, started), started)
          } catch (error) {
            throw new Error((error as Error).message + lost)
          }
        }
      }
      if (policy) run('update', '--restart', policy, key)
    },
    async published() {
      const found = inspect()
      if (found.state !== 'running' || !unpublished(found)) return
      // Somebody may have taken it off every network on purpose, so it is left as it is, and said.
      const home = made(found)
      throw new Error(
        home && !on(found).length
          ? `This workspace runs, but it is on no Docker network, so its ports are not published. Your work is still there: reach it with nodia shell. To publish them, run "docker network connect ${home} ${name}"${where}, then nodia resume.`
          : 'This workspace runs, but Docker has not published its ports. Your work is still there: reach it with nodia shell.'
      )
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
