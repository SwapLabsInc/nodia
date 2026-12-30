import { spawn } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline/promises'
import { word } from '../../workspaces/provider'
import { TailscaleBlocked, tailscaleThere, type Tailscale } from '../address'
import type { Guest } from '../enroll'
import { AccessFault } from '../protocol/schema'
import type { Candidate, Found } from './inventory'
import { alone, expose, laneOf, patiently } from './reach'

// How often a machine is asked whether a person has finished in the browser, and for how long.
const pollMs = 3000
const patienceMs = 5 * 60_000
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The address is one the Tailscale reading vouched for. It is handed to the desktop, not to a shell.
function open(url: string) {
  const chosen = process.env.BROWSER
  const program =
    chosen && !/\s/.test(chosen) ? chosen : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(program, [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {
    /* The address is on the screen as well. */
  }
}

// Waits until the machine says something else than `before`, a person presses Enter, or time is up.
async function changed(beside: () => Guest, before: Tailscale['state'], prompt: Interface) {
  const stop = new AbortController()
  const skipped = prompt.question('', { signal: stop.signal }).then(
    () => 'skipped' as const,
    () => undefined
  )
  const until = Date.now() + patienceMs
  try {
    while (Date.now() < until) {
      if ((await Promise.race([skipped, wait(pollMs)])) === 'skipped') return false
      const now = await tailscaleThere(beside()).catch(() => undefined)
      if (now && now.state !== before) return true
    }
    return false
  } finally {
    stop.abort()
  }
}

async function machine(
  host: string,
  candidate: Candidate,
  begin: () => Promise<void>,
  prompt?: Interface
) {
  const { stderr } = process
  if (candidate.place.kind !== 'machine') return
  const { beside } = candidate.place
  const later = () =>
    void stderr.write(`${candidate.label} cannot be opened from your phone yet.\n`)
  const there = (command: string) => `\n    ssh -t ${host} ${word(command)}\n\n`
  // Printed for a person to run: Nodia never downloads or runs an installer itself.
  const elsewhere = async (sentence: string, command: string) => {
    stderr.write(`${sentence}: run this in another terminal, then press Enter (n to skip).\n`)
    return !/^n/i.test((await prompt!.question(there(command))).trim())
  }
  const browser = async (sentence: string, url: string, state: Tailscale['state']) => {
    stderr.write(
      `${sentence}: finish at this address, which opens in your browser now (Enter to skip).\n\n    ${url}\n\n`
    )
    open(url)
    return changed(beside, state, prompt!)
  }
  // Each step leaves the machine in another state, so a few rounds end it one way or the other.
  for (let round = 0; round < 6; round++) {
    let tailscale: Tailscale
    try {
      tailscale = await patiently(() => tailscaleThere(beside()))
    } catch (error) {
      if (error instanceof AccessFault) stderr.write(error.message + '\n')
      return later()
    }
    if (tailscale.state === 'ready') return
    if (!prompt) return later()
    let carryOn: boolean
    if (tailscale.state === 'missing')
      carryOn = await elsewhere(
        `${host} has no Tailscale, which is how your phone reaches workspaces there`,
        'curl -fsSL https://tailscale.com/install.sh | sh'
      )
    else if (tailscale.state === 'stopped')
      carryOn = await elsewhere(`Tailscale on ${host} is not running`, 'sudo tailscale up')
    else if (tailscale.state === 'approval') {
      stderr.write(
        `Your Tailscale network has not approved ${host} yet: approve it on the machines page of the Tailscale admin console, then press Enter (n to skip).\n`
      )
      carryOn = !/^n/i.test((await prompt.question('')).trim())
    } else if (tailscale.state === 'login')
      carryOn = tailscale.url
        ? await browser(`Tailscale on ${host} is not signed in`, tailscale.url, 'login')
        : await elsewhere(
            `Tailscale on ${host} is not signed in, and prints where to do that`,
            'sudo tailscale up'
          )
    else {
      // Only asking to serve says where HTTPS is allowed, and what else is in the way. What that
      // could make is written down first, which takes records to write it in.
      await begin()
      const blocked = await alone(laneOf(candidate.place, candidate.workspace), () =>
        expose(candidate, true)
      ).then(
        () => undefined,
        (error: unknown) => error
      )
      if (!blocked) return
      const url =
        blocked instanceof TailscaleBlocked && blocked.tailscale.state === 'consent'
          ? blocked.tailscale.url
          : undefined
      if (blocked instanceof AccessFault && /--operator/.test(blocked.message))
        carryOn = await elsewhere(
          `Tailscale on ${host} only lets an administrator share a port`,
          'sudo tailscale set --operator=$USER'
        )
      else if (url)
        carryOn = await browser(
          'Your Tailscale network has not allowed HTTPS addresses yet',
          url,
          'consent'
        )
      else {
        if (blocked instanceof AccessFault) stderr.write(blocked.message + '\n')
        return later()
      }
    }
    if (!carryOn) return later()
  }
  later()
}

// Goes through what keeps the machines of SSH workspaces from being reached, one machine after the
// other. Without a terminal it says which workspaces are not reachable yet, and that is all.
// With a workspace named to pair through, only its machine matters, and no other is asked.
export async function tailscaleSteps(
  found: Found,
  shown: (workspace: string) => boolean,
  begin: () => Promise<void>,
  via?: string
) {
  const machines = new Map<string, Candidate>()
  for (const candidate of found.candidates)
    if (
      candidate.running &&
      shown(candidate.workspace) &&
      (via === undefined || candidate.workspace === via || candidate.label === via) &&
      candidate.place.kind === 'machine' &&
      !machines.has(candidate.place.host)
    )
      machines.set(candidate.place.host, candidate)
  if (!machines.size) return
  const prompt =
    process.stdin.isTTY && process.stderr.isTTY
      ? createInterface({ input: process.stdin, output: process.stderr })
      : undefined
  try {
    for (const [host, candidate] of machines) await machine(host, candidate, begin, prompt)
  } finally {
    prompt?.close()
  }
}
