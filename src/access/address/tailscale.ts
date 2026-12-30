import { z } from 'zod'
import { AccessFault, label, relayUrl } from '../protocol/schema'
import type { Address, Publisher, Tailscale } from '.'
import type { Ran, Run } from './command'

// Why `ensure` could not serve yet, when a person has to do something in Tailscale first.
// `tailscale.url`, where there is one, is the address to open.
export class TailscaleBlocked extends AccessFault {
  constructor(
    readonly tailscale: Exclude<Tailscale, { state: 'ready' }>,
    message: string
  ) {
    super('unavailable', message)
  }
}

// 'this computer' or 'that machine': the messages are read on the owner's computer.
type Where = string
const messages = {
  missing: (at: Where) =>
    `Tailscale is not installed on ${at}. Install it and sign in, then try again.`,
  stopped: (at: Where) => `Tailscale is not running on ${at}. Start it, then try again.`,
  login: (at: Where) => `Tailscale on ${at} is not signed in. Sign in there, then try again.`,
  approval: (at: Where) =>
    `Your Tailscale network has not let ${at} in yet. Approve it on the machines page of the Tailscale admin console, then try again.`,
  consent: (at: Where) =>
    `Your Tailscale network has not allowed HTTPS addresses for ${at} yet. Allow it once, then try again.`,
  operator: (at: Where) =>
    `Tailscale on ${at} only lets an administrator share a port. Run this there once, then try again: sudo tailscale set --operator=$USER`,
  foreign: (at: Where) =>
    `Tailscale on ${at} already serves this port for something else. Nodia left it as it is. Free the port, or choose another.`,
  silent: (at: Where) =>
    `Tailscale on ${at} did not answer in time. Check tailscale status there, then try again.`,
  unknown: (at: Where) =>
    `Tailscale on ${at} gave an answer Nodia does not understand. Check tailscale status there, update Tailscale if it is old, then try again.`
}
const blocked = (tailscale: Exclude<Tailscale, { state: 'ready' }>, at: Where) =>
  new TailscaleBlocked(tailscale, messages[tailscale.state](at))
const fault = (kind: 'silent' | 'unknown' | 'operator' | 'approval', at: Where) =>
  new AccessFault('unavailable', messages[kind](at))

const statusMs = 8_000
// Long enough for the command to do its work, short for one that waits for a person.
const serveMs = 5_000

// Only what is used. Everything else in the output may change between versions.
const status = z.object({
  BackendState: z.string().max(40),
  AuthURL: z.string().nullish(),
  Self: z
    .object({ DNSName: z.string().nullish(), UserID: z.union([z.number(), z.string()]).nullish() })
    .nullish(),
  User: z
    .record(
      z.string(),
      z.object({ ID: z.union([z.number(), z.string()]).nullish(), LoginName: z.string().nullish() })
    )
    .nullish(),
  CertDomains: z.array(z.string()).nullish()
})
const section = z.object({
  TCP: z
    .record(
      z.string(),
      z.object({
        HTTPS: z.boolean().nullish(),
        HTTP: z.boolean().nullish(),
        TCPForward: z.string().nullish()
      })
    )
    .nullish(),
  Web: z
    .record(
      z.string(),
      z.object({
        Handlers: z
          .record(
            z.string(),
            z.object({
              Proxy: z.string().nullish(),
              Path: z.string().nullish(),
              Text: z.string().nullish()
            })
          )
          .nullish()
      })
    )
    .nullish(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullish()
})
// What `serve` without `--bg` set up, for as long as that command runs in somebody's terminal.
const config = section
  .extend({ Foreground: z.record(z.string(), section.nullable()).nullish() })
  .nullable()

// Warnings may surround the JSON. Anything else that breaks it is an answer nobody understands.
function json(text: string): unknown {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  if (from < 0 || to < from) return text.trim() === 'null' ? null : undefined
  try {
    return JSON.parse(text.slice(from, to + 1))
  } catch {
    return undefined
  }
}

// An address a person will be asked to open. Only Tailscale's own sign-in host is passed on.
function trusted(value: string | null | undefined) {
  if (!value || value.length > 512 || !/^[\x21-\x7e]+$/.test(value)) return undefined
  try {
    const url = new URL(value)
    const safe =
      url.protocol === 'https:' &&
      url.hostname === 'login.tailscale.com' &&
      !url.port &&
      !url.username &&
      !url.password
    return safe ? url.href : undefined
  } catch {
    return undefined
  }
}
const printed = (ran: Ran) => {
  for (const [candidate] of (ran.out + '\n' + ran.err).matchAll(/https:\/\/[\x21-\x7e]{1,500}/g)) {
    const url = trusted(candidate)
    if (url) return url
  }
}

// The command has no exit code or JSON for these two, only words.
const down = /failed to connect to local tailscale|doesn't appear to be running/i
const denied = /access denied|--operator/i
const said = (ran: Ran, words: RegExp) => ran.code !== 0 && words.test(ran.err + ran.out)

const hostName =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/

export const read = async (run: Run, at: Where) => (await inspect(run, at)).tailscale

// The state, and the machine's name in the network wherever the answer has one.
async function inspect(
  run: Run,
  at: Where,
  until = Date.now() + 2 * statusMs
): Promise<{ tailscale: Tailscale; host?: string }> {
  const left = () => Math.max(1, Math.min(statusMs, until - Date.now()))
  const ran = await run(['status', '--json'], left())
  if (ran === 'missing') return { tailscale: { state: 'missing' } }
  let parsed = status.safeParse(json(ran.out))
  if (!parsed.success && ran.code !== 'timeout') {
    // A large network lists more peers than fit. This form leaves them out, and maybe names too.
    const small = await run(['status', '--json', '--peers=false'], left())
    const again = small === 'missing' ? undefined : status.safeParse(json(small.out))
    if (again?.success) parsed = again
  }
  if (!parsed.success) {
    if (ran.code === 'timeout') throw fault('silent', at)
    if (said(ran, down)) return { tailscale: { state: 'stopped' } }
    throw fault('unknown', at)
  }
  const { BackendState, AuthURL, Self, User, CertDomains } = parsed.data
  const name = (Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase()
  const host = hostName.test(name) ? name : undefined
  if (BackendState === 'Stopped') return { tailscale: { state: 'stopped' }, host }
  // Signed in already. Only somebody who runs that network can do the rest.
  if (BackendState === 'NeedsMachineAuth') throw fault('approval', at)
  if (BackendState === 'NeedsLogin')
    return { tailscale: { state: 'login', url: trusted(AuthURL) }, host }
  if (BackendState !== 'Running' || !host) throw fault('unknown', at)
  // Empty while the network has HTTPS certificates turned off.
  const certified = (CertDomains ?? []).map((d) => d.toLowerCase())
  if (!certified.length) return { tailscale: { state: 'consent' }, host }
  if (!certified.includes(host)) throw fault('unknown', at)
  const id = Self?.UserID
  const user =
    id == null
      ? undefined
      : (User?.[String(id)] ?? Object.values(User ?? {}).find((u) => u.ID === id))
  const account = label.safeParse(user?.LoginName)
  const tailscale: Tailscale = {
    state: 'ready',
    host,
    account: account.success ? account.data : undefined
  }
  return { tailscale, host }
}

export function serve(run: Run, port: number, at: Where): Publisher {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new AccessFault('invalid', 'Unknown address')
  const target = `http://127.0.0.1:${port}`
  const flags = ['serve', '--bg', `--https=${port}`, target]
  const left = (until: number, most: number) => Math.max(1, Math.min(most, until - Date.now()))

  // Who has this port: nobody, Nodia (exactly what `flags` makes), something else, or `stale`:
  // what Nodia made, but no longer under this machine's name. Without a name any of Nodia's counts.
  async function held(until: number, host?: string) {
    const ran = await run(['serve', 'status', '--json'], left(until, statusMs))
    if (ran === 'missing') return 'missing'
    if (ran.code === 'timeout') throw fault('silent', at)
    const parsed = config.safeParse(json(ran.out))
    if (ran.code !== 0 || !parsed.success) {
      if (said(ran, down)) throw blocked({ state: 'stopped' }, at)
      throw fault(said(ran, denied) ? 'operator' : 'unknown', at)
    }
    const on = ([name]: [string, unknown]) => name.endsWith(':' + port)
    const funnelled = (part?: z.infer<typeof section> | null) =>
      Object.entries(part?.AllowFunnel ?? {}).some((e) => on(e) && e[1])
    const uses = (part: z.infer<typeof section> | null) =>
      !!part?.TCP?.[String(port)] || Object.entries(part?.Web ?? {}).some(on) || funnelled(part)
    if (Object.values(parsed.data?.Foreground ?? {}).some(uses)) return 'foreign'
    const tcp = parsed.data?.TCP?.[String(port)]
    const web = Object.entries(parsed.data?.Web ?? {}).filter(on)
    if (!tcp && !web.length && !funnelled(parsed.data)) return 'free'
    const made = web.every(([, site]) => {
      const handlers = Object.entries(site.Handlers ?? {})
      const [mount, handler] = handlers[0] ?? []
      return (
        handlers.length === 1 &&
        mount === '/' &&
        handler?.Proxy === target &&
        !handler.Path &&
        !handler.Text
      )
    })
    if (
      !made ||
      funnelled(parsed.data) ||
      (tcp && (tcp.HTTPS !== true || tcp.HTTP || tcp.TCPForward))
    )
      return 'foreign'
    // Entries are kept under the machine's name, and one under an older name serves nobody.
    return tcp && web.some(([name]) => !host || name === `${host}:${port}`) ? 'ours' : 'stale'
  }
  // Called once the configuration has shown that a command did not do what was asked.
  function why(ran: Ran | 'missing', known?: Tailscale) {
    if (ran === 'missing') return blocked({ state: 'missing' }, at)
    const url = printed(ran)
    if (url || (ran.code === 'timeout' && known?.state === 'consent'))
      return blocked({ state: 'consent', url }, at)
    if (ran.code === 'timeout') return fault('silent', at)
    return fault(said(ran, denied) ? 'operator' : 'unknown', at)
  }

  return {
    async ensure(): Promise<Address> {
      const until = Date.now() + 45_000
      const { tailscale: before, host } = await inspect(run, at, until)
      if (before.state !== 'ready' && before.state !== 'consent') throw blocked(before, at)
      const holder = await held(until, host)
      if (holder === 'foreign') throw new AccessFault('conflict', messages.foreign(at))
      let ran: Ran | 'missing' | undefined
      // Without HTTPS the same command is how the address to allow it is learned.
      if (holder !== 'ours' || before.state === 'consent') {
        ran = await run(flags, left(until, serveMs))
        // Its reply may be lost, or worded in a new way. The configuration decides.
        if ((await held(until, host)) !== 'ours') throw why(ran, before)
      }
      const now = before.state === 'ready' ? before : (await inspect(run, at, until)).tailscale
      if (now.state === 'consent')
        throw blocked(
          { state: 'consent', url: ran && ran !== 'missing' ? printed(ran) : undefined },
          at
        )
      if (now.state !== 'ready') throw blocked(now, at)
      const url = relayUrl.safeParse(new URL(`https://${now.host}:${port}/`).href)
      if (!url.success) throw fault('unknown', at)
      return { url: url.data, listen: { host: '127.0.0.1', port } }
    },
    async withdraw() {
      const until = Date.now() + 30_000
      // The name tells this machine's entry from one left under an older name. Whatever keeps it
      // from being read here is reported by the next command.
      const known = await inspect(run, at, until).catch(() => undefined)
      if (known?.tailscale.state === 'missing') return
      // Something else on this port is not Nodia's to remove, and nothing at all is already done.
      if ((await held(until, known?.host)) !== 'ours') return
      // Never `reset`: that would take away everything else served from this machine.
      const ran = await run([...flags, 'off'], left(until, serveMs))
      if ((await held(until, known?.host)) === 'ours') throw why(ran)
    }
  }
}
