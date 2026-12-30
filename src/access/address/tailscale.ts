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
const fault = (kind: 'silent' | 'unknown' | 'operator', at: Where) =>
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
const config = z
  .object({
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

export async function read(run: Run, at: Where, until = Date.now() + 2 * statusMs) {
  const left = () => Math.max(1, Math.min(statusMs, until - Date.now()))
  const ran = await run(['status', '--json'], left())
  if (ran === 'missing') return { state: 'missing' } as const
  let parsed = status.safeParse(json(ran.out))
  if (!parsed.success && ran.code !== 'timeout') {
    // A large network lists more peers than fit. This form leaves them out, and maybe names too.
    const small = await run(['status', '--json', '--peers=false'], left())
    const again = small === 'missing' ? undefined : status.safeParse(json(small.out))
    if (again?.success) parsed = again
  }
  if (!parsed.success) {
    if (ran.code === 'timeout') throw fault('silent', at)
    if (said(ran, down)) return { state: 'stopped' } as const
    throw fault('unknown', at)
  }
  const { BackendState, AuthURL, Self, User, CertDomains } = parsed.data
  if (BackendState === 'Stopped') return { state: 'stopped' } as const
  if (BackendState === 'NeedsLogin' || BackendState === 'NeedsMachineAuth')
    return { state: 'login', url: trusted(AuthURL) } as const
  if (BackendState !== 'Running') throw fault('unknown', at)
  const host = (Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase()
  if (!hostName.test(host)) throw fault('unknown', at)
  // Empty while the network has HTTPS certificates turned off.
  const certified = (CertDomains ?? []).map((d) => d.toLowerCase())
  if (!certified.length) return { state: 'consent' } as const
  if (!certified.includes(host)) throw fault('unknown', at)
  const id = Self?.UserID
  const user =
    id == null
      ? undefined
      : (User?.[String(id)] ?? Object.values(User ?? {}).find((u) => u.ID === id))
  const account = label.safeParse(user?.LoginName)
  return { state: 'ready', host, account: account.success ? account.data : undefined } as const
}

export function serve(run: Run, port: number, at: Where): Publisher {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new AccessFault('invalid', 'Unknown address')
  const target = `http://127.0.0.1:${port}`
  const flags = ['serve', '--bg', `--https=${port}`, target]
  const left = (until: number, most: number) => Math.max(1, Math.min(most, until - Date.now()))

  // Who has this port: nobody, Nodia (exactly what `flags` makes), or something else.
  async function held(until: number) {
    const ran = await run(['serve', 'status', '--json'], left(until, statusMs))
    if (ran === 'missing') return 'missing'
    if (ran.code === 'timeout') throw fault('silent', at)
    const parsed = config.safeParse(json(ran.out))
    if (ran.code !== 0 || !parsed.success) {
      if (said(ran, down)) throw blocked({ state: 'stopped' }, at)
      throw fault(said(ran, denied) ? 'operator' : 'unknown', at)
    }
    const tcp = parsed.data?.TCP?.[String(port)]
    const on = ([name]: [string, unknown]) => name.endsWith(':' + port)
    const web = Object.entries(parsed.data?.Web ?? {}).filter(on)
    const funnel = Object.entries(parsed.data?.AllowFunnel ?? {}).some((e) => on(e) && e[1])
    if (!tcp && !web.length && !funnel) return 'free'
    const handlers = Object.entries(web[0]?.[1].Handlers ?? {})
    const [mount, handler] = handlers[0] ?? []
    return tcp?.HTTPS === true &&
      !tcp.HTTP &&
      !tcp.TCPForward &&
      !funnel &&
      web.length === 1 &&
      handlers.length === 1 &&
      mount === '/' &&
      handler?.Proxy === target &&
      !handler.Path &&
      !handler.Text
      ? 'ours'
      : 'foreign'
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
      const before = await read(run, at, until)
      if (before.state !== 'ready' && before.state !== 'consent') throw blocked(before, at)
      const holder = await held(until)
      if (holder === 'foreign') throw new AccessFault('conflict', messages.foreign(at))
      let ran: Ran | 'missing' | undefined
      // Without HTTPS the same command is how the address to allow it is learned.
      if (holder !== 'ours' || before.state === 'consent') {
        ran = await run(flags, left(until, serveMs))
        // Its reply may be lost, or worded in a new way. The configuration decides.
        if ((await held(until)) !== 'ours') throw why(ran, before)
      }
      const now = before.state === 'ready' ? before : await read(run, at, until)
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
      // Something else on this port is not Nodia's to remove, and nothing at all is already done.
      if ((await held(until)) !== 'ours') return
      // Never `reset`: that would take away everything else served from this machine.
      const ran = await run([...flags, 'off'], left(until, serveMs))
      if ((await held(until)) === 'ours') throw why(ran)
    }
  }
}
