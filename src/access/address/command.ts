import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Fault } from '../../errors'
import type { Guest } from '../enroll'
import { AccessFault } from '../protocol/schema'

export type Ran = { code: number | 'timeout'; out: string; err: string }
// Runs `tailscale` with these arguments where it lives. 'missing' when no such program is there.
export type Run = (args: string[], timeoutMs: number) => Promise<Ran | 'missing'>

// A guest returns at most 1 MB, and both streams travel in it as base64.
const outCap = 384 * 1024
const errCap = 64 * 1024
const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

function local(program: string, args: string[], timeoutMs: number) {
  return new Promise<Ran | 'missing'>((resolve) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const keep = (cap: number) => {
      const chunks: Buffer[] = []
      let size = 0
      return {
        add(chunk: Buffer) {
          if (size < cap) chunks.push(chunk.subarray(0, cap - size))
          size += chunk.length
        },
        text: () => Buffer.concat(chunks).toString('utf8')
      }
    }
    const out = keep(outCap)
    const err = keep(errCap)
    child.stdout.on('data', out.add)
    child.stderr.on('data', err.add)
    const finish = (code: Ran['code'] | 'missing') => {
      clearTimeout(timer)
      resolve(code === 'missing' ? code : { code, out: out.text(), err: err.text() })
    }
    // A command that waits for a person never ends by itself. What it printed so far is the answer.
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      finish('timeout')
    }, timeoutMs)
    child.on('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ENOENT' ? 'missing' : -1)
    )
    child.on('close', (code) => finish(code ?? -1))
  })
}
export const here: Run = async (args, timeoutMs) => {
  // The macOS app does not put its command on PATH unless asked to.
  for (const program of process.platform === 'darwin' ? ['tailscale', app] : ['tailscale']) {
    const ran = await local(program, args, timeoutMs)
    if (ran !== 'missing') return ran
  }
  return 'missing'
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const unreachable = 'Could not reach that machine. Check that it is on, then try again.'
const tools =
  'That machine needs the timeout and base64 commands. Install coreutils there, then try again.'

export const there =
  (guest: Guest): Run =>
  async (args, timeoutMs) => {
    // The channel may add lines of its own, and the program's output is not trusted either. Only
    // the line that carries this name counts, and the output travels inside it as base64.
    const mark = 'nodia-' + randomBytes(8).toString('hex')
    const script = `umask 077
bin=$(command -v tailscale 2>/dev/null) || { echo '${mark} missing'; exit 0; }
command -v timeout >/dev/null 2>&1 && command -v base64 >/dev/null 2>&1 && dir=$(mktemp -d) || { echo '${mark} tools'; exit 0; }
timeout -k 1 ${Math.ceil(timeoutMs / 1000)} "$bin" ${args.map(quote).join(' ')} >"$dir/out" 2>"$dir/err" </dev/null
code=$?
printf '${mark} ran %s %s %s\\n' "$code" "$(head -c ${outCap} "$dir/out" | base64 | tr -d '\\n')" "$(head -c ${errCap} "$dir/err" | base64 | tr -d '\\n')"
rm -rf "$dir"`
    let output: string
    try {
      output = await guest.run(script, undefined, timeoutMs + 15_000)
    } catch (error) {
      // Somebody else is using that workspace for a moment. That says nothing about the machine,
      // and whoever asked may ask again.
      if (error instanceof Fault && error.code === 'busy') throw error
      throw new AccessFault('unavailable', unreachable)
    }
    const line = output
      .slice(-2 * 1024 * 1024)
      .split('\n')
      .findLast((l) => l.startsWith(mark + ' '))
    const framed = new RegExp(
      `^${mark} (?:(missing|tools)|ran (\\d{1,3}) ([A-Za-z0-9+/=]*) ([A-Za-z0-9+/=]*))\\r?$`
    ).exec(line ?? '')
    if (!framed) throw new AccessFault('unavailable', unreachable)
    if (framed[1] === 'missing') return 'missing'
    if (framed[1] === 'tools') throw new AccessFault('unavailable', tools)
    const code = Number(framed[2])
    const text = (base64: string) => Buffer.from(base64, 'base64').toString('utf8')
    return {
      // What `timeout` exits with after ending the command, politely or not.
      code: code === 124 || code === 137 ? 'timeout' : code,
      out: text(framed[3]),
      err: text(framed[4])
    }
  }
