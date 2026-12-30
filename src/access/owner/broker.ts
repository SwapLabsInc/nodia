import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { text as readAll } from 'node:stream/consumers'
import { z } from 'zod'
import { Fault } from '../../errors'
import { serveHere, tailscaleHere } from '../address'
import { durable } from '../local/files'
import { dial, LocalPeer } from '../local/peer'
import { accept } from '../protocol/channel'
import { generateKeys, identity, routeId } from '../protocol/keys'
import { limits, retryDelay } from '../protocol/limits'
import {
  commitmentTo,
  mailboxForCode,
  mailboxForSecret,
  newNonce,
  verificationDigits
} from '../protocol/pairing'
import type { Pipe } from '../protocol/pipe'
import { connectRelay, type RelayLink } from '../protocol/relay-client'
import {
  AccessFault,
  invitation as invitationSchema,
  relayUrl,
  target,
  type Scope,
  type Snapshot
} from '../protocol/schema'
import { sign } from '../protocol/signed'
import { checkSealKey, forReader } from '../protocol/snapshot'
import { startRelay, type Relay } from '../relay/server'
import { accessResults, type AccessResult } from '../contract'
import { admit, answered, complete, Refused, takeBack } from './approval'
import { frontDoor } from './door'
import { discover } from './inventory'
import { conclude, inform, isTaken, publish, reconcile, replication, windowMs } from './publish'
import { alone, endPairing, within } from './reach'
import { scheduleSync } from './schedule'
import { change, newToken, ownerKeys, pairingGraceMs, read, root } from './state'

type Status = AccessResult<'access.pair.status'>
const parameters = z.strictObject({
  id: z.string().regex(/^iv-[a-f0-9]{32}$/),
  // A relay the person configured. It is remembered once a phone is paired.
  relay: relayUrl.optional(),
  // Where the phone and this computer meet: a relay, the address of a workspace whose runtime was
  // set up for it, or a server of this process's own behind an address on this computer.
  meet: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('relay'), url: relayUrl }),
    z.strictObject({
      kind: z.literal('workspace'),
      url: relayUrl,
      workspace: target.shape.workspace
    }),
    z.strictObject({ kind: z.literal('here'), app: relayUrl })
  ]),
  secret: invitationSchema.shape.secret,
  // Only with a relay. A short code has no room for the address of a workspace.
  code: accessResults['access.pair.start'].shape.code,
  expiresAt: z.number().int().positive(),
  include: z.enum(['all', 'selected']),
  selected: z.array(z.string())
})
export type BrokerInput = z.infer<typeof parameters>
const directory = join(root, 'invitations')
const socketOf = (id: string) => join(root, id.slice(0, 15) + '.sock')
const outcomeOf = (id: string) => join(directory, id + '.json')
// How long an approved phone may come back for a reply that got lost.
const graceMs = pairingGraceMs
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type Candidate = {
  key: string
  seal: string
  label: string
  platform: string
  digits: string
  approved: PromiseWithResolvers<Snapshot>
}

// Holds one invitation in memory while people walk between two screens. Nothing secret is on disk.
export async function runBroker() {
  const input = parameters.parse(JSON.parse(await readAll(process.stdin)))
  const ending = Promise.withResolvers<void>()
  const { owner } = await ownerKeys()
  let state: Status['state'] = 'waiting'
  let reason: string | undefined
  let attempts = 0
  let candidate: Candidate | undefined
  let winner: { key: string; seal: string; snapshot: Snapshot } | undefined
  // The phone being let in right now. It may come back before that has finished.
  let entering: { key: string; seal: string; done: Promise<Snapshot> } | undefined
  // While a phone is being let in, nothing else may decide how this invitation ends.
  let approving = false
  let deferred: (() => void) | undefined
  let closing = false
  let own: Relay | undefined
  let advice: string | undefined
  let door: Awaited<ReturnType<typeof frontDoor>> | undefined
  const links = new Set<RelayLink>()
  // Who Tailscale said was calling, for everything that came in through this computer's address,
  // and the account this computer is in. Shown beside the number, never in its place.
  const callers = new Set<string>()
  let account: string | undefined
  const sameAccount = () =>
    account && callers.size === 1 && callers.has(account) ? account : undefined

  const status = (): Status => ({
    invitation: input.id,
    state,
    expiresAt: input.expiresAt,
    candidate:
      state === 'verify' && candidate
        ? {
            label: candidate.label,
            platform: candidate.platform,
            verification: candidate.digits,
            account: sameAccount()
          }
        : undefined,
    device: winner?.key,
    reason
  })
  const ended = () => ['expired', 'cancelled', 'failed'].includes(state)
  function end(next: Status['state'], why?: string) {
    if (ended() || state === 'paired') return
    // The time running out, or a signal, waits for the approval and then counts only if it failed.
    if (approving) return void (deferred = () => end(next, why))
    state = next
    reason = why
    candidate?.approved.reject(new AccessFault('unavailable', 'Pairing was cancelled'))
    durable(outcomeOf(input.id), JSON.stringify(status()))
    // Let the last answers leave before the process does.
    setTimeout(ending.resolve, next === 'paired' ? graceMs : 500)
  }

  function serve(pipe: Pipe, withSecret: boolean) {
    let begun:
      | { commitment: string; nonce: string; seal: string; label: string; platform: string }
      | undefined
    let remote = ''
    void accept<'pairing'>(pipe, owner, (key, hello) => {
      if (hello.surface !== 'pairing') throw new AccessFault('invalid')
      remote = key
      return {
        welcome: { software: 'nodia' },
        callers: () => ['candidate'],
        handlers: {
          'pair.begin': async ({ commitment, seal, label, platform, secret }) => {
            const known = [winner, entering].some((w) => w?.key === remote && w.seal === seal)
            await checkSealKey(seal)
            if (!known && ended()) throw new AccessFault('unavailable', 'This invitation has ended')
            if (!known && state !== 'waiting' && candidate?.key !== remote)
              throw new AccessFault('conflict', 'This invitation is already being used')
            if (!known && ++attempts > limits.invitationAttempts) {
              end('failed', 'Too many attempts')
              throw new AccessFault('limit', 'Too many attempts')
            }
            if (withSecret) {
              const given = Buffer.from(secret ?? '')
              const expected = Buffer.from(input.secret)
              if (given.length !== expected.length || !timingSafeEqual(given, expected))
                throw new AccessFault('unauthorized', 'This invitation is not valid')
            }
            begun = { commitment, nonce: newNonce(), seal, label, platform }
            return { nonce: begun.nonce, network: read().network }
          },
          'pair.reveal': async ({ nonce }) => {
            if (!begun || (await commitmentTo(nonce)) !== begun.commitment)
              throw new AccessFault('unauthorized', 'Pairing was interrupted. Start again.')
            const { seal, label, platform } = begun
            // The reply to the approved phone got lost. The same keys may ask for it again.
            if (winner?.key === remote && winner.seal === seal)
              return { owner: owner.key, snapshot: winner.snapshot }
            if (entering?.key === remote && entering.seal === seal)
              return { owner: owner.key, snapshot: await entering.done }
            if ((state !== 'waiting' && candidate?.key !== remote) || winner || entering)
              throw new AccessFault('conflict', 'This invitation is already being used')
            const digits = await verificationDigits({
              owner: owner.key,
              device: remote,
              seal,
              deviceNonce: nonce,
              ownerNonce: begun.nonce
            })
            begun = undefined
            const approved = Promise.withResolvers<Snapshot>()
            approved.promise.catch(() => {})
            candidate?.approved.reject(
              new AccessFault('unavailable', 'Replaced by a newer attempt')
            )
            candidate = { key: remote, seal, label, platform, digits, approved }
            state = 'verify'
            return { owner: owner.key, snapshot: await approved.promise }
          }
        }
      }
    }).catch(() => {})
  }

  async function approve(verification: string, scopes: Scope[]) {
    const chosen = candidate
    if (state !== 'verify' || !chosen || approving) throw new Fault('invitation')
    if (verification !== chosen.digits) throw new Fault('verification')
    // From here on no other phone can take the place of the one whose number was confirmed, and
    // nothing ends the invitation under it.
    approving = true
    const device = chosen.key
    entering = { key: device, seal: chosen.seal, done: chosen.approved.promise }
    // The runtime that was set up for meeting alone hears of the phone in what follows. If the
    // phone is not let in after all, that runtime is of no further use.
    let joined = false
    try {
      const now = Date.now()
      // The phone and everything that letting it in changes are written at once, together with
      // what to change back. Whoever finds that without the approval complete takes it all back.
      // One phone is let in at a time, and this one waits for another that is coming in.
      const current = await afterOthers(() =>
        change((s) => {
          if (
            isTaken({ ...s, devices: s.devices.filter((d) => d.key !== device) }, device, owner.key)
          )
            throw new Fault('invitation')
          admit(s, {
            invitation: input.id,
            include: input.include,
            selected: input.selected,
            relay: input.relay,
            device: {
              key: device,
              seal: chosen.seal,
              label: chosen.label,
              platform: chosen.platform,
              scopes,
              pairedAt: now,
              until: now + windowMs,
              coldToken: newToken()
            }
          })
          joined = s.pairings?.find((p) => p.invitation === input.id)?.approving?.node !== undefined
          return structuredClone(s)
        })
      )
      // The phone should see what already exists right away. Setting it up follows in the background.
      const slow = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4000))
      const found =
        (await Promise.race([discover(current).catch(() => undefined), slow])) ??
        (await Promise.race([earlier, undefined]))
      // Nothing found in time is not the same as nothing there, and a look that was not taken
      // under the lock of a pass adds what it sees and takes nothing away.
      if (found) await change((s) => reconcile(s, found, false))
      const snapshot = await publish(true)
      if (!snapshot) throw new Fault('access')
      // The workspace the phone is at right now is the first one it will ask, and a runtime that
      // has not stored this directory turns the phone away. So that one hears it first, if it is
      // quick about it. Everybody else follows in the background.
      const { meet } = input
      if (meet.kind === 'workspace') await within(5000, inform(snapshot, meet.workspace, found))
      const answer = forReader(snapshot, device)
      // Complete. Until this is written, the phone is one that never came in. And it is written
      // only if the phone is still one that may: it was not revoked while this went on, and
      // nobody ended the invitation.
      await change((s) => complete(s, input.id))
      winner = { key: device, seal: chosen.seal, snapshot: answer }
    } catch (error) {
      // Half let in would be the worst outcome: a member that nobody believes exists. Everything
      // is changed back. Where that cannot be done here it stays on record with the invitation,
      // which ends, and whoever finds its process gone does it.
      entering = undefined
      const undone = await change((s) => takeBack(s, input.id)).then(
        () => true,
        () => false
      )
      approving = false
      // A phone that somebody took away while it came in is not asked to compare again.
      const refused = error instanceof Refused ? error.message : undefined
      if (!undone || joined || refused)
        end('failed', refused ?? 'Letting the phone in did not work. Start pairing again.')
      else deferred?.()
      throw error
    }
    approving = false
    chosen.approved.resolve(winner.snapshot)
    candidate = undefined
    end('paired')
    // Both sides have their answer. Until this is written, whoever finds this process gone
    // takes it that they do not, and says so.
    await change((s) => answered(s, input.id)).catch(() => {})
    scheduleSync()
    return { device, replication: replication(read()) }
  }
  // Its phone came in, and it only stays for a reply that may have got lost. Somebody else needs
  // the place it holds at the workspace, so it goes now.
  function release() {
    if ((state as Status['state']) === 'paired') ending.resolve()
    return status()
  }
  function cancel() {
    // The phone is in or it is not. A cancel that came in between could not say which.
    if (approving) throw new Fault('busy')
    end('cancelled')
    return status()
  }

  // One mailbox, held by a key and on a route that were made up for it. At a workspace or at this
  // process's own server the owner's pass for exactly that route, key and mailbox comes with it.
  async function lodge(url: string, mailbox: string, withSecret: boolean, passed: boolean) {
    const me = await identity((await generateKeys(false)).sign)
    // Not the network's own route, whose members could list this and open it without an invitation.
    const signer = await identity((await generateKeys(false)).sign)
    const issued = {
      route: await routeId(signer.key),
      peer: me.key,
      issuedAt: Date.now(),
      expiresAt: input.expiresAt + graceMs
    }
    const ticket = await sign('route-ticket', { ...issued, role: 'owner' }, signer)
    const pass = passed ? await sign('mailbox-pass', { ...issued, mailbox }, owner) : undefined
    const hold = async () => {
      const link = await connectRelay({
        url,
        identity: me,
        ticket,
        mailbox,
        pass,
        incoming: (pipe) => serve(pipe, withSecret)
      })
      links.add(link)
      link.onclose = async () => {
        links.delete(link)
        if (closing) return
        // A runtime starts again when its address changes, and takes the same mailbox back. A
        // relay that hung up has forgotten it.
        for (let attempt = 0; passed && attempt < 6 && !closing && !ended(); attempt++) {
          await wait(200 + retryDelay(attempt))
          if (
            await hold()
              .then(() => true)
              .catch(() => false)
          )
            return
        }
        end('failed', 'The connection to the meeting place ended')
      }
    }
    await hold()
  }
  // Where the phone is sent. Everything that is made for it is on record before it exists.
  async function meetingPlace(): Promise<string> {
    const { meet } = input
    const secret = await mailboxForSecret(input.secret)
    if (meet.kind === 'relay') {
      // Two mailboxes need two registrations. Neither uses the owner's own key at the relay.
      await lodge(meet.url, secret, true, false)
      if (input.code) await lodge(meet.url, await mailboxForCode(input.code), false, false)
      return meet.url
    }
    if (meet.kind === 'workspace') {
      await lodge(meet.url, secret, true, true)
      return meet.url
    }
    // A server that can hold this one mailbox and nothing else: it is on no route at all.
    own = await startRelay({
      host: '127.0.0.1',
      origins: [new URL(meet.app).origin],
      only: { host: owner.key, owner: owner.key, routes: () => [] }
    })
    const at = `127.0.0.1:${own.port}`
    door = await frontDoor(own.port, (login) => callers.add(login ?? ''))
    const { port } = door
    // Written down and made in the turn of this computer's Tailscale, like every other address:
    // a reset waits for whoever is in the middle of that, and finds what was written.
    const { url } = await alone('here', async () => {
      await change((s) => {
        const mine = s.pairings?.find((p) => p.invitation === input.id)
        if (!mine) throw new Fault('invitation')
        mine.here = port
      })
      return serveHere(port).ensure()
    }).catch((error) => {
      // What Tailscale wants done first is advice for the person. Nothing else that fails here is.
      if (error instanceof AccessFault) advice = error.message.slice(0, 200)
      throw error
    })
    const here = await tailscaleHere().catch(() => undefined)
    account = here?.state === 'ready' ? here.account : undefined
    own.core.names = [new URL(url).host, at]
    await lodge(`http://${at}/`, secret, true, true)
    return url
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(directory))
    if (Date.now() - statSync(join(directory, name)).mtimeMs > 24 * 60 * 60_000)
      rmSync(join(directory, name), { force: true })

  // From now on this process looks after the invitation, and whoever finds it gone cleans up.
  const known = await change((s) => {
    const mine = s.pairings?.find((p) => p.invitation === input.id)
    if (mine) mine.pid = process.pid
    return mine !== undefined
  })
  const say = (line: object) =>
    new Promise<void>((resolve) =>
      process.stdout.write(JSON.stringify(line) + '\n', () => resolve())
    )
  // Whoever started this may have gone meanwhile. Then nobody holds the link to this invitation.
  process.stdout.on('error', () => end('cancelled'))
  // For the moment a phone is let in: what there is, as far as it was known when this began.
  const earlier =
    input.meet.kind === 'workspace'
      ? discover(read()).catch(() => undefined)
      : Promise.resolve(undefined)
  let meet: string
  try {
    if (!known) throw new Fault('invitation')
    meet = await meetingPlace()
  } catch (error) {
    closing = true
    for (const link of links) link.close()
    await door?.close()
    await own?.close()
    // A workspace holds two invitations at a time, and says so in one word.
    const full = error instanceof AccessFault && /refused: limit$/.test(error.message)
    return say({ error: input.meet.kind, reason: advice, full: full || undefined })
  }

  const server = createServer((socket) => {
    const peer = new LocalPeer(socket)
    peer.onmessage = async (message) => {
      try {
        const result =
          message.do === 'approve'
            ? await approve(String(message.verification), message.scopes as Scope[])
            : message.do === 'cancel'
              ? cancel()
              : message.do === 'release'
                ? release()
                : status()
        peer.send({ result, re: message.id })
      } catch (error) {
        const fault = error instanceof Fault ? error.code : 'failed'
        // Only what was written for the person who asked goes back in words.
        const why = fault === 'access' ? (error as Fault).message.slice(0, 300) : undefined
        peer.send({ fault, why, re: message.id })
      }
    }
  })
  const path = socketOf(input.id)
  rmSync(path, { force: true })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  chmodSync(path, 0o600)
  setTimeout(() => end('expired'), Math.max(0, input.expiresAt - Date.now()))
  process.once('SIGTERM', () => end('cancelled'))
  process.once('SIGINT', () => end('cancelled'))
  await say({ ready: true, meet })
  await ending.promise
  closing = true
  for (const link of links) link.close()
  server.close()
  rmSync(path, { force: true })
  await door?.close()
  await own?.close()
  // With a phone paired, only a server that was this invitation's own is left to take away.
  if ((state as Status['state']) === 'paired')
    await change((s) => answered(s, input.id)).catch(() => {})
  if ((state as Status['state']) === 'paired' && !own) await change((s) => endPairing(s, input.id))
  else await conclude(input.id)
}

// Starts the process that holds one invitation, and returns the address the phone is sent to.
// `unreached` is what to say when the meeting place did not answer, where that is not a relay.
export async function startBroker(input: BrokerInput, unreached?: string): Promise<string> {
  if (process.platform === 'win32')
    throw new Fault('platform', 'Pair a phone from Linux, macOS or WSL.')
  const child = spawn(process.execPath, [process.argv[1], 'access', 'broker'], {
    cwd: homedir(),
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  child.stdin.end(JSON.stringify(parameters.parse(input)))
  const answer = await new Promise<string | undefined>((resolve) => {
    // An address on this computer may take most of a minute to appear.
    const timer = setTimeout(() => resolve(undefined), 75_000)
    createInterface({ input: child.stdout }).once(
      'line',
      (line) => (clearTimeout(timer), resolve(line))
    )
    child.once('exit', () => (clearTimeout(timer), resolve(undefined)))
  })
  child.stdout.destroy()
  child.unref()
  const reply = (answer ? JSON.parse(answer) : {}) as {
    ready?: true
    meet?: string
    reason?: string
    full?: true
  }
  if (reply.ready && reply.meet) return reply.meet
  child.kill('SIGTERM')
  if (reply.full)
    throw new Unmet(
      'full',
      'Two invitations are open at that workspace, and it holds no more at a time. Cancel one or wait for it to end, then try again.'
    )
  throw new Unmet(
    'unreached',
    reply.reason ??
      unreached ??
      (input.meet.kind === 'relay'
        ? 'Could not reach the relay. Check its address and try again.'
        : 'This computer could not give itself an address for your phone to meet it at. Run nodia access status, then try again.')
  )
}
// Why an invitation found no place to wait in: the place did not answer, or it was full.
export class Unmet extends Fault {
  constructor(
    readonly why: 'full' | 'unreached',
    message: string
  ) {
    super('access', message)
  }
}

// Another phone is being let in on this computer. That takes a few seconds, and then it is this
// one's turn.
async function afterOthers<T>(task: () => Promise<T>): Promise<T> {
  const until = Date.now() + 15_000
  for (;;) {
    try {
      return await task()
    } catch (error) {
      if (!(error instanceof Fault && error.code === 'busy')) throw error
      if (Date.now() > until)
        throw new Fault('access', 'Another phone is being let in right now. Try again in a moment.')
      await wait(250)
    }
  }
}
// The process of the invitation is not there, or went away before it answered.
export class Lost extends Fault {
  constructor() {
    super('invitation')
  }
}
const codes = ['invitation', 'verification', 'access', 'busy', 'vault'] as const
export async function askBroker<T>(id: string, message: Record<string, unknown>): Promise<T> {
  const peer = await dial(socketOf(id)).catch(() => undefined)
  if (!peer) {
    const saved = outcomeOf(id)
    if (message.do === 'status' && existsSync(saved))
      return JSON.parse(readFileSync(saved, 'utf8')) as T
    if (message.do === 'cancel') return undefined as T
    throw new Lost()
  }
  try {
    const reply = await peer
      .ask<{ result?: T; fault?: string; why?: unknown }>(message, 60_000)
      .catch(() => {
        throw new Lost()
      })
    if (reply.fault !== undefined) {
      const code = codes.find((c) => c === reply.fault) ?? 'failed'
      throw typeof reply.why === 'string' && code === 'access'
        ? new Fault(code, reply.why.slice(0, 300))
        : new Fault(code)
    }
    return reply.result as T
  } finally {
    peer.close()
  }
}
