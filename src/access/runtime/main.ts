import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { AccessFault, target } from '../protocol/schema'
import { runAgent } from './agent'
import { ask as askPhone } from './chat/ask'
import { bridge } from './chat/bridge'
import { exits, runDaemon } from './daemon'
import { hostTerminal, launch } from './host'
import { dial } from '../local/peer'
import { directory, enroll, runningPid, software } from './store'
import { working } from './working'

const program = resolve(process.argv[1])
const [mode, argument, ...rest] = process.argv.slice(2)
const workspace = () => target.shape.workspace.parse(argument)
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

async function ask(message: object, id = workspace(), timeoutMs = 20_000) {
  process.chdir(directory(id))
  const peer = await dial('control.sock')
  try {
    const reply = await peer.ask<Record<string, unknown>>({ ...message }, timeoutMs)
    if (reply.error) throw new AccessFault('unavailable', String(reply.reason))
    delete reply.re
    return reply
  } finally {
    peer.close()
  }
}

// A few lines of shell restart the process after a crash and cost almost no memory while idle.
const supervisor = `
delay=1
while [ -e "$1" ]; do
  start=$(date +%s)
  "$0" "$1" daemon "$2"
  code=$?
  case $code in ${exits.done}|${exits.retired}|${exits.busy}) exit;; esac
  if [ $(($(date +%s) - start)) -gt 60 ]; then delay=1; fi
  sleep $delay
  if [ $delay -lt 60 ]; then delay=$((delay * 2)); fi
done`

async function start(id = workspace()) {
  const dir = directory(id)
  const lock = join(dir, 'daemon.pid')
  const supervise = () =>
    spawn('/bin/sh', ['-c', supervisor, process.execPath, program, id], {
      cwd: dir,
      detached: true,
      stdio: 'ignore'
    }).unref()
  let before = runningPid(lock)
  if (before === undefined) supervise()
  const began = Date.now()
  while (Date.now() < began + 15_000) {
    const status = await ask({ do: 'status' }, id, 3000).catch(() => undefined)
    if (status) return status
    // A process that was there before and has answered nothing for this long is not going to. An
    // earlier version could hang while stopping, for one. It is replaced. Terminals are not its
    // children, so they stay.
    if (before !== undefined && Date.now() - began > 5000 && runningPid(lock) === before) {
      process.kill(before, 'SIGKILL')
      for (let i = 0; i < 20 && runningPid(lock) !== undefined; i++) await pause(50)
      before = undefined
      if (runningPid(lock) === undefined) supervise()
    }
    await pause(100)
  }
  throw new AccessFault(
    'unavailable',
    'The workspace runtime did not start. Run nodia access enroll again.'
  )
}

async function stop(id = workspace()) {
  const dir = directory(id)
  await ask({ do: 'stop' }, id).catch(() => {})
  for (let i = 0; i < 50 && runningPid(join(dir, 'daemon.pid')) !== undefined; i++) await pause(100)
}

async function main(): Promise<unknown> {
  switch (mode) {
    case 'enroll': {
      const input = JSON.parse(await text(process.stdin))
      const id = target.parse(input.target).workspace
      const path = join(directory(id), 'identity.json')
      const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
      const result = await enroll(input)
      // A process still using the previous binding or address ends here, and one that was running
      // comes back with the new one. Terminals live in their own processes.
      if (before !== undefined && before !== readFileSync(path, 'utf8')) {
        const lock = join(directory(id), 'daemon.pid')
        const running = runningPid(lock) !== undefined
        await stop(id)
        // Taking the old process for the new one would report an address that is not in effect.
        if (runningPid(lock) !== undefined)
          throw new AccessFault(
            'unavailable',
            'The workspace runtime did not stop. Run nodia access enroll again.'
          )
        if (running) await start(id)
      }
      return result
    }
    case 'apply': {
      const { snapshot } = JSON.parse(await text(process.stdin))
      await start()
      return ask({ do: 'apply', snapshot })
    }
    case 'status': {
      const installed = existsSync(join(directory(workspace()), 'identity.json'))
      const status = await ask({ do: 'status' }).catch(() => undefined)
      return { installed, running: status !== undefined, software, ...status }
    }
    // Starts it again after the machine or container restarted.
    case 'start':
      return start()
    case 'stop':
      return stop().then(() => ({}))
    case 'activity':
      return working(workspace())
    case 'remove': {
      await stop()
      const dir = directory(workspace())
      if (!existsSync(dir)) return {}
      // One that hangs would go on serving phones after this has said that it is gone.
      const hung = runningPid(join(dir, 'daemon.pid'))
      if (hung !== undefined) process.kill(hung, 'SIGKILL')
      process.chdir(dir)
      for (const name of existsSync('t') ? readdirSync('t') : [])
        if (name.endsWith('.sock')) {
          const peer = await dial(join('t', name)).catch(() => undefined)
          peer?.send({ do: 'stop' })
          setTimeout(() => peer?.close(), 200)
        }
      await pause(300)
      process.chdir('/')
      rmSync(dir, { recursive: true, force: true })
      return {}
    }
    case 'daemon':
      process.exit(await runDaemon(workspace(), program))
    case 'host':
      await hostTerminal(argument, launch.parse(JSON.parse(await text(process.stdin))))
      process.exit(0)
    case 'hook': {
      // Runs inside an agent, so it must never fail loudly or hold the agent up.
      const socket = process.env.NODIA_TERMINAL
      if (!socket) process.exit(0)
      setTimeout(() => process.exit(0), 1000).unref()
      // A socket's full path may be longer than the system allows. Its name never is.
      process.chdir(dirname(socket))
      const peer = await dial(basename(socket))
      await peer.ask({ do: 'activity', state: argument }, 800)
      process.exit(0)
    }
    // Both run inside Claude Code, under the same rule as the hook above.
    case 'ask':
      await askPhone()
      process.exit(0)
    case 'bridge':
      await bridge()
      process.exit(0)
    case 'agent':
      return runAgent(workspace(), program, rest)
  }
  throw new Error('Unsupported command')
}

main().then(
  (result) => {
    if (result !== undefined && mode !== 'agent') {
      console.log(JSON.stringify(result))
      process.exit(0)
    }
  },
  (error) => {
    if (mode === 'hook' || mode === 'ask' || mode === 'bridge') process.exit(0)
    const message =
      error instanceof AccessFault || mode === 'agent' ? error.message : 'Invalid request'
    console.error('nodia-runtime:', message)
    process.exit(1)
  }
)
