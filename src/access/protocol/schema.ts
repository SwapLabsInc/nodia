import { z } from 'zod'
import { chatChanged, chatMethods } from './chat'
import { limits } from './limits'

export const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const networkId = z.string().regex(/^net-[a-f0-9]{32}$/)
export const routeId = z.string().regex(/^rt-[a-f0-9]{32}$/)
export const mailboxId = z.string().regex(/^mb-[A-Za-z0-9_-]{22,43}$/)
const workspace = z.string().regex(/^ws-[0-9a-f]{24}$/)
const incarnation = z.string().regex(/^inc-[a-f0-9]{24}$/)
export const operationId = z.string().regex(/^op-[a-f0-9]{32}$/)
const time = z.number().int().positive()
const count = z.number().int().nonnegative()
const blob = z.string().regex(/^[A-Za-z0-9_-]*$/)
// Display text comes from repositories and devices. Control and bidi characters never reach a UI.
export const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)

export const scope = z.enum(['inventory', 'attach', 'wake'])
export type Scope = z.infer<typeof scope>
const scopes = z
  .array(scope)
  .min(1)
  .max(3)
  .refine((s) => new Set(s).size === s.length && s.includes('inventory'))
export const target = z.strictObject({
  workspace,
  incarnation,
  generation: z.number().int().positive()
})
export type Target = z.infer<typeof target>
export const relayUrl = z
  .url({ protocol: /^https?$/ })
  .max(255)
  .refine((value) => {
    const url = new URL(value)
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/' &&
      (url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  }, 'Use an https:// origin. Plain http is only accepted on loopback.')

export const signed = z.strictObject({
  body: z.string().max(limits.messageBytes),
  key,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/)
})
export type Signed = z.infer<typeof signed>

const revision = { network: networkId, epoch: z.number().int().positive(), revision: count }
export const membership = z.strictObject({ key, scopes, until: time })
export type Member = z.infer<typeof membership>

// Every signed body. The name is part of the signed bytes, so one kind never stands in for another.
export const bodies = {
  manifest: z.strictObject({
    ...revision,
    issuedAt: time,
    expiresAt: time,
    devices: z.array(membership).max(limits.devices),
    nodes: z.array(key).max(limits.nodes),
    authority: key.optional(),
    revoked: z.array(key).max(limits.revoked),
    envelopes: z
      .array(
        z.strictObject({
          to: key,
          digest: z.string().regex(/^[a-f0-9]{64}$/),
          bytes: z.number().int().positive().max(limits.envelopeBytes)
        })
      )
      .max(limits.devices + limits.nodes + 1)
  }),
  'route-ticket': z.strictObject({
    route: routeId,
    peer: key,
    role: z.enum(['device', 'node', 'authority', 'owner']),
    issuedAt: time,
    expiresAt: time
  }),
  // Presented by hosts, so that a relay with no storage refuses a revoked peer after a restart.
  'route-denials': z.strictObject({
    route: routeId,
    revision: count,
    peers: z.array(key).max(limits.revoked)
  }),
  // Signed by the owner key. It lets a workspace's own server hold one pairing mailbox, on a route that
  // no member of the network can list.
  'mailbox-pass': z.strictObject({
    route: routeId,
    peer: key,
    mailbox: mailboxId,
    issuedAt: time,
    expiresAt: time
  }),
  'relay-proof': z.strictObject({
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    relay: z.string().min(1).max(255),
    binding: z.union([routeId, mailboxId])
  })
} as const
export type Bodies = { [K in keyof typeof bodies]: z.infer<(typeof bodies)[K]> }

export const snapshot = z.strictObject({ manifest: signed, envelopes: z.record(key, blob) })
export type Snapshot = z.infer<typeof snapshot>

// A ticket works at any server of its route. Without `relay` it is only for direct addresses.
export const route = z.strictObject({
  relay: relayUrl.optional(),
  ticket: signed,
  denials: signed.optional()
})
export type Route = z.infer<typeof route>
export type Endpoint = Route & { relay: string }
export const relayed = (routes: Route[]) =>
  routes.filter((r): r is Endpoint => r.relay !== undefined)
// The same route at an address of its own.
export const directly = (routes: Route[], url: string): Endpoint[] =>
  routes.slice(0, 1).map((r) => ({ ...r, relay: url }))

export const observation = z.strictObject({
  value: z.enum(['running', 'paused', 'terminated', 'transition', 'unknown']),
  // `provider` is a control-plane reading. `registry` is only the last state Nodia recorded.
  source: z.enum(['provider', 'registry']),
  at: time
})
export const row = z.strictObject({
  ...target.shape,
  label,
  provider: z.enum(['docker', 'ssh', 'luxor']),
  origin: z.enum(['cli', 'orca']),
  node: key.optional(),
  direct: z.array(relayUrl).max(4).optional(),
  observed: observation,
  capabilities: z.strictObject({
    attach: z.boolean(),
    wake: z.boolean(),
    idle: z.enum(['independent', 'provider-deadline', 'none'])
  }),
  // Why something is unavailable, in words the phone shows as they are.
  note: label.max(200).optional(),
  hourlyUsd: z.number().nonnegative().max(1000).optional()
})
export type Row = z.infer<typeof row>
export const tombstone = z.strictObject({
  ...target.shape,
  at: time,
  reason: z.enum(['deleted', 'replaced', 'excluded'])
})
export type Tombstone = z.infer<typeof tombstone>

export const coldAccess = z.strictObject({
  url: relayUrl,
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
})
export type ColdAccess = z.infer<typeof coldAccess>

// What each envelope holds once opened. `kind` keeps one audience's payload from passing as another's.
export const payloads = {
  device: z.strictObject({
    kind: z.literal('device'),
    ...revision,
    issuedAt: time,
    complete: z.literal(true),
    scopes,
    until: time,
    rows: z.array(row).max(limits.rows),
    tombstones: z.array(tombstone).max(limits.tombstones),
    routes: z.array(route).max(4),
    // One address the owner points at its newest workspace. A phone that knows no other asks there.
    home: relayUrl.optional(),
    authority: z.strictObject({ key }).optional(),
    // Optional, off by default: where this reader's sealed copy waits while nothing is running.
    cold: coldAccess.optional()
  }),
  node: z.strictObject({
    kind: z.literal('node'),
    ...revision,
    issuedAt: time,
    target,
    routes: z.array(route).max(4),
    // Where to compare directories when there is no relay. Addresses only, never names or labels.
    siblings: z
      .array(z.strictObject({ key, direct: z.array(relayUrl).min(1).max(4) }))
      .max(limits.nodes),
    authority: key.optional()
  }),
  authority: z.strictObject({
    kind: z.literal('authority'),
    ...revision,
    issuedAt: time,
    routes: z.array(route).max(4),
    bindings: z
      .array(
        z.strictObject({
          ...target.shape,
          node: key,
          provider: z.enum(['luxor', 'fake']),
          // Provider identifiers stay inside this envelope. Phones only ever see the target above.
          instance: z.string().regex(/^[\w-]{1,128}\.[\w-]{1,128}$/),
          // Hash of the provider account that owned the instance when it was bound. Without it the
          // authority cannot tell a moved instance from the approved one, and refuses to start it.
          account: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          wake: z.boolean(),
          maxLeaseMs: z.number().int().positive(),
          budgetMs: z.number().int().positive(),
          until: time
        })
      )
      .max(limits.rows)
  })
} as const
export type Payloads = { [K in keyof typeof payloads]: z.infer<(typeof payloads)[K]> }
export type DirectoryView = Payloads['device']
export type Binding = Payloads['authority']['bindings'][number]

const version = z.strictObject({ epoch: z.number().int().positive(), revision: count })
export type Version = z.infer<typeof version>
const terminalId = z.string().regex(/^tm-[a-f0-9]{16}$/)
const lifeId = z.string().regex(/^lf-[a-f0-9]{16}$/)
const size = {
  cols: z.number().int().min(20).max(500),
  rows: z.number().int().min(5).max(300)
}
const terminal = { terminal: terminalId, life: lifeId }
export const activity = z.enum(['active', 'idle', 'unknown'])
export const terminalInfo = z.strictObject({
  ...terminal,
  title: label,
  kind: z.enum(['shell', 'claude', 'codex', 'task']),
  state: z.enum(['running', 'exited', 'lost']),
  exitCode: z.number().int().optional(),
  createdAt: time,
  ...size,
  writer: z.enum(['you', 'other', 'none']),
  // Whether the program reports its own work. `unknown` never protects a workspace from pausing.
  activity
})
export type TerminalInfo = z.infer<typeof terminalInfo>

export const leaseView = z.strictObject({
  epoch: count,
  idleAt: time.optional(),
  limitAt: time.optional(),
  protected: z.enum(['active', 'none', 'lost']),
  // Why it was last paused: nothing left to do, or the approved budget ran out.
  ended: z.enum(['idle', 'budget']).optional()
})
export const operationState = z.enum([
  'pending',
  'running_unverified',
  'attach_ready',
  'blocked',
  'failed',
  'unknown'
])
export const operationView = z.strictObject({
  operation: operationId,
  ...target.shape,
  state: operationState,
  reason: z.string().max(200).optional(),
  // True until a provider reading proves that nothing was started or that it has stopped.
  mayBeBilling: z.boolean(),
  deadline: time.optional(),
  updatedAt: time
})
export type OperationView = z.infer<typeof operationView>

const method = <P extends z.ZodType, R extends z.ZodType>(
  caller: readonly Caller[],
  params: P,
  result: R
) => ({ caller, params, result })
export type Caller = Scope | 'owner' | 'node' | 'candidate'
const none = z.strictObject({})
const done = z.strictObject({})

// The whole remote surface. A responder answers these methods and nothing else.
export const methods = {
  runtime: {
    'directory.version': method(['inventory', 'node', 'owner'], none, version),
    // A device gets the manifest and its own envelope. A node or the owner gets every envelope.
    'directory.fetch': method(
      ['inventory', 'node', 'owner'],
      z.strictObject({ have: version.optional() }),
      z.strictObject({ snapshot: snapshot.optional() })
    ),
    // Answered only after the revision is on disk.
    'directory.publish': method(['owner', 'node'], z.strictObject({ snapshot }), version),
    'terminal.list': method(['attach', 'owner'], none, z.array(terminalInfo).max(32)),
    'terminal.create': method(
      ['attach', 'owner'],
      z.strictObject({
        kind: z.enum(['shell', 'claude', 'codex']),
        title: label.optional(),
        ...size
      }),
      terminalInfo
    ),
    'terminal.attach': method(
      ['attach', 'owner'],
      z.strictObject({
        ...terminal,
        stream: z.number().int().positive().max(0xffffffff),
        cursor: count.optional()
      }),
      // `gap` is true when output before `cursor` was dropped from the bounded scrollback. Up to `shown`
      // somebody's terminal has drawn it before, and has answered what programs asked it there.
      z.strictObject({
        cursor: count,
        gap: z.boolean(),
        shown: count,
        info: terminalInfo,
        leaseUntil: time
      })
    ),
    'terminal.ack': method(
      ['attach', 'owner'],
      z.strictObject({ ...terminal, cursor: count }),
      done
    ),
    'terminal.claim': method(['attach', 'owner'], z.strictObject(terminal), terminalInfo),
    'terminal.write': method(
      ['attach', 'owner'],
      z.strictObject({
        ...terminal,
        write: z.string().regex(/^[a-f0-9]{16}$/),
        data: blob.max(88_000)
      }),
      z.strictObject({ duplicate: z.boolean() })
    ),
    'terminal.resize': method(['attach', 'owner'], z.strictObject({ ...terminal, ...size }), done),
    'terminal.detach': method(['attach', 'owner'], z.strictObject(terminal), done),
    // An older workspace answers these with "Unsupported method", and its terminals are all there is.
    // Nothing about chats is ever added to `terminalInfo`, `welcome` or `hello`: they are strict, and an
    // older app or workspace would refuse everything that carries one more field.
    ...chatMethods
  },
  authority: {
    status: method(
      ['inventory', 'owner'],
      target,
      z.strictObject({
        ...target.shape,
        observed: observation,
        canWake: z.boolean(),
        reason: z.string().max(200).optional(),
        hourlyUsd: z.number().nonnegative().optional(),
        maxLeaseMs: z.number().int().positive().optional(),
        lease: leaseView.optional(),
        outstanding: operationView.optional()
      })
    ),
    wake: method(
      ['wake'],
      z.strictObject({
        operation: operationId,
        ...target.shape,
        // What the person saw when they confirmed. A changed price or limit needs a new tap.
        consent: z.strictObject({
          maxLeaseMs: z.number().int().positive(),
          hourlyUsd: z.number().nonnegative(),
          at: time
        })
      }),
      operationView
    ),
    operation: method(['wake', 'owner'], z.strictObject({ operation: operationId }), operationView),
    // From the runtime of that exact target, or from the owner's computer for work it can see itself.
    activity: method(
      ['node', 'owner'],
      z.strictObject({
        ...target.shape,
        sequence: z.number().int().positive(),
        // `input` is a person typing. `working` is a supervised agent or task that has not finished.
        // `unknown` only shows that the runtime is there. It never extends anything.
        kind: z.enum(['input', 'working', 'finished', 'unknown']),
        terminal: terminalId.optional(),
        at: time
      }),
      leaseView
    ),
    publish: method(['owner', 'node'], z.strictObject({ snapshot }), version),
    // The owner takes the lease back before its own fleet polling may change the instance.
    reclaim: method(
      ['owner'],
      // `fresh` is a person starting or extending it by hand. Nothing else begins a new budget.
      z.strictObject({ ...target.shape, epoch: count, fresh: z.boolean().optional() }),
      z.strictObject({ lease: leaseView, outstanding: operationView.optional() })
    )
  },
  pairing: {
    // The candidate commits to a nonce first, so neither side can search for a matching code.
    'pair.begin': method(
      ['candidate'],
      z.strictObject({
        commitment: z.string().regex(/^[a-f0-9]{64}$/),
        seal: key,
        label,
        platform: label,
        secret: z
          .string()
          .regex(/^[A-Za-z0-9_-]{43}$/)
          .optional()
      }),
      z.strictObject({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), network: networkId })
    ),
    // Resolves when the owner approves. Repeating it with the same key after a lost reply is safe.
    'pair.reveal': method(
      ['candidate'],
      z.strictObject({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
      z.strictObject({ owner: key, snapshot })
    )
  }
} as const

export type Surface = keyof typeof methods
export type Method<S extends Surface> = keyof (typeof methods)[S] & string
type Spec<S extends Surface, M extends Method<S>> = (typeof methods)[S][M] extends {
  params: infer P extends z.ZodType
  result: infer R extends z.ZodType
}
  ? { params: P; result: R }
  : never
export type Params<S extends Surface, M extends Method<S>> = z.infer<Spec<S, M>['params']>
export type Reply<S extends Surface, M extends Method<S>> = z.infer<Spec<S, M>['result']>

export const events = z.discriminatedUnion('event', [
  z.strictObject({ event: z.literal('terminal.info'), info: terminalInfo }),
  z.strictObject({
    event: z.literal('terminal.detached'),
    ...terminal,
    reason: z.string().max(80)
  }),
  z.strictObject({ event: z.literal('directory.version'), version }),
  chatChanged
])
export type Event = z.infer<typeof events>

// The first message on every channel. Both sides check it before anything else is answered.
export const hello = z.strictObject({
  protocol: z.literal(1),
  network: networkId.optional(),
  surface: z.enum(['runtime', 'authority', 'pairing']),
  audience: key,
  target: target.optional()
})
export type Hello = z.infer<typeof hello>
export const welcome = z.strictObject({
  protocol: z.literal(1),
  target: target.optional(),
  version: version.optional(),
  software: z.string().max(40)
})
export type Welcome = z.infer<typeof welcome>

export const faults = z.enum([
  'unauthorized',
  'revoked',
  'expired',
  'stale_target',
  'conflict',
  'rollback',
  'not_writer',
  'not_found',
  'limit',
  'invalid',
  'unavailable'
])
export type FaultCode = z.infer<typeof faults>
export class AccessFault extends Error {
  constructor(
    readonly code: FaultCode,
    message: string = code
  ) {
    super(message)
  }
}

export const invitation = z.strictObject({
  v: z.literal(1),
  // Where to meet: the owner's computer, one of its workspaces, or a relay. All speak one protocol.
  meet: relayUrl,
  mailbox: mailboxId,
  owner: key,
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: time
})
export type Invitation = z.infer<typeof invitation>
