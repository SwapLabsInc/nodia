import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { scheduleSync } from './access/owner/schedule'
import { catalogs, readCatalog, restoreName } from './checkpoints'
import { refSchema } from './contract'
import { Fault } from './errors'
import { localHub } from './hub'
import { machineFor, workspaceId } from './identity'
import { resources } from './policy'
import { localRecords } from './recovery'
import type { WorkspaceCommand } from './rpc'
import { inventory, locked, lookup, save } from './workspaces/registry'
import { defaultName, projectRoot } from './workspaces/service'

export const checkpointUsage = `nodia checkpoint list [--all] | create | restore REF | delete REF
         [--name NAME | --workspace ID] [--json]
         Create with --accept-snapshot. Delete with --confirm.
         Restore with --accept-charges [--size small|medium|large] [--again].`

type Workspace = (input: WorkspaceCommand) => Promise<unknown>
const saved = z.object({
  ref: refSchema,
  createdAt: z.number(),
  instance: z.string(),
  available: z.boolean()
})
const listed = z.object({ checkpoints: z.array(saved) })
const created = z.object({ ref: refSchema, createdAt: z.number() })
const restored = z.looseObject({ instanceId: z.string() })
// What each command may be given, and the consent it needs before anything is read or contacted.
const commands: Record<string, { flags: string[]; consent?: string; explain?: string[] }> = {
  list: { flags: ['all'] },
  create: {
    flags: [],
    consent: 'accept-snapshot',
    explain: [
      'A checkpoint is a copy of the whole VM disk. It includes files that Git ignores and the',
      'accounts that are signed in inside the VM. Storing it can cost money until you delete it.',
      'Pass --accept-snapshot to create one.'
    ]
  },
  restore: {
    flags: ['size', 'again'],
    consent: 'accept-charges',
    explain: [
      'Restoring starts a new VM from the checkpoint, and a running VM costs money. The current VM',
      'has to be paused first. It stays paused and is not deleted.',
      'Pass --accept-charges to restore.'
    ]
  },
  delete: {
    flags: [],
    consent: 'confirm',
    explain: ['A deleted checkpoint cannot be brought back.', 'Pass --confirm to delete it.']
  }
}

function age(createdAt: number) {
  const minutes = Math.floor((Date.now() - createdAt) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + ' min'
  return minutes < 48 * 60 ? Math.floor(minutes / 60) + ' h' : Math.floor(minutes / 1440) + ' days'
}
const newest = <T extends { createdAt: number }>(points: T[]) =>
  [...points].sort((a, b) => b.createdAt - a.createdAt)
const table = (points: { ref: string; createdAt: number; available: boolean | null }[]) =>
  points.map((p) =>
    [p.ref, age(p.createdAt), p.available === null ? 'unknown' : p.available ? 'yes' : 'no'].join(
      '\t'
    )
  )

// The Luxor machine behind the chosen workspace, and the registry entry it was chosen by.
function target(name?: string, workspace?: string) {
  if (workspace !== undefined) {
    if (!/^ws-[a-f0-9]{24}$/.test(workspace))
      throw new Error('A workspace ID is ws- and 24 characters. See nodia checkpoint list --all.')
    return { logical: machineFor(workspace) }
  }
  const entry = lookup(name ?? defaultName())
  if (!entry)
    throw new Error(
      'No registered workspace. Pass --name, or --workspace with an ID from nodia checkpoint list --all.'
    )
  if (name === undefined && entry.project !== projectRoot())
    throw new Error('This name belongs to another project. Use --name to select it explicitly.')
  if (entry.target.provider !== 'luxor')
    throw new Error('Only a workspace that runs in a VM has checkpoints.')
  return { logical: machineFor(entry.workspaceId), entry }
}

function instanceOf(machine: string) {
  const { boxId, sandboxId } = localRecords().get(machine) ?? {}
  return boxId && sandboxId ? boxId + '.' + sandboxId : undefined
}

// Which VM a restore replaces, and the name of that one decision. The name is derived, not drawn,
// so that the same command after a lost reply asks for the same VM again and never for another.
// `again` is the only way to say that another one is wanted.
function restorePlan(logical: string, ref: string, again?: boolean) {
  const data = readCatalog(logical)
  const here = instanceOf(data.current)
  const from = here ?? data.points.find((p) => p.ref === ref)?.instance
  if (!data.points.some((p) => p.ref === ref) || !from)
    throw new Error('This workspace has no such checkpoint. See nodia checkpoint list.')
  const operation = (replaced: string) =>
    'cli-' +
    createHash('sha256')
      .update([logical, ref, replaced, again ? 'again' : ''].join(':'))
      .digest('hex')
      .slice(0, 32)
  // The current VM is the one that these very words made earlier. It is the answer, whatever
  // state it is in now.
  if (
    here &&
    data.previous &&
    data.replacement === here &&
    data.current === restoreName(logical, ref, operation(data.previous))
  )
    return { from: data.previous, operationId: operation(data.previous), started: false }
  return { from, operationId: operation(from), started: true }
}

// Every workspace of this computer that has checkpoints, whether or not anything else still lists
// it. What the hub cannot confirm is `null`, which is neither stored nor gone.
async function everything() {
  const found = catalogs().filter(({ data }) => !data || data.points.length)
  const names = new Map<string, string>()
  try {
    for (const entry of inventory()) names.set(entry.workspaceId, entry.name)
  } catch {
    // Names are a convenience. The IDs are what the other commands take.
  }
  const signal = AbortSignal.timeout(20_000)
  const stored = new Map<string, { name?: unknown; sourceBoxName?: unknown }[] | undefined>()
  for (const { data } of found)
    for (const { project } of data?.points ?? []) {
      if (stored.has(project)) continue
      stored.set(
        project,
        await Promise.resolve()
          .then(() => localHub().checkpoints(project, signal))
          .catch(() => undefined)
      )
    }
  return found.map(({ logical, data }) => ({
    workspaceId: workspaceId(logical),
    name: names.get(workspaceId(logical)),
    unreadable: data ? undefined : true,
    checkpoints: newest(data?.points ?? []).map((p) => ({
      ref: p.ref,
      createdAt: p.createdAt,
      instance: p.instance,
      available:
        stored.get(p.project)?.some((i) => i.name === p.ref && i.sourceBoxName === p.source) ?? null
    }))
  }))
}

export async function checkpointCli(args: string[], workspace: Workspace): Promise<void> {
  let parsed
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        name: { type: 'string' },
        workspace: { type: 'string' },
        size: { type: 'string' },
        json: { type: 'boolean' },
        all: { type: 'boolean' },
        again: { type: 'boolean' },
        confirm: { type: 'boolean' },
        'accept-snapshot': { type: 'boolean' },
        'accept-charges': { type: 'boolean' }
      }
    })
  } catch {
    throw new Error(checkpointUsage)
  }
  const { values } = parsed
  const [action, ref, ...extra] = parsed.positionals
  // Only a command of its own, never something that every object has.
  const command = Object.hasOwn(commands, action ?? '') ? commands[action] : undefined
  const given = Object.keys(values).filter((flag) => flag !== command?.consent)
  if (
    !command ||
    extra.length ||
    given.some((flag) => !['name', 'workspace', 'json', ...command.flags].includes(flag)) ||
    (values.name !== undefined && values.workspace !== undefined) ||
    (values.all && (values.name ?? values.workspace) !== undefined) ||
    (ref === undefined) !== (action === 'list' || action === 'create')
  )
    throw new Error(checkpointUsage)
  if (ref !== undefined && !refSchema.safeParse(ref).success)
    throw new Error('A checkpoint reference is cp- and 32 characters. See nodia checkpoint list.')
  const size = action === 'restore' ? resources(values.size) : undefined
  if (command.consent && !values[command.consent as keyof typeof values]) {
    console.error(command.explain!.join('\n'))
    process.exitCode = 2
    return
  }
  const print = (value: unknown, lines: string[]) =>
    console.log(values.json ? JSON.stringify(value) : lines.join('\n'))

  if (values.all) {
    const workspaces = await everything()
    return print(
      { workspaces },
      workspaces.length
        ? workspaces.flatMap((w) => [
            [w.workspaceId, w.name ?? '', w.unreadable ? 'its list cannot be read' : ''].join('\t'),
            ...table(w.checkpoints).map((row) => '  ' + row)
          ])
        : ['No checkpoints are recorded on this computer.']
    )
  }
  const { logical, entry: named } = target(values.name, values.workspace)
  const id = workspaceId(logical)

  if (action === 'list' || action === 'delete') {
    const mode = action === 'list' ? 'checkpoint.list' : 'checkpoint.remove'
    const result = listed.parse(await workspace({ mode, name: logical, ref }))
    const checkpoints = newest(result.checkpoints)
    return print({ workspaceId: id, checkpoints }, [
      ...(action === 'delete' ? [`Deleted ${ref}.`] : []),
      ...(checkpoints.length
        ? ['REFERENCE\tAGE\tAVAILABLE', ...table(checkpoints)]
        : [`No checkpoints for ${id}.`])
    ])
  }
  if (action === 'create') {
    const [boxId, sandboxId] = instanceOf(readCatalog(logical).current)?.split('.') ?? []
    if (!boxId) throw new Error('This computer has no VM for that workspace.')
    const point = created.parse(
      await workspace({ mode: 'checkpoint.create', name: logical, expected: { boxId, sandboxId } })
    )
    return print({ workspaceId: id, ...point }, [
      `Created ${point.ref}. It includes ignored files and signed-in accounts, and it can cost`,
      `money to store until you delete it: nodia checkpoint delete ${point.ref} --confirm`
    ])
  }
  // The registry names the VM that its other commands act on, so it has to learn about the new one.
  const entry = named ?? inventory().find((e) => e.workspaceId === id)
  const restore = async () => {
    const { from, operationId, started } = restorePlan(logical, ref, values.again)
    const [boxId, sandboxId] = from.split('.')
    const expected = { boxId, sandboxId }
    const result = restored.parse(
      await workspace({ mode: 'restore', name: logical, expected, ref, operationId, size }).catch(
        (error) => {
          if (!(error instanceof Fault) || error.code !== 'pending') throw error
          // Repeating cannot help here, and must not: the first attempt may have a VM already.
          throw new Error(
            [
              'It is not known whether a VM was started for this restore. Look for',
              restoreName(logical, ref, operationId),
              'in AgentBox and in nodia fleet first. This command will not start another one.',
              'Add --again to start one anyway.'
            ].join(' ')
          )
        }
      )
    )
    const current = entry && lookup(entry.name)
    if (current?.workspaceId === id && current.target.provider === 'luxor')
      save({
        ...current,
        state: current.state === 'paused' ? 'running' : current.state,
        target: { provider: 'luxor', instance: result.instanceId }
      })
    scheduleSync()
    return { ...result, previousInstance: from, operationId, started }
  }
  const result = await (entry ? locked(entry.name, restore) : restore())
  print(result, [
    result.started
      ? `Restored ${ref} into a new VM: ${result.instanceId}`
      : `Nothing was started. An earlier run of this command restored ${ref} into this VM:`,
    ...(result.started ? [] : [result.instanceId]),
    `The old VM ${result.previousInstance} stays paused. It is not deleted, and keeping it can`,
    'still cost money.',
    `Operation ${result.operationId}. Running this command again returns the same VM. To start`,
    'another one from this checkpoint, pause that VM and add --again.'
  ])
}
