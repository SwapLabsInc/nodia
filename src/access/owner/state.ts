import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { Fault } from '../../errors'
import { exclusive } from '../../policy'
import { random, toBase64 } from '../protocol/bytes'
import {
  exportKeys,
  generateKeys,
  identity,
  importKeys,
  networkId,
  routeId,
  type Identity
} from '../protocol/keys'
import { limits } from '../protocol/limits'
import { key, label, membership, relayUrl, row, target, tombstone } from '../protocol/schema'
import { host } from '../../workspaces/schema'
import { durable } from '../local/files'

export const root = join(homedir(), '.nodia', 'access')
const statePath = join(root, 'state.json')
const secretPath = join(root, 'secrets.json')
const workspace = target.shape.workspace
const time = z.number().int().positive()
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const port = z.number().int().min(1).max(65535)
const listen = z.strictObject({ host: z.string().min(1).max(255), port })
// Part of a host name that nobody can guess, so only who was told the address can find it.
const slug = z.string().regex(/^[a-z0-9]{20,40}$/)

const instance = z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/)

// What made an address. This much is enough to take it away again, with or without its workspace.
const exposure = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('luxor'), instance, slug, port }),
  // Served by Tailscale on the SSH machine that holds the workspace.
  z.strictObject({ kind: z.literal('machine'), host, port }),
  // Served by Tailscale on this computer.
  z.strictObject({ kind: z.literal('here'), port })
])
export type Exposure = z.infer<typeof exposure>
// What a runtime was last told to serve. A change in any of it means installing it again.
const served = z.strictObject({
  listen,
  url: relayUrl,
  also: z.array(relayUrl).max(4).optional(),
  origins: z.array(relayUrl).max(8)
})
export type Served = z.infer<typeof served>

const device = z.strictObject({
  key,
  seal: key,
  label,
  platform: label,
  scopes: membership.shape.scopes,
  pairedAt: time,
  until: time,
  coldToken: token
})
export type Device = z.infer<typeof device>
const node = z.strictObject({
  ...target.shape,
  key,
  seal: key,
  software: z.string().max(40),
  // The newest revision this runtime has said is on its disk.
  acknowledged: z.number().int().nonnegative(),
  // Left out of the directory since then, and still to be told.
  droppedAt: time.optional(),
  direct: served.optional()
})
export type Node = z.infer<typeof node>
const wakePolicy = z.strictObject({
  workspace,
  wake: z.boolean(),
  maxLeaseMs: z.number().int().positive(),
  budgetMs: z.number().int().positive()
})
const state = z.strictObject({
  version: z.literal(1),
  network: z.string(),
  epoch: z.number().int().positive(),
  // Reserved on disk before anything is signed with it. A crash can skip a number, never reuse one.
  revision: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
  publishedAt: z.number().int().nonnegative(),
  // What the published revision said, to avoid publishing the same thing again.
  digest: z.string(),
  enabled: z.boolean(),
  relay: relayUrl.optional(),
  app: relayUrl.optional(),
  include: z.enum(['all', 'selected']),
  selected: z.array(workspace),
  excluded: z.array(workspace),
  labels: z.record(workspace, label),
  devices: z.array(device).max(limits.devices),
  revoked: z
    .array(z.strictObject({ key, label, platform: label, at: time, revision: z.number().int() }))
    .max(limits.revoked),
  denials: z.number().int().nonnegative(),
  nodes: z.array(node).max(limits.nodes),
  // Which provider instance each target stands for. Never leaves this computer.
  bindings: z.array(z.strictObject({ ...target.shape, instance: z.string().max(1024) })),
  rows: z.array(row).max(limits.rows),
  tombstones: z.array(tombstone),
  failures: z.record(workspace, z.string().max(200)),
  direct: z.record(
    workspace,
    z.strictObject({
      listen: z.strictObject({ host: z.string(), port: z.number().int() }),
      url: relayUrl
    })
  ),
  authority: z
    .strictObject({
      key,
      seal: key,
      policies: z.array(wakePolicy),
      acknowledged: z.number().int().nonnegative()
    })
    .optional(),
  // Authorities that were removed or replaced and have not yet confirmed that they know it. Until then
  // they may still act, so nobody else gets their leases.
  retiring: z.array(key).max(8),
  cold: relayUrl.optional(),
  // Everything below came with addresses that Nodia makes itself. All of it is optional, so that a
  // file from before is read as it is, and one that uses none of it still suits the older program.
  //
  // One address per workspace, written before it is made: a crash can leave a record of an address
  // that does not exist, never an address without a record.
  addresses: z
    .record(
      workspace,
      z.strictObject({
        made: exposure,
        incarnation: target.shape.incarnation,
        listen,
        // Known once it has been made. `since` orders workspaces by when they first had one.
        url: relayUrl.optional(),
        since: time
      })
    )
    .optional(),
  // No longer wanted, and not taken away yet: its machine was paused or did not answer.
  leaving: z.array(exposure).max(limits.rows).optional(),
  // One more Luxor address that follows the newest running workspace. `url` is what phones were told,
  // and is left out whenever it would have to be made anew.
  home: z
    .strictObject({
      slug,
      instance: instance.optional(),
      port: port.optional(),
      url: relayUrl.optional(),
      // The machine a move to was begun for. Until it has ended well nobody is told this address,
      // and that machine is not tried a second time.
      tried: instance.optional()
    })
    .optional(),
  // Invitations that are out. Whoever finds the process of one gone undoes what was set up for it.
  pairings: z
    .array(
      z.strictObject({
        invitation: z.string().regex(/^iv-[a-f0-9]{32}$/),
        expiresAt: time,
        pid: z.number().int().positive(),
        // The workspace the phone meets this computer in, set up before any phone is paired.
        workspace: workspace.optional(),
        // The runtime that was set up there for this invitation, where the workspace is not one
        // that paired phones see. It has no directory, so it lets in nobody but whoever holds the
        // invitation, and it is no reader of the directory until a phone has come in through it.
        meeting: z
          .strictObject({
            incarnation: target.shape.incarnation,
            generation: target.shape.generation,
            key,
            seal: key,
            software: z.string().max(40),
            direct: served.optional()
          })
          .optional(),
        // Or the port of a server on this computer that exists for this invitation alone.
        here: port.optional(),
        // A phone is being let in, and this is everything that letting it in changed. It is
        // written with the change and taken away when the approval is complete. Whoever finds it
        // without that, with the process gone, changes all of it back: the phone never came in.
        approving: z
          .strictObject({
            device: key,
            // The record this phone had before, if it was paired already.
            replaced: device.optional(),
            // Phone access was off before.
            enabled: z.literal(true).optional(),
            // Not every workspace was included before.
            include: z.literal(true).optional(),
            // The workspaces that were not selected before.
            selected: z.array(workspace).max(256),
            // Another relay was on record before, or none.
            relay: z.strictObject({ was: relayUrl.optional() }).optional(),
            // The runtime of the meeting place became a reader of the directory.
            node: key.optional()
          })
          .optional(),
        // A phone came in through it. Its process stays a while for a reply that got lost, and
        // that is no reason any more to keep anything else.
        paired: z.literal(true).optional(),
        // That phone, from the moment it is a member until it and the person were told so.
        phone: key.optional()
      })
    )
    .max(4)
    .optional(),
  // Workspaces in which a runtime may be left that no record of a reader names: an invitation was
  // setting it up when it ended. It is taken away as soon as the workspace can be asked to.
  strays: z.array(workspace).max(limits.rows).optional(),
  // Phones that were let in while the process that did it ended before anybody was told. They are
  // members, and a person hears of them until each is paired again or revoked.
  unanswered: z.array(key).max(16).optional()
})
export type State = z.infer<typeof state>
export type Address = NonNullable<State['addresses']>[string]

const pair = z.strictObject({ sign: z.string(), seal: z.string() })
const secrets = z.strictObject({
  version: z.literal(1),
  owner: pair,
  // The newest route comes first. Older ones stay until everybody has learned the new one.
  routing: z
    .array(z.strictObject({ keys: pair, until: time.optional() }))
    .min(1)
    .max(4),
  coldWriteToken: z.string().max(512).optional()
})
export type Secrets = z.infer<typeof secrets>

// The system credential store when it works, else an owner-only file. Never argv, never a log.
const apple = process.platform === 'darwin'
const fields = ['com.swaplabs.nodia', 'access']
function vault(action: 'read' | 'write' | 'clear', value?: string) {
  if (process.env.NODIA_ACCESS_KEYS === 'file') return
  const [service, account] = fields
  const args = apple
    ? action === 'write'
      ? ['-i']
      : [
          action === 'read' ? 'find-generic-password' : 'delete-generic-password',
          '-s',
          service,
          '-a',
          account,
          ...(action === 'read' ? ['-w'] : [])
        ]
    : action === 'write'
      ? ['store', '--label=Nodia phone access', 'service', service, 'account', account]
      : [action === 'read' ? 'lookup' : 'clear', 'service', service, 'account', account]
  const input =
    apple && value
      ? `add-generic-password -U -s ${service} -a ${account} -X ${Buffer.from(value).toString('hex')}\n`
      : value
  const result = spawnSync(apple ? '/usr/bin/security' : '/usr/bin/secret-tool', args, {
    input,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  return result.status === 0 ? (result.stdout ?? '').trim() : undefined
}
export function keyStorage(): 'system' | 'file' | 'none' {
  return existsSync(secretPath) ? 'file' : existsSync(statePath) ? 'system' : 'none'
}
export function saveSecrets(value: Secrets) {
  const json = JSON.stringify(secrets.parse(value))
  if (!existsSync(secretPath) && vault('write', json) !== undefined && vault('read') === json)
    return
  durable(secretPath, json)
}
export function readSecrets(): Secrets {
  const json = existsSync(secretPath) ? readFileSync(secretPath, 'utf8') : vault('read')
  if (!json) throw new Fault('access', 'Unlock the system credential store, then try again.')
  return secrets.parse(JSON.parse(json))
}

export const configured = () => existsSync(statePath)
export function read(): State {
  if (!configured()) throw new Fault('access', 'Phone access is not set up. Run nodia pair.')
  const value = state.safeParse(JSON.parse(readFileSync(statePath, 'utf8')))
  // Starting over from an unreadable file would sign old revisions again under the same key.
  if (!value.success)
    throw new Fault('access', 'The phone access records are damaged or from a newer Nodia.')
  return value.data
}
export const enabled = () => configured() && read().enabled

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}
// How long the process of an invitation may outlive it, to answer a phone whose reply got lost.
export const pairingGraceMs = 2 * 60_000
type Pairing = NonNullable<State['pairings']>[number]
// Whether the process of an invitation is there to look after it. The time limit is for a process
// number that was given to something else since.
const tended = (p: Pairing, now: number) =>
  now < p.expiresAt + pairingGraceMs + 60_000 && alive(p.pid)
// The invitations that still wait for a phone.
export const pairingsOf = (state: State, now = Date.now()) =>
  (state.pairings ?? []).filter((p) => !p.paired && tended(p, now))
// And those whose process is gone, so that whoever notices undoes what was set up for them.
export const abandoned = (state: Pick<State, 'pairings'>, now = Date.now()) =>
  (state.pairings ?? []).filter((p) => !tended(p, now))
// What paired phones see and may open. An invitation changes none of it until its phone is let in.
export const included = (state: State, workspace: string) =>
  !state.excluded.includes(workspace) &&
  (state.include === 'all' || state.selected.includes(workspace))
// Addresses exist for phones: for one that is paired, or for one that is being paired.
export const phoneAccess = (state: State): 'on' | 'pairing' | 'off' =>
  state.devices.length ? 'on' : pairingsOf(state).length ? 'pairing' : 'off'
// Whether anything is left for a pass in the background to do.
export const unsettled = (state: State) =>
  state.enabled ||
  state.nodes.length > 0 ||
  (state.pairings?.length ?? 0) > 0 ||
  (state.strays?.length ?? 0) > 0 ||
  (state.leaving?.length ?? 0) > 0 ||
  Object.keys(state.addresses ?? {}).length > 0

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export async function locked<T>(name: string, task: () => Promise<T>, waitMs = 10_000): Promise<T> {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const until = Date.now() + waitMs
  for (;;) {
    try {
      return await exclusive(join(root, name), task)
    } catch (error) {
      if (!(error instanceof Fault && error.code === 'busy') || Date.now() > until) throw error
      await wait(50 + Math.random() * 100)
    }
  }
}
// Every change reads the newest state under the lock, so two processes cannot lose an update.
export function change<T>(edit: (current: State) => T | Promise<T>): Promise<T> {
  return locked('state', async () => {
    const current = read()
    const result = await edit(current)
    // What came with addresses is written only while it holds something. Once the last one is
    // gone the file is again one that the program from before them reads.
    if (!Object.keys(current.addresses ?? {}).length) delete current.addresses
    if (!current.leaving?.length) delete current.leaving
    if (!current.pairings?.length) delete current.pairings
    if (!current.strays?.length) delete current.strays
    if (!current.unanswered?.length) delete current.unanswered
    durable(statePath, JSON.stringify(state.parse(current)))
    return result
  })
}

export async function initialise(origins: { relay?: string; app?: string }) {
  await locked('state', async () => {
    if (configured()) return
    const [owner, routing] = await Promise.all([generateKeys(true), generateKeys(true)])
    saveSecrets({
      version: 1,
      owner: await exportKeys(owner),
      routing: [{ keys: await exportKeys(routing) }]
    })
    const fresh: State = {
      version: 1,
      network: await networkId((await identity(owner.sign)).key),
      epoch: 1,
      revision: 0,
      published: 0,
      publishedAt: 0,
      digest: '',
      enabled: false,
      ...origins,
      include: 'selected',
      selected: [],
      excluded: [],
      labels: {},
      devices: [],
      revoked: [],
      denials: 0,
      nodes: [],
      bindings: [],
      rows: [],
      tombstones: [],
      failures: {},
      direct: {},
      retiring: []
    }
    durable(statePath, JSON.stringify(state.parse(fresh)))
  })
}
// Removes every record. With `unless`, not while the records hold what it names: then nothing is
// removed, and false says so. Records that cannot be read hold nothing anybody could act on.
export async function erase(unless?: (state: State) => boolean) {
  return locked('state', async () => {
    try {
      if (unless?.(read())) return false
    } catch {
      /* Unreadable, which is what removing them is for. */
    }
    vault('clear')
    for (const path of [statePath, secretPath, join(root, 'directory.json')])
      rmSync(path, { force: true })
    return true
  })
}

export type Routing = { me: Identity; route: string }
export async function ownerKeys(): Promise<{
  owner: Identity
  routing: Routing[]
  secrets: Secrets
}> {
  const value = readSecrets()
  const now = Date.now()
  const routing = await Promise.all(
    value.routing
      .filter((r) => r.until === undefined || r.until > now)
      .map(async (r) => {
        const me = await identity((await importKeys(r.keys)).sign)
        return { me, route: await routeId(me.key) }
      })
  )
  return { owner: await identity((await importKeys(value.owner)).sign), routing, secrets: value }
}
// A revoked phone knows the old route. The new one is learned from the directory it can no longer read.
export async function rotateRoute(overlapMs: number) {
  const value = readSecrets()
  const now = Date.now()
  const kept = value.routing.filter((r) => r.until === undefined || r.until > now)
  if (kept.length >= 4) return
  saveSecrets({
    ...value,
    routing: [
      { keys: await exportKeys(await generateKeys(true)) },
      ...kept.map((r) => ({ ...r, until: r.until ?? now + overlapMs }))
    ]
  })
}
export const newToken = () => toBase64(random(32))
