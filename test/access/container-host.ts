import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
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
    State: { Status: string; Pid: number; Error: string }
    HostConfig: {
      PortBindings: Record<string, Binding[]>
      RestartPolicy: { Name: string }
      NetworkMode: string
    } & Record<string, unknown>
    NetworkSettings: { Ports: Record<string, Binding[]>; Networks: Record<string, object> }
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
        ? { ...box, State: { ...box.State, Status: 'exited', Pid: 0 } }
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
    box.State = { ...box.State, Status: 'exited', Pid: 0 }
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
  // Ports are out for a container that is on a network, and on none without. Docker 29 takes a
  // container off the network on which a port could not be had: the one it joined last, here.
  const publish = async (box: Box, starting = false) => {
    box.NetworkSettings.Ports = {}
    const joined = Object.keys(box.NetworkSettings.Networks)
    for (const [inner, [at]] of joined.length ? Object.entries(box.HostConfig.PortBindings) : []) {
      // Without a number Docker picks one, and a different one every time.
      const port = await listen(at.HostIp, Number(at.HostPort))
      if (!port) {
        const problem = `failed to set up container networking: failed to bind host port ${at.HostIp}:${at.HostPort}/tcp: address already in use`
        box.NetworkSettings.Ports = {}
        delete box.NetworkSettings.Networks[joined.at(-1)!]
        if (starting) box.State.Error = problem
        save(box)
        refuse('Error response from daemon: ' + problem)
      }
      box.NetworkSettings.Ports[inner] = [{ HostIp: at.HostIp, HostPort: String(port) }]
    }
  }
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

  const launch = async (box: Box) => {
    await publish(box, true)
    const main = spawn(box.Config.Entrypoint[0], box.Config.Cmd, {
      ...world(box),
      detached: true,
      stdio: 'ignore'
    })
    main.unref()
    box.State = { Status: 'running', Pid: main.pid ?? 0, Error: '' }
    save(box)
  }

  async function act() {
    switch (verb) {
      case 'context': {
        // A named context is a file with its endpoint. The one that is not named is this engine.
        const name = args.includes('--') ? args.at(-1)! : process.env.DOCKER_CONTEXT
        const known = join(root, 'contexts', name ?? '')
        if (name && !fs.existsSync(known)) refuse(`context "${name}" does not exist`)
        const host = name ? fs.readFileSync(known, 'utf8') : (process.env.DOCKER_HOST ?? socket)
        return console.log(
          render(option('--format') ?? '', { Endpoints: { docker: { Host: host } } })
        )
      }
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
          State: { Status: 'created', Pid: 0, Error: '' },
          HostConfig: {
            PortBindings: bindings,
            NanoCpus: Number(one['--cpus'] ?? 0) * 1e9,
            Memory: memory ? Number(memory[1]) * 1024 ** ' kmg'.indexOf(memory[2]) : 0,
            PidsLimit: Number(one['--pids-limit'] ?? 0),
            CapDrop: many['--cap-drop'],
            SecurityOpt: many['--security-opt'],
            RestartPolicy: { Name: one['--restart'] ?? 'no' },
            NetworkMode: 'bridge'
          },
          NetworkSettings: { Ports: {}, Networks: { bridge: {} } }
        })
        return console.log(id)
      }
      case 'start':
      case 'restart': {
        const box = find(args.at(-1))
        if (verb === 'restart') stop(box)
        if (box.State.Status !== 'running') await launch(box)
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
      case 'update': {
        const box = find(args.at(-1))
        box.HostConfig.RestartPolicy = { Name: option('--restart') ?? 'no' }
        return save(box)
      }
      case 'network': {
        const [change, network] = args
        const box = find(args.at(-1))
        const joined = network in box.NetworkSettings.Networks
        if (joined === (change === 'connect'))
          refuse(
            joined
              ? `Error response from daemon: endpoint with name ${box.Name.slice(1)} already exists in network ${network}`
              : `Error response from daemon: container ${box.Id} is not connected to network ${network}`
          )
        if (joined) delete box.NetworkSettings.Networks[network]
        else box.NetworkSettings.Networks[network] = {}
        if (['running', 'paused'].includes(box.State.Status)) await publish(box)
        return save(box)
      }
      // Not a Docker command. What a restart of the machine does to one container: every process
      // in it ends, frozen or not, and only its restart policy brings it back.
      case 'crash': {
        const box = find(args.at(-1))
        stop(box)
        if (box.HostConfig.RestartPolicy.Name === 'unless-stopped') await launch(box)
        return
      }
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
// `real` is whether the engine is: without one, or when a test asks, containers are the stand-in's.
export async function stage(real = !!engine): Promise<Stage> {
  if (!engine || !real) {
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
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 300_000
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
    `ListenAddress 127.0.0.1:${port}\nHostKey ${dir}/host\nAuthorizedKeysFile ${dir}/authorized\nPidFile none\nUsePAM no\nStrictModes no\nPasswordAuthentication no\nAcceptEnv DOCKER_HOST DOCKER_CONTEXT\nSetEnv HOME=${home} SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH=${options.path ?? `${bin}:${process.env.PATH}`}\n`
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
    // These block the whole file, which a test's own time limit cannot interrupt.
    execFileSync(join(bin, 'docker'), args, {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000
    }).trim()
const real = () => `#!/bin/sh\nexec ${process.env.NODIA_TEST_DOCKER} "$@"\n`

// With the real engine, or with the stand-in that every computer of a test starts out with.
export function local(pc: Computer, pretend = !engine): Place {
  const bin = join(pc.root, 'bin')
  if (pretend) return { pc, where: [], bin, docker: direct(bin, { ...process.env, HOME: pc.home }) }
  executable(join(bin, 'docker'), real())
  return { pc, where: [], bin, docker: direct(bin) }
}
// Places that come before the account's own in the search for a docker outside the PATH. A machine
// that has one there cannot show what happens without.
const shadowed = ['/usr/local/bin', '/opt/homebrew/bin'].some((dir) =>
  existsSync(join(dir, 'docker'))
)
export const installed = shadowed || existsSync('/usr/bin/docker')
// Where a test puts a docker for an account that has none in its PATH.
export const beyond = (home: string, bin: string) => (shadowed ? bin : join(home, '.docker', 'bin'))
// Every tool of this machine except docker, as a PATH for an account that does not have it there.
function withoutDocker(pc: Computer) {
  const tools = join(pc.root, 'tools')
  mkdirSync(tools)
  for (const dir of (process.env.PATH ?? '').split(':').reverse())
    for (const tool of existsSync(dir) ? readdirSync(dir) : [])
      if (tool !== 'docker') {
        // Not `rmSync`: older Node.js follows a link to a directory and refuses.
        if (lstatSync(join(tools, tool), { throwIfNoEntry: false })) unlinkSync(join(tools, tool))
        symlinkSync(join(dir, tool), join(tools, tool))
      }
  return tools
}
// The engine on the far side is the real one where there is one, and the stand-in where not.
// `outside` keeps docker out of the session's PATH, in the place where Docker Desktop puts it.
export async function remote(pc: Computer, options: { outside?: boolean; pretend?: boolean } = {}) {
  const outside = options.outside && !shadowed
  const host = await sshHost(pc, outside ? { path: withoutDocker(pc) } : {})
  const bin = outside ? join(host.home, '.docker', 'bin') : host.bin
  if (engine && !options.pretend) {
    mkdirSync(bin, { recursive: true })
    executable(join(bin, 'docker'), real())
  } else standIn(bin)
  return {
    pc,
    where: ['--provider', 'ssh', '--host', 'devbox'],
    bin,
    docker: direct(bin, { ...process.env, HOME: host.home }),
    host
  } satisfies Place
}
// From now on the machine of this name takes twenty seconds to say nothing.
export function silence(pc: Computer, name: string) {
  const ssh = join(pc.root, 'bin', 'ssh')
  const through = readFileSync(ssh, 'utf8').replace('#!/bin/sh\n', '')
  executable(ssh, `#!/bin/sh\ncase " $* " in *" -- ${name} "*) exec sleep 20;; esac\n${through}`)
}

// What a restart of the machine does to one container: every process in it ends, frozen or not,
// and only its restart policy brings it back.
export function crash(place: Place, container: string) {
  if (!engine) return void place.docker('crash', container)
  if (place.docker('inspect', '--format', '{{.State.Status}}', container) === 'paused')
    place.docker('unpause', container)
  // It ends this command's own shell too, so its exit code says nothing.
  spawnSync(join(place.bin, 'docker'), ['exec', container, '/bin/sh', '-c', 'kill -9 -1'], {
    timeout: 60_000
  })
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
  return { workspaceId, container, said: made.stderr }
}

// `src` reads HOME when it loads, so its functions run in a process that has the computer's HOME:
// the test file itself, started again. `serving` is what that process does instead of testing.
export function service(
  pc: Computer,
  ...call:
    | ['accessPort', string, string]
    | ['hostCommand', string, string, string]
    | ['machineCommand', string, string]
    | ['beside', string, string, string, string]
): unknown {
  const child = spawnSync(process.execPath, [process.argv[1]], {
    encoding: 'utf8',
    cwd: pc.home,
    env: { ...pc.env, NODIA_TEST_SERVICE: JSON.stringify(call) },
    timeout: 90_000
  })
  const reply = JSON.parse(child.stdout) as { value?: unknown; error?: string }
  if (reply.error !== undefined) throw new Error(reply.error)
  return reply.value
}
type Built = { program: string; args: string[] }
// What one process sees that asks about a healthy workspace and a silent one at the same time.
export type Beside = {
  // Until it held the commands for both.
  built: number
  // Until the healthy workspace had answered.
  answered: number
  output: string
  // The longest that the process could do nothing else.
  stalled: number
  // How the reading of the silent machine's port ended, and when.
  port: string
  gaveUp: number
}
export async function serving(
  load: () => Promise<{
    accessPort: (name: string, expected: string, limit?: number) => Promise<number | undefined>
    guestCommand: (name: string, expected: string, script: string) => Promise<Built>
    hostCommand: (name: string, expected: string, script: string) => Promise<Built>
    machineCommand: (machine: string, script: string) => Built
  }>
) {
  if (!process.env.NODIA_TEST_SERVICE) return
  const [call, ...rest] = JSON.parse(process.env.NODIA_TEST_SERVICE) as string[]
  const ran = ({ program, args }: Built) => execFileSync(program, args, { encoding: 'utf8' }).trim()
  let reply: object
  try {
    const { accessPort, guestCommand, hostCommand, machineCommand } = await load()
    if (call === 'accessPort') reply = { value: await accessPort(rest[0], rest[1]) }
    else if (call === 'hostCommand')
      reply = { value: ran(await hostCommand(rest[0], rest[1], rest[2])) }
    else if (call === 'machineCommand') reply = { value: ran(machineCommand(rest[0], rest[1])) }
    else {
      const [near, nearId, far, farId] = rest
      const start = performance.now()
      const since = () => Math.round(performance.now() - start)
      let stalled = 0
      let last = start
      const ticking = setInterval(() => {
        stalled = Math.max(stalled, performance.now() - last)
        last = performance.now()
      }, 20)
      const reading = accessPort(far, farId, 1500).then(
        () => ['answered', since()] as const,
        (error: Error) => [error.message, since()] as const
      )
      // By now the reading is out on the network and waits there. The silent machine's own
      // commands are still handed out at once: nothing of it is held meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 100))
      await guestCommand(far, farId, 'true')
      await hostCommand(far, farId, 'true')
      const { program, args } = await guestCommand(near, nearId, 'echo fine')
      const built = since()
      const output = await new Promise<string>((resolve) =>
        execFile(program, args, (_, stdout) => resolve(stdout.trim()))
      )
      const answered = since()
      const [port, gaveUp] = await reading
      clearInterval(ticking)
      reply = {
        value: { built, answered, output, stalled: Math.round(stalled), port, gaveUp } as Beside
      }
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
  const { workspaceId, container, said } = await up(
    place,
    'shop',
    `${imageOf(world)}  cpu: 1\n  memory: 1GB\nports: [${spare}]\nsetup:\n  - echo made > by-setup\n`
  )
  // The first workspace on a machine is the moment to say what Docker there amounts to: to the
  // person, beside the answer and not in it.
  assert.equal(/full control/.test(said), !!place.host, said)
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
  if (!place.host) return
  // With the container gone its machine is still reached by name, for what was set up beside it.
  const beside = 'echo "${NODIA_STAND_IN:-beside} $HOME"'
  assert.equal(service(pc, 'machineCommand', 'devbox', beside), 'beside ' + place.host.home)
  assert.throws(() => service(pc, 'machineCommand', '-oProxyCommand=true', beside), /--host/)
}

// A record as `nodia up` leaves it, for a container that a test made by hand.
export function register(
  place: Place,
  name: string,
  workspaceId: string,
  state: 'creating' | 'running',
  container?: string,
  host = 'devbox'
) {
  const registry = join(place.pc.home, '.nodia', 'workspaces')
  mkdirSync(registry, { recursive: true, mode: 0o700 })
  const socket = place.docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
  writeFileSync(
    join(registry, name + '.json'),
    JSON.stringify({
      version: 1,
      name,
      workspaceId,
      project: place.pc.home,
      createdAt: Date.now(),
      state,
      target: place.host
        ? { provider: 'ssh', host, socket, container }
        : { provider: 'docker', socket, container }
    }),
    { mode: 0o600 }
  )
}
const recorded = (pc: Computer, name: string) =>
  JSON.parse(readFileSync(join(pc.home, '.nodia', 'workspaces', name + '.json'), 'utf8')) as {
    workspaceId: string
  }
export const listening = (port: number) =>
  new Promise<ReturnType<typeof createServer>>((resolve) => {
    const server = createServer().listen(port, '127.0.0.1', () => resolve(server))
  })

// Takes the port a new container reserved just before the engine would bind it, as often as the
// file `occupy` says, and writes down each port it took.
export function occupier(place: Place) {
  const dir = join(place.pc.root, 'occupier')
  mkdirSync(dir)
  writeFileSync(join(dir, 'occupy'), '0')
  writeFileSync(join(dir, 'taken'), '')
  copyFileSync(join(place.bin, 'docker'), join(place.bin, 'docker-engine'))
  chmodSync(join(place.bin, 'docker-engine'), 0o755)
  // A port that somebody else already holds is taken just as well, and written down too.
  const hold = `const [port, list] = process.argv.slice(1), note = () => require("node:fs").appendFileSync(list, port + "\\n"); require("node:net").createServer().on("error", note).listen(Number(port), "127.0.0.1", note)`
  executable(
    join(place.bin, 'docker'),
    `#!/bin/sh
if [ "$1" = --host ] && [ "$3" = start ] && [ "$(cat "${dir}/occupy")" -gt 0 ]; then
  echo $(($(cat "${dir}/occupy") - 1)) > "${dir}/occupy"
  port=$("${place.bin}/docker-engine" inspect --format '{{index .Config.Labels "io.swaplabs.nodia.access-port"}}' "$4")
  before=$(wc -l < "${dir}/taken")
  "${process.execPath}" -e '${hold}' "$port" "${dir}/taken" </dev/null >/dev/null 2>&1 &
  waited=0
  until [ "$(wc -l < "${dir}/taken")" -gt "$before" ] || [ $waited -ge 100 ]; do
    sleep 0.05
    waited=$((waited + 1))
  done
fi
if [ "$3 $4" = 'network connect' ] && [ -e "${dir}/severed" ]; then
  echo 'Error response from daemon: no' >&2
  exit 1
fi
exec "${place.bin}/docker-engine" "$@"
`
  )
  return {
    times: (n: number) => writeFileSync(join(dir, 'occupy'), String(n)),
    // While this holds, the engine refuses to let a container join a network.
    severed: (on: boolean) =>
      on ? writeFileSync(join(dir, 'severed'), '') : rmSync(join(dir, 'severed')),
    taken: () => readFileSync(join(dir, 'taken'), 'utf8').split('\n').filter(Boolean).map(Number),
    // The listeners are this machine's processes, whatever HOME the engine's caller had.
    close: () => spawnSync('pkill', ['-f', join(dir, 'taken')])
  }
}

export async function reservesPort(place: Place, world: Stage) {
  const { pc, docker } = place
  const busy = occupier(place)
  const undo: (() => unknown)[] = [() => busy.close()]
  const up2 = async (name: string, config: string) => {
    const cwd = pc.project(name)
    writeFileSync(join(cwd, 'nodia.yaml'), 'version: 1\n' + config)
    return pc.nodia(['up', '--name', name, '--trust', '--json', ...place.where], { cwd })
  }
  const named = (id: string) => docker('ps', '-aq', '--no-trunc', '--filter', `name=nodia-${id}`)
  const destroyed = async (name: string) =>
    assert.equal((await pc.nodia(['destroy', '--name', name, '--confirm'])).code, 0, name)
  try {
    busy.times(1)
    const { workspaceId, container } = await up(place, 'shop', imageOf(world))
    const port = service(pc, 'accessPort', 'shop', workspaceId) as number
    const [first] = busy.taken()
    assert.ok(
      first >= 20000 && first <= 29999 && port >= 20000 && port <= 29999,
      `${first} ${port}`
    )
    assert.notEqual(port, first)
    // The container that could not have its port is gone, and one took its place.
    assert.equal(named(workspaceId), container)
    const resume = () => pc.nodia(['resume', '--name', 'shop', '--json'])
    const reached = async () => {
      const served = pc.nodia([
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
      assert.equal((await served).code, 0)
      return heard
    }
    // The same number on both sides, on loopback and nowhere else.
    assert.equal(docker('port', container), `${port}/tcp -> 127.0.0.1:${port}`)
    assert.equal(await reached(), 'reached')

    docker('restart', '-t', '1', container)
    assert.equal(docker('port', container), `${port}/tcp -> 127.0.0.1:${port}`)
    assert.equal(service(pc, 'accessPort', 'shop', workspaceId), port)

    // Stopped, with somebody else on its port: it keeps the number and says which one is in the
    // way. Docker 29 takes a container off its network when a start fails there, and would start
    // it on none from then on, with no port out. It is put back at once. While the engine does not
    // let it back, nothing is started on no network: a resume says so and points away from no work
    // that is intact, and the next one tries again.
    docker('stop', '-t', '1', container)
    assert.equal(service(pc, 'accessPort', 'shop', workspaceId), port)
    const squatter = await listening(port)
    busy.severed(true)
    const blocked = await resume()
    await new Promise((resolve) => squatter.close(resolve))
    assert.notEqual(blocked.code, 0)
    assert.match(blocked.stderr, new RegExp(`\\b${port}\\b`))
    const unrepaired = await resume()
    busy.severed(false)
    assert.notEqual(unrepaired.code, 0)
    assert.match(unrepaired.stderr, /nodia resume/)
    assert.doesNotMatch(unrepaired.stderr, /destroy/)
    assert.equal(docker('inspect', '--format', '{{.State.Status}}', container), 'exited')
    assert.equal(JSON.parse((await resume()).stdout).state, 'running')
    assert.equal(docker('port', container), `${port}/tcp -> 127.0.0.1:${port}`)
    assert.equal(service(pc, 'accessPort', 'shop', workspaceId), port)
    assert.equal((await pc.nodia(['run', '--name', 'shop', '--', 'cat', 'a'])).stdout, 'hi\n')
    assert.equal(await reached(), 'reached')

    // Five tries, then it gives up and still leaves no container.
    const before = busy.taken().length
    busy.times(9)
    assert.notEqual((await up2('unlucky', imageOf(world))).code, 0)
    busy.times(0)
    const tried = busy.taken().slice(before)
    assert.equal(tried.length, 5)
    assert.equal(new Set(tried).size, 5)
    assert.equal(named(recorded(pc, 'unlucky').workspaceId), '')
    assert.equal(named(workspaceId), container)
    await destroyed('unlucky')

    // A taken port from nodia.yaml is the person's to sort out. No other number is tried for
    // them, and the container stays to be looked at.
    const theirs = await listening(0)
    undo.push(() => theirs.close())
    const { port: held } = theirs.address() as AddressInfo
    assert.notEqual((await up2('clash', `${imageOf(world)}ports: [${held}]\n`)).code, 0)
    assert.match(named(recorded(pc, 'clash').workspaceId), /^[a-f0-9]{64}$/)
    await destroyed('clash')

    // A label alone is not a port: without the publication behind it nothing is answered.
    const id = 'ws-' + randomBytes(12).toString('hex')
    const claims = docker(
      'create',
      '--name',
      'nodia-' + id,
      '--label',
      `${owner}=${id}`,
      '--label',
      `io.swaplabs.nodia.access-port=${port}`,
      '--entrypoint',
      '/bin/sh',
      world.image,
      '-c',
      'sleep 300'
    )
    undo.push(() => docker('rm', '-f', claims))
    register(place, 'claims', id, 'running', claims)
    assert.throws(() => service(pc, 'accessPort', 'claims', id), /not published/)
    await destroyed('shop')
  } finally {
    for (const step of undo.reverse()) await step()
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
    // One creation that never learned its container, and one record that names this very one.
    register(place, 'half', id, 'creating')
    register(place, 'full', id, 'running', foreign)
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
