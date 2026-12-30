import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { connect, createServer, type AddressInfo } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { startRelay } from '../../src/access/relay/server'
import { eventually, scratch, sweep } from './guest'
import type { Computer } from './owner-computer'

// Set NODIA_TEST_DOCKER to the command that reaches an engine, such as "docker" or "sudo -n docker".
export const engine = process.env.NODIA_TEST_DOCKER?.split(' ')
export const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find(existsSync)
const mark = 'io.swaplabs.nodia.test'
const owner = 'io.swaplabs.nodia.workspace'

export const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolve(port))
    })
  })
function executable(path: string, text: string) {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}
export function launch(
  program: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string } = {}
) {
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn(program, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'] })
    let stdout = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stdin.on('error', () => {})
    child.stdin.end(options.input ?? '')
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout }))
  })
}

// A pretend Docker for a machine without an engine. A container is a directory, and what runs "in"
// it is marked in its environment, so that stopping it ends exactly those processes.
function pretend() {
  // No imports: this function is written out as a program of its own.
  const fs = process.getBuiltinModule('node:fs')
  const { join } = process.getBuiltinModule('node:path')
  const { spawn } = process.getBuiltinModule('node:child_process')
  const { createServer } = process.getBuiltinModule('node:net')
  const { randomBytes } = process.getBuiltinModule('node:crypto')
  type Binding = { HostIp: string; HostPort: string }
  type Box = {
    Id: string
    Name: string
    Config: {
      Image: string
      Labels: Record<string, string>
      Entrypoint: string[]
      Cmd: string[]
      WorkingDir: string
    }
    State: { Status: string; Pid: number }
    HostConfig: { PortBindings: Record<string, Binding[]> } & Record<string, unknown>
    NetworkSettings: { Ports: Record<string, Binding[]> }
  }
  const root = join(process.env.HOME!, '.docker-stand-in')
  const socket = `unix://${root}/engine.sock`
  const refuse = (message: string, code = 1): never => {
    process.stderr.write(message + '\n')
    process.exit(code)
  }
  const args = process.argv.slice(2)
  if (args[0] === '--host' && args.splice(0, 2)[1] !== socket)
    refuse('failed to connect to the docker API')
  if (args[0] === 'container') args.shift()
  const verb = args.shift()
  const option = (name: string) => {
    const at = args.indexOf(name)
    return at < 0 ? undefined : args.splice(at, 2)[1]
  }
  const file = (id: string) => join(root, id, 'inspect.json')
  const stored = (): Box[] =>
    (fs.existsSync(root) ? fs.readdirSync(root) : [])
      .filter((id) => fs.existsSync(file(id)))
      .map((id) => JSON.parse(fs.readFileSync(file(id), 'utf8')))
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0)
    } catch {
      return false
    }
  }
  // A container is over when its main command is.
  const boxes = (): Box[] =>
    stored().map((box) =>
      box.State.Status === 'running' && !alive(box.State.Pid)
        ? { ...box, State: { Status: 'exited', Pid: 0 } }
        : box
    )
  const find = (ref = '') =>
    boxes().find((b) => b.Id === ref || b.Name === '/' + ref) ??
    refuse('Error response from daemon: No such container: ' + ref)
  const save = (box: Box) => fs.writeFileSync(file(box.Id), JSON.stringify(box))
  // The template forms that are asked for: a path, `json PATH` and `index PATH "key"`.
  const render = (format: string, doc: object) =>
    format.replace(
      /\{\{(json )?(?:index )?([.\w]+)(?: "([^"]*)")?\}\}/g,
      (_, json: string, path: string, key?: string) => {
        let value = path
          .split('.')
          .filter(Boolean)
          .reduce<unknown>((at, name) => (at as Record<string, unknown> | undefined)?.[name], doc)
        if (key !== undefined) value = (value as Record<string, unknown> | undefined)?.[key]
        return json ? JSON.stringify(value ?? null) : String(value ?? '')
      }
    )
  const inside = (id: string) =>
    fs
      .readdirSync('/proc')
      .filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid)
      .filter((pid) => {
        try {
          const environment = fs.readFileSync(`/proc/${pid}/environ`, 'latin1')
          return environment.split('\0').includes('NODIA_STAND_IN=' + id)
        } catch {
          return false
        }
      })
      .map(Number)
  const signal = (id: string, name: NodeJS.Signals) => {
    for (const pid of inside(id))
      try {
        process.kill(pid, name)
      } catch {
        /* Already gone. */
      }
  }
  const stop = (box: Box) => {
    for (let round = 0; round < 20 && inside(box.Id).length; round++) signal(box.Id, 'SIGKILL')
    box.State = { Status: 'exited', Pid: 0 }
    box.NetworkSettings.Ports = {}
    save(box)
  }
  const listen = (ip: string, port: number) =>
    new Promise<number>((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(0))
      server.listen(port, ip, () => {
        const { port: got } = server.address() as { port: number }
        server.close(() => resolve(got))
      })
    })
  const world = (box: Box) => {
    const bin = join(root, box.Id, 'bin')
    return {
      cwd: join(root, box.Id, 'fs', box.Config.WorkingDir),
      env: {
        ...process.env,
        NODIA_STAND_IN: box.Id,
        ...(fs.existsSync(bin) ? { PATH: bin } : {})
      }
    }
  }

  async function act() {
    switch (verb) {
      case 'context':
        return console.log(
          render(option('--format') ?? '', {
            Endpoints: { docker: { Host: process.env.DOCKER_HOST ?? socket } }
          })
        )
      case 'version':
        return console.log(render(option('--format') ?? '', { Server: { Version: 'stand-in' } }))
      case 'create': {
        const labels: Record<string, string> = {}
        const bindings: Record<string, Binding[]> = {}
        const many: Record<string, string[]> = { '--cap-drop': [], '--security-opt': [] }
        const one: Record<string, string> = {}
        while (args[0]?.startsWith('--')) {
          const flag = args.shift()!
          if (flag === '--init') continue
          const value = args.shift()!
          if (flag === '--label')
            labels[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1)
          else if (flag === '--publish') {
            const [inner, outer = '', ip = ''] = value.split(':').reverse()
            bindings[inner + '/tcp'] = [{ HostIp: ip, HostPort: outer }]
          } else if (many[flag]) many[flag].push(value)
          else one[flag] = value
        }
        const [image, ...command] = args
        const name = '/' + one['--name']
        if (boxes().some((b) => b.Name === name))
          refuse(`Error response from daemon: Conflict. The container name "${name}" is in use`)
        const id = randomBytes(32).toString('hex')
        const memory = /^(\d+)([kmg])$/.exec(one['--memory'] ?? '')
        fs.mkdirSync(join(root, id, 'fs', one['--workdir'] ?? '/'), { recursive: true })
        if (image.endsWith('-bare')) {
          // An image without Node.js: every tool of this machine except that one.
          fs.mkdirSync(join(root, id, 'bin'))
          for (const dir of (process.env.PATH ?? '').split(':').reverse())
            for (const tool of fs.existsSync(dir) ? fs.readdirSync(dir) : [])
              if (tool !== 'node') {
                fs.rmSync(join(root, id, 'bin', tool), { force: true })
                fs.symlinkSync(join(dir, tool), join(root, id, 'bin', tool))
              }
        }
        save({
          Id: id,
          Name: name,
          Config: {
            Image: image,
            Labels: labels,
            Entrypoint: [one['--entrypoint']],
            Cmd: command,
            WorkingDir: one['--workdir'] ?? '/'
          },
          State: { Status: 'created', Pid: 0 },
          HostConfig: {
            PortBindings: bindings,
            NanoCpus: Number(one['--cpus'] ?? 0) * 1e9,
            Memory: memory ? Number(memory[1]) * 1024 ** ' kmg'.indexOf(memory[2]) : 0,
            PidsLimit: Number(one['--pids-limit'] ?? 0),
            CapDrop: many['--cap-drop'],
            SecurityOpt: many['--security-opt'],
            RestartPolicy: { Name: one['--restart'] ?? 'no' }
          },
          NetworkSettings: { Ports: {} }
        })
        return console.log(id)
      }
      case 'start':
      case 'restart': {
        const box = find(args.at(-1))
        if (verb === 'restart') stop(box)
        if (box.State.Status !== 'running') {
          for (const [inner, [wanted]] of Object.entries(box.HostConfig.PortBindings)) {
            // Without a number Docker picks one, and a different one every time.
            const port = await listen(wanted.HostIp, Number(wanted.HostPort))
            if (!port)
              refuse(
                `Error response from daemon: Bind for ${wanted.HostIp}:${wanted.HostPort} failed: port is already allocated`
              )
            box.NetworkSettings.Ports[inner] = [{ HostIp: wanted.HostIp, HostPort: String(port) }]
          }
          const main = spawn(box.Config.Entrypoint[0], box.Config.Cmd, {
            ...world(box),
            detached: true,
            stdio: 'ignore'
          })
          main.unref()
          box.State = { Status: 'running', Pid: main.pid ?? 0 }
          save(box)
        }
        return console.log(box.Id)
      }
      case 'exec': {
        let terminal = false
        while (args[0]?.startsWith('-')) terminal = args.shift() === '-t' || terminal
        const box = find(args.shift())
        if (box.State.Status !== 'running')
          refuse(`Error response from daemon: container ${box.Id} is not running`)
        // Without -t Docker hands the program a pipe, whatever this command itself was given.
        const child = spawn(args[0], args.slice(1), {
          ...world(box),
          stdio: [terminal ? 'inherit' : 'pipe', 'inherit', 'inherit']
        })
        child.stdin?.on('error', () => {})
        if (child.stdin) process.stdin.pipe(child.stdin)
        child.on('error', () => refuse('exec failed', 127))
        child.on('exit', (code) => process.exit(code ?? 137))
        return
      }
      case 'pause':
      case 'unpause': {
        const box = find(args.at(-1))
        signal(box.Id, verb === 'pause' ? 'SIGSTOP' : 'SIGCONT')
        box.State.Status = verb === 'pause' ? 'paused' : 'running'
        return save(box)
      }
      case 'stop':
        return stop(find(args.at(-1)))
      case 'rm': {
        const box = find(args.at(-1))
        stop(box)
        return fs.rmSync(join(root, box.Id), { recursive: true, force: true })
      }
      case 'inspect':
        return console.log(render(option('--format') ?? '{{json .}}', find(args.at(-1))))
      case 'port': {
        const box = find(args.at(-1))
        for (const [inner, [at]] of Object.entries(box.NetworkSettings.Ports))
          console.log(`${inner} -> ${at.HostIp}:${at.HostPort}`)
        return
      }
      case 'ps': {
        let list = boxes()
        if (!args.some((a) => /^-[a-z]*a/.test(a)))
          list = list.filter((b) => ['running', 'paused'].includes(b.State.Status))
        for (let filter; (filter = option('--filter')); ) {
          const [kind, ...rest] = filter.split('=')
          const [value, ...more] = rest
          list = list.filter((b) =>
            kind === 'id'
              ? b.Id === value
              : kind === 'name'
                ? new RegExp(value).test(b.Name)
                : b.Config.Labels[value] === more.join('=')
          )
        }
        for (const box of list) console.log(box.Id)
        return
      }
    }
    refuse('stand-in docker: unsupported command ' + verb)
  }
  void act()
}
export function standIn(dir: string) {
  mkdirSync(dir, { recursive: true })
  executable(join(dir, 'docker'), `#!${process.execPath}\n(${pretend.toString()})()\n`)
}

// One relay and one image for a file of tests. With an engine both are real: the relay is a
// container behind TLS, and containers made from the image carry a label to find them all again.
export type Stage = {
  relay: string
  image: string
  // The same without Node.js.
  bare: string
  env: NodeJS.ProcessEnv
  close: () => Promise<void>
}
export async function stage(): Promise<Stage> {
  if (!engine) {
    const relay = await startRelay({ origins: ['https://app.example'] })
    return {
      relay: `http://127.0.0.1:${relay.port}/`,
      image: 'stand-in',
      bare: 'stand-in-bare',
      env: {},
      close: () => relay.close()
    }
  }
  const docker = (args: string[], input?: string) =>
    execFileSync(engine[0], [...engine.slice(1), ...args], {
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim()
  const tls = scratch()
  const run = 'run-' + process.pid
  const image = 'nodia-access-test:' + process.pid
  const bare = image + '-bare'
  const subnet = docker([
    'network',
    'inspect',
    'bridge',
    '--format',
    '{{(index .IPAM.Config 0).Gateway}}'
  ]).replace(/\d+$/, '')
  const names = Array.from({ length: 40 }, (_, i) => `IP:${subnet}${i + 2}`).join()
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=nodia-test',
      '-addext',
      'subjectAltName=' + names,
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem'
    ],
    { cwd: tls, stdio: 'ignore' }
  )
  copyFileSync(process.env.NODIA_TEST_RELAY!, join(tls, 'relay.cjs'))
  // Ends TLS in front of the relay, as an operator's proxy would.
  writeFileSync(
    join(tls, 'front.cjs'),
    `const { createServer } = require('node:tls'), { connect } = require('node:net'), { readFileSync } = require('node:fs')
createServer({ key: readFileSync('/relay/key.pem'), cert: readFileSync('/relay/cert.pem') }, (a) => {
  const b = connect(8790, '127.0.0.1')
  a.pipe(b).pipe(a)
  a.on('error', () => b.destroy())
  b.on('error', () => a.destroy())
}).listen(8443)\n`
  )
  // Node, Git and trust for the certificate above.
  writeFileSync(
    join(tls, 'Dockerfile'),
    `FROM node:24-bookworm-slim\nRUN apt-get update -qq && apt-get install -qqy --no-install-recommends git >/dev/null\nCOPY . /relay\nENV NODE_EXTRA_CA_CERTS=/relay/cert.pem\nLABEL ${mark}=${run}\nWORKDIR /workspace\n`
  )
  const close = async () => {
    const left = docker(['ps', '-aq', '--filter', `label=${mark}=${run}`]).split('\n')
    if (left[0]) docker(['rm', '-f', '--volumes', ...left])
    spawnSync(engine[0], [...engine.slice(1), 'image', 'rm', '-f', bare, image])
    sweep(tls)
  }
  try {
    docker(['build', '-q', '-t', image, tls])
    docker(['build', '-q', '-t', bare, '-'], `FROM ${image}\nRUN rm /usr/local/bin/node\n`)
    const relay = docker([
      'run',
      '-d',
      '--init',
      image,
      'sh',
      '-c',
      'node /relay/front.cjs & exec node /relay/relay.cjs --url https://$(hostname -i):8443/ --origin https://app.example'
    ])
    const address = docker([
      'inspect',
      relay,
      '--format',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'
    ])
    // The tests play the phone in this process, which has to trust the same certificate.
    const { setDefaultCACertificates, getCACertificates } = await import('node:tls')
    const certificate = readFileSync(join(tls, 'cert.pem'), 'utf8')
    setDefaultCACertificates([...getCACertificates('default'), certificate])
    return {
      relay: `https://${address}:8443/`,
      image,
      bare,
      env: { NODE_EXTRA_CA_CERTS: join(tls, 'cert.pem') },
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}

// An unprivileged sshd of the test's own, with a private directory as the account's home. The real
// client reaches it as `devbox`, and under the other names given.
export async function sshHost(
  pc: Computer,
  options: { path?: string; names?: string[]; client?: string } = {}
) {
  const home = join(pc.root, 'remote-home')
  const dir = join(pc.root, 'sshd')
  const bin = join(pc.root, 'remote-bin')
  for (const made of [home, dir, bin]) mkdirSync(made)
  const port = await freePort()
  const keygen = (name: string) =>
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
  keygen('host')
  keygen('user')
  writeFileSync(join(dir, 'authorized'), readFileSync(join(dir, 'user.pub')), { mode: 0o600 })
  writeFileSync(
    join(dir, 'config'),
    `ListenAddress 127.0.0.1:${port}\nHostKey ${dir}/host\nAuthorizedKeysFile ${dir}/authorized\nPidFile none\nUsePAM no\nStrictModes no\nPasswordAuthentication no\nAcceptEnv DOCKER_HOST\nSetEnv HOME=${home} SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH=${options.path ?? `${bin}:${process.env.PATH}`}\n`
  )
  writeFileSync(
    join(dir, 'known'),
    `[127.0.0.1]:${port} ${readFileSync(join(dir, 'host.pub'), 'utf8')}`
  )
  writeFileSync(
    join(dir, 'client'),
    `${options.client ?? ''}Host ${['devbox', ...(options.names ?? [])].join(' ')}\n  HostName 127.0.0.1\n  Port ${port}\n  User ${userInfo().username}\n  IdentityFile ${dir}/user\n  IdentitiesOnly yes\n  UserKnownHostsFile ${dir}/known\n`
  )
  // The real client, only pointed at the configuration above.
  executable(join(pc.root, 'bin', 'ssh'), `#!/bin/sh\nexec /usr/bin/ssh -F "${dir}/client" "$@"\n`)
  let server: ChildProcess | undefined
  async function stop() {
    const running = server
    server = undefined
    if (!running || running.exitCode !== null || running.signalCode) return
    const gone = new Promise((resolve) => running.once('exit', resolve))
    running.kill()
    await gone
  }
  async function start() {
    // A second server could not listen, and would hide the first one from `stop`.
    if (server && server.exitCode === null && !server.signalCode) return
    server = spawn(sshd!, ['-D', '-e', '-f', join(dir, 'config')], { stdio: 'ignore' })
    await eventually(
      () =>
        new Promise<boolean>((resolve) => {
          const probe = connect(port, '127.0.0.1')
          probe.once('error', () => resolve(false))
          probe.once('connect', () => {
            probe.destroy()
            resolve(true)
          })
        })
    )
  }
  await start()
  return { home, bin, start, stop }
}

// Where a workspace's container lives, and how a test looks at the engine there without Nodia.
export type Place = {
  pc: Computer
  // What `nodia up` is told to get there.
  where: string[]
  // The directory that holds the `docker` used there.
  bin: string
  docker: (...args: string[]) => string
  host?: Awaited<ReturnType<typeof sshHost>>
}
const direct =
  (bin: string, env: NodeJS.ProcessEnv = process.env) =>
  (...args: string[]) =>
    execFileSync(join(bin, 'docker'), args, {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
const real = () => `#!/bin/sh\nexec ${process.env.NODIA_TEST_DOCKER} "$@"\n`

export function local(pc: Computer): Place {
  const bin = join(pc.root, 'bin')
  executable(join(bin, 'docker'), real())
  return { pc, where: [], bin, docker: direct(bin) }
}
// The engine on the far side is the real one where there is one, and the stand-in where not.
export async function remote(pc: Computer, options?: Parameters<typeof sshHost>[1]) {
  const host = await sshHost(pc, options)
  if (engine) executable(join(host.bin, 'docker'), real())
  else standIn(host.bin)
  return {
    pc,
    where: ['--provider', 'ssh', '--host', 'devbox'],
    bin: host.bin,
    docker: direct(host.bin, { ...process.env, HOME: host.home }),
    host
  } satisfies Place
}

export const imageOf = (world: Stage, bare = false) =>
  `workspace:\n  image: ${bare ? world.bare : world.image}\n`
export async function up(place: Place, name: string, config: string) {
  const cwd = place.pc.project(name)
  writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\n' + config)
  const made = await place.pc.nodia(['up', '--name', name, '--trust', '--json', ...place.where], {
    cwd
  })
  assert.equal(made.code, 0, made.stderr)
  const { workspaceId } = JSON.parse(made.stdout) as { workspaceId: string }
  const container = place.docker(
    'ps',
    '-aq',
    '--no-trunc',
    '--filter',
    `label=${owner}=${workspaceId}`
  )
  assert.match(container, /^[a-f0-9]{64}$/)
  return { workspaceId, container }
}

// `src` reads HOME when it loads, so its functions run in a process that has the computer's HOME:
// the test file itself, started again. `serving` is what that process does instead of testing.
export function service(
  pc: Computer,
  ...call: ['accessPort', string, string] | ['hostCommand', string, string, string]
): unknown {
  const child = spawnSync(process.execPath, [process.argv[1]], {
    encoding: 'utf8',
    cwd: pc.home,
    env: { ...pc.env, NODIA_TEST_SERVICE: JSON.stringify(call) }
  })
  const reply = JSON.parse(child.stdout) as { value?: unknown; error?: string }
  if (reply.error !== undefined) throw new Error(reply.error)
  return reply.value
}
export async function serving(
  load: () => Promise<{
    accessPort: (name: string, expected: string) => Promise<number | undefined>
    hostCommand: (
      name: string,
      expected: string,
      script: string
    ) => Promise<{ program: string; args: string[] }>
  }>
) {
  if (!process.env.NODIA_TEST_SERVICE) return
  const [call, name, expected, script] = JSON.parse(process.env.NODIA_TEST_SERVICE) as string[]
  let reply: object
  try {
    const { accessPort, hostCommand } = await load()
    if (call === 'accessPort') reply = { value: await accessPort(name, expected) }
    else {
      const { program, args } = await hostCommand(name, expected, script)
      reply = { value: execFileSync(program, args, { encoding: 'utf8' }).trim() }
    }
  } catch (error) {
    reply = { error: (error as Error).message }
  }
  console.log(JSON.stringify(reply))
  process.exit(0)
}

// What a workspace in a container does, wherever its engine is.
export async function scenario(place: Place, world: Stage) {
  const { pc, docker } = place
  const spare = await freePort()
  const { workspaceId, container } = await up(
    place,
    'shop',
    `${imageOf(world)}  cpu: 1\n  memory: 1GB\nports: [${spare}]\nsetup:\n  - echo made > by-setup\n`
  )
  const limits = JSON.parse(docker('inspect', '--format', '{{json .HostConfig}}', container))
  assert.deepEqual(
    [limits.NanoCpus, limits.Memory, limits.PidsLimit, limits.CapDrop, limits.SecurityOpt],
    [1e9, 2 ** 30, 512, ['ALL'], ['no-new-privileges']]
  )
  // Only a machine that may come back while its owner is away restarts containers by itself.
  assert.equal(limits.RestartPolicy.Name, place.host ? 'unless-stopped' : 'no')
  const published = docker('port', container).split('\n')
  assert.ok(published.includes(`${spare}/tcp -> 127.0.0.1:${spare}`), published.join())
  assert.equal(published.length, 2)

  const run = (words: string[], input?: string) =>
    pc.nodia(['run', '--name', 'shop', '--', ...words], { input })
  assert.equal((await run(['cat', 'a', 'by-setup'])).stdout, 'hi\nmade\n')
  const awkward = `it's "one" $HOME \`two\`\n  three   spaces \\ * ; exit 9`
  assert.deepEqual(await run(['printf', '%s', awkward]), { code: 0, stdout: awkward, stderr: '' })
  // One word is a script, and its exit code is the command's.
  const script = await run(['echo "$((6 * 7)) in $(pwd)"; exit 7'])
  assert.match(script.stdout, /^42 in \S*\/workspace\n$/)
  assert.equal(script.code, 7)
  assert.equal((await run(['cat'], 'typed by the owner\n')).stdout, 'typed by the owner\n')
  // A host command runs beside the container, as the account that owns the engine.
  assert.equal(
    service(pc, 'hostCommand', 'shop', workspaceId, 'echo "${NODIA_STAND_IN:-beside} $HOME"'),
    'beside ' + (place.host?.home ?? pc.home)
  )

  const state = async (command: string) => {
    const done = await pc.nodia([command, '--name', 'shop', '--json'])
    assert.equal(done.code, 0, done.stderr)
    return [
      JSON.parse(done.stdout).state,
      docker('inspect', '--format', '{{.State.Status}}', container)
    ]
  }
  assert.deepEqual(await state('pause'), ['paused', 'paused'])
  const providers = JSON.parse((await pc.nodia(['providers', '--json'])).stdout)
  assert.ok(
    providers.find((p: { provider: string }) => p.provider === (place.host ? 'ssh' : 'docker'))
      .pause
  )
  const frozen = await run(['true'])
  assert.notEqual(frozen.code, 0)
  assert.match(frozen.stderr, /nodia resume/)
  assert.deepEqual(await state('resume'), ['running', 'running'])
  // Stopped behind Nodia's back, as after the machine was switched off.
  docker('stop', '-t', '1', container)
  assert.deepEqual(await state('resume'), ['running', 'running'])
  assert.equal((await run(['cat', 'a'])).stdout, 'hi\n')

  // A shell is given a terminal by every layer on the way.
  const shell = await launch(
    'script',
    ['-qec', `${process.execPath} ${process.env.NODIA_TEST_CLI} shell --name shop`, '/dev/null'],
    { env: pc.env, cwd: pc.home, input: 'tty\nexit\n' }
  )
  assert.match(shell.stdout, /\/dev\/pts\/\d+/)

  assert.equal((await pc.nodia(['destroy', '--name', 'shop', '--confirm'])).code, 0)
  assert.equal(docker('ps', '-aq', '--filter', 'id=' + container), '')
  assert.equal((await pc.nodia(['ls', '--json'])).stdout.trim(), '[]')
}

// Takes the port a new container reserved just before the engine would bind it, as often as the
// file `occupy` says, and writes down which ports it took.
export function occupier(place: Place, times: number) {
  const dir = join(place.pc.root, 'occupier')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'occupy'), String(times))
  if (!existsSync(join(place.bin, 'docker-engine'))) {
    copyFileSync(join(place.bin, 'docker'), join(place.bin, 'docker-engine'))
    chmodSync(join(place.bin, 'docker-engine'), 0o755)
    writeFileSync(join(dir, 'taken'), '')
    executable(
      join(place.bin, 'docker'),
      `#!/bin/sh
if [ "$1" = --host ] && [ "$3" = start ] && [ "$(cat "${dir}/occupy")" -gt 0 ]; then
  echo $(($(cat "${dir}/occupy") - 1)) > "${dir}/occupy"
  port=$("${place.bin}/docker-engine" inspect --format '{{index .Config.Labels "io.swaplabs.nodia.access-port"}}' "$4")
  "${process.execPath}" -e 'require("node:net").createServer().listen(Number(process.argv[1]), "127.0.0.1", () => require("node:fs").appendFileSync(process.argv[2], process.argv[1] + "\\n"))' "$port" "${dir}/taken" </dev/null >/dev/null 2>&1 &
  until grep -qx "$port" "${dir}/taken"; do sleep 0.05; done
fi
exec "${place.bin}/docker-engine" "$@"
`
    )
  }
  return {
    taken: () => readFileSync(join(dir, 'taken'), 'utf8').split('\n').filter(Boolean).map(Number),
    // The listeners are this machine's processes, whatever HOME the engine's caller had.
    close: () => spawnSync('pkill', ['-f', join(dir, 'taken')])
  }
}

export async function reservesPort(place: Place, world: Stage) {
  const { pc, docker } = place
  const busy = occupier(place, 1)
  try {
    const { workspaceId, container } = await up(place, 'shop', imageOf(world))
    const port = service(pc, 'accessPort', 'shop', workspaceId) as number
    const [first] = busy.taken()
    assert.ok(
      first >= 20000 && first <= 29999 && port >= 20000 && port <= 29999,
      `${first} ${port}`
    )
    assert.notEqual(port, first)
    // The container that could not have its port is gone, and one took its place.
    const named = () =>
      docker('ps', '-aq', '--no-trunc', '--filter', `label=${owner}=${workspaceId}`)
    assert.equal(named(), container)
    // The same number on both sides, on loopback and nowhere else.
    assert.equal(docker('port', container), `${port}/tcp -> 127.0.0.1:${port}`)
    const listening = pc.nodia([
      'run',
      '--name',
      'shop',
      '--',
      'node',
      '-e',
      `require('node:net').createServer(function (s) { s.end('reached'); this.close() }).listen(${port})`
    ])
    const heard = await eventually(
      () =>
        new Promise<string | undefined>((resolve) => {
          let text = ''
          const socket = connect(port, '127.0.0.1')
          socket.on('data', (d) => (text += d))
          socket.on('error', () => resolve(undefined))
          socket.on('close', () => resolve(text || undefined))
        })
    )
    assert.equal(heard, 'reached')
    assert.equal((await listening).code, 0)

    docker('restart', '-t', '1', container)
    assert.equal(docker('port', container), `${port}/tcp -> 127.0.0.1:${port}`)
    assert.equal(service(pc, 'accessPort', 'shop', workspaceId), port)

    // Five tries, then it gives up and still leaves no container.
    writeFileSync(join(pc.root, 'occupier', 'occupy'), '9')
    const cwd = pc.project('unlucky')
    writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\n' + imageOf(world))
    const failed = await pc.nodia(
      ['up', '--name', 'unlucky', '--trust', '--json', ...place.where],
      { cwd }
    )
    assert.notEqual(failed.code, 0)
    const tried = busy.taken()
    assert.equal(tried.length, 6)
    assert.equal(new Set(tried).size, 6)
    const record = JSON.parse(
      readFileSync(join(pc.home, '.nodia', 'workspaces', 'unlucky.json'), 'utf8')
    )
    assert.equal(docker('ps', '-aq', '--filter', `name=nodia-${record.workspaceId}`), '')
    assert.equal(named(), container)
    for (const name of ['unlucky', 'shop'])
      assert.equal((await pc.nodia(['destroy', '--name', name, '--confirm'])).code, 0)
  } finally {
    busy.close()
  }
}

// A container that has our name but says it belongs to another workspace is somebody else's.
export async function leavesForeign(place: Place, world: Stage) {
  const { pc, docker } = place
  // Other runs may use the same engine at the same time.
  const id = 'ws-' + randomBytes(12).toString('hex')
  const foreign = docker(
    'create',
    '--name',
    'nodia-' + id,
    '--label',
    `${owner}=ws-${randomBytes(12).toString('hex')}`,
    '--entrypoint',
    '/bin/sh',
    world.image,
    '-c',
    'sleep 300'
  )
  try {
    docker('start', foreign)
    const socket = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    const registry = join(pc.home, '.nodia', 'workspaces')
    mkdirSync(registry, { recursive: true, mode: 0o700 })
    const target = place.host
      ? { provider: 'ssh', host: 'devbox', socket }
      : { provider: 'docker', socket }
    const record = (name: string, state: string, container?: string) =>
      writeFileSync(
        join(registry, name + '.json'),
        JSON.stringify({
          version: 1,
          name,
          workspaceId: id,
          project: pc.home,
          createdAt: Date.now(),
          state,
          target: { ...target, container }
        }),
        { mode: 0o600 }
      )
    // One creation that never learned its container, and one record that names this very one.
    record('half', 'creating')
    record('full', 'running', foreign)
    for (const name of ['half', 'full']) {
      const destroyed = await pc.nodia(['destroy', '--name', name, '--confirm'])
      assert.notEqual(destroyed.code, 0, name)
      assert.match(destroyed.stderr, /identity mismatch/)
    }
    for (const command of [
      ['run', '--name', 'full', '--', 'true'],
      ['pause', '--name', 'full']
    ])
      assert.notEqual((await pc.nodia(command)).code, 0, command[0])
    assert.throws(() => service(pc, 'hostCommand', 'full', id, 'true'), /identity mismatch/)
    assert.throws(() => service(pc, 'accessPort', 'full', id), /identity mismatch/)
    assert.equal(docker('inspect', '--format', '{{.State.Status}}', foreign), 'running')
  } finally {
    docker('rm', '-f', foreign)
  }
}
