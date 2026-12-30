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
import { durable } from '../local/files'
import { dial, LocalPeer } from '../local/peer'
import { accept } from '../protocol/channel'
import { generateKeys, identity, routeId } from '../protocol/keys'
import { limits } from '../protocol/limits'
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
  type Scope,
  type Snapshot
} from '../protocol/schema'
import { sign } from '../protocol/signed'
import { checkSealKey, forReader } from '../protocol/snapshot'
import { accessResults, type AccessResult } from '../contract'
import { discover } from './inventory'
import { isTaken, publish, reconcile, replication, windowMs } from './publish'
import { scheduleSync } from './schedule'
import { change, newToken, ownerKeys, read, root } from './state'

type Status = AccessResult<'access.pair.status'>
const parameters = z.strictObject({
  id: z.string().regex(/^iv-[a-f0-9]{32}$/),
  relay: relayUrl,
  secret: invitationSchema.shape.secret,
  code: accessResults['access.pair.start'].shape.code.unwrap(),
  expiresAt: z.number().int().positive(),
  include: z.enum(['all', 'selected']),
  selected: z.array(z.string())
})
export type BrokerInput = z.infer<typeof parameters>
const directory = join(root, 'invitations')
const socketOf = (id: string) => join(root, id.slice(0, 15) + '.sock')
const outcomeOf = (id: string) => join(directory, id + '.json')
// How long an approved phone may come back for a reply that got lost.
const graceMs = 2 * 60_000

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
  const links: RelayLink[] = []

  const status = (): Status => ({
    invitation: input.id,
    state,
    expiresAt: input.expiresAt,
    candidate:
      state === 'verify' && candidate
        ? { label: candidate.label, platform: candidate.platform, verification: candidate.digits }
        : undefined,
    device: winner?.key,
    reason
  })
  const ended = () => ['expired', 'cancelled', 'failed'].includes(state)
  function end(next: Status['state'], why?: string) {
    if (ended() || state === 'paired') return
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
    if (state !== 'verify' || !chosen) throw new Fault('invitation')
    if (verification !== chosen.digits) throw new Fault('verification')
    // From here on no other phone can take the place of the one whose number was confirmed.
    state = 'approving' as Status['state']
    const device = chosen.key
    entering = { key: device, seal: chosen.seal, done: chosen.approved.promise }
    try {
      const now = Date.now()
      const current = await change((s) => {
        if (
          isTaken({ ...s, devices: s.devices.filter((d) => d.key !== device) }, device, owner.key)
        )
          throw new Fault('invitation')
        s.enabled = true
        if (input.include === 'all') s.include = 'all'
        s.selected = [...new Set([...s.selected, ...input.selected])]
        s.relay = input.relay
        s.devices = [
          ...s.devices.filter((d) => d.key !== device),
          {
            key: device,
            seal: chosen.seal,
            label: chosen.label,
            platform: chosen.platform,
            scopes,
            pairedAt: now,
            until: now + windowMs,
            coldToken: newToken()
          }
        ]
        return structuredClone(s)
      })
      // The phone should see what already exists right away. Setting it up follows in the background.
      const slow = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4000))
      const found = await Promise.race([discover(current).catch(() => undefined), slow])
      // Nothing found in time is not the same as nothing there.
      if (found) await change((s) => reconcile(s, found))
      const snapshot = await publish(true)
      if (!snapshot) throw new Fault('access')
      winner = { key: device, seal: chosen.seal, snapshot: forReader(snapshot, device) }
    } catch (error) {
      // Half let in would be the worst outcome: a member that nobody believes exists.
      entering = undefined
      await change((s) => void (s.devices = s.devices.filter((d) => d.key !== device)))
      throw error
    }
    chosen.approved.resolve(winner.snapshot)
    candidate = undefined
    end('paired')
    scheduleSync()
    return { device, replication: replication(read()) }
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(directory))
    if (Date.now() - statSync(join(directory, name)).mtimeMs > 24 * 60 * 60_000)
      rmSync(join(directory, name), { force: true })

  try {
    for (const [mailbox, withSecret] of [
      [await mailboxForSecret(input.secret), true],
      [await mailboxForCode(input.code), false]
    ] as const) {
      // Two mailboxes need two registrations. Neither uses the owner's own key at the relay.
      const me = await identity((await generateKeys(false)).sign)
      // Nor the network's own route, whose members could list this and open it without an invitation.
      const signer = await identity((await generateKeys(false)).sign)
      const route = await routeId(signer.key)
      const ticket = await sign(
        'route-ticket',
        {
          route,
          peer: me.key,
          role: 'owner',
          issuedAt: Date.now(),
          expiresAt: input.expiresAt + graceMs
        },
        signer
      )
      const link = await connectRelay({
        url: input.relay,
        identity: me,
        ticket,
        mailbox,
        incoming: (pipe) => serve(pipe, withSecret)
      })
      link.onclose = () => end('failed', 'The connection to the relay ended')
      links.push(link)
    }
  } catch {
    process.stdout.write(JSON.stringify({ error: 'relay' }) + '\n')
    for (const link of links) link.close()
    return
  }

  const server = createServer((socket) => {
    const peer = new LocalPeer(socket)
    peer.onmessage = async (message) => {
      try {
        const result =
          message.do === 'approve'
            ? await approve(String(message.verification), message.scopes as Scope[])
            : message.do === 'cancel'
              ? (end('cancelled'), status())
              : status()
        peer.send({ result, re: message.id })
      } catch (error) {
        if ((state as string) === 'approving') state = candidate ? 'verify' : state
        peer.send({ fault: error instanceof Fault ? error.code : 'failed', re: message.id })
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
  process.stdout.write(JSON.stringify({ ready: true }) + '\n')
  await ending.promise
  for (const link of links) {
    link.onclose = undefined
    link.close()
  }
  server.close()
  rmSync(path, { force: true })
}

export async function startBroker(input: BrokerInput) {
  if (process.platform === 'win32')
    throw new Fault('platform', 'Pair a phone from Linux, macOS or WSL.')
  const child = spawn(process.execPath, [process.argv[1], 'access', 'broker'], {
    cwd: homedir(),
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  child.stdin.end(JSON.stringify(parameters.parse(input)))
  const answer = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 30_000)
    createInterface({ input: child.stdout }).once(
      'line',
      (line) => (clearTimeout(timer), resolve(line))
    )
    child.once('exit', () => (clearTimeout(timer), resolve(undefined)))
  })
  child.stdout.destroy()
  child.unref()
  if (!answer || !JSON.parse(answer).ready) {
    child.kill('SIGTERM')
    throw new Fault('access', 'Could not reach the relay. Check its address and try again.')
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
    throw new Fault('invitation')
  }
  try {
    const reply = await peer.ask<{ result?: T; fault?: string }>(message, 60_000)
    if (reply.fault !== undefined) throw new Fault(codes.find((c) => c === reply.fault) ?? 'failed')
    return reply.result as T
  } finally {
    peer.close()
  }
}
