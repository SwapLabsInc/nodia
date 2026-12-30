import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { durable } from './access/local/files'
import { acceleration } from './acceleration'
import { readCredential } from './auth'
import type { request } from './contract'
import { Fault } from './errors'
import { configureAcceleration, workspaceOf } from './launch'
import { exclusive } from './policy'
import { power, short, stored, words } from './power'
import { awayChoices } from './power-contract'
import { hubState } from './runtime'

// What a person can change, worded so that a client can show and save it without knowing what it
// is. Exactly the choices `on` and `off` mean a switch.
export type Setting = {
  id: string
  label: string
  // Paragraphs. Whatever saving a value accepts stands here.
  detail: string[]
  // Empty when nothing is chosen, which only a damaged file brings about.
  value: string
  // Changes with the value. Saving against an older one is refused.
  revision: string
  choices: { value: string; label: string }[]
}
type Request = Extract<z.infer<typeof request>, { method: 'settings.list' | 'settings.set' }>
// One setting as far as it can be shown, and what a person has to know about it.
type Found = { setting?: Setting; problem?: string }

const root = join(homedir(), '.nodia')
// How long somebody who looks at settings is kept waiting for Luxor or the local service.
const limitMs = 2000
const digest = (...fields: string[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex')

// The running time is kept on this computer, so it is always known at once. A damaged file is
// offered with nothing chosen: choosing replaces it. One that a newer version wrote is not this
// version's to replace.
function away(): Found {
  let saved
  try {
    saved = stored()
  } catch (error) {
    if (!(error instanceof Fault) || error.code !== 'power') throw error
    return {
      problem:
        'The running time on this computer was saved by a newer version of this app. Update ' +
        'the app, then open this again.'
    }
  }
  const value = saved === undefined ? '' : short(saved)
  return {
    setting: {
      id: 'away',
      label: 'Keep running while this computer is off',
      detail: [
        'How long a VM may keep running after this computer goes away, for example when it ' +
          'sleeps or is switched off. After that time the VM is paused.',
        'A VM is billed for that time even when nothing happens in it.'
      ],
      value,
      revision: digest('away', value),
      choices: awayChoices.map((ms) => ({ value: short(ms), label: words(ms) }))
    },
    problem:
      saved === undefined
        ? 'The running time saved on this computer is damaged. Until one is chosen again, no ' +
          'VM can be started.'
        : undefined
  }
}

// Which Luxor workspace the key in use belongs to. Only Luxor can say, and a key stays with its
// workspace, so the answer is kept and Luxor is asked once for each key. What is kept is only
// ever shown from: saving a choice asks Luxor again. A file that cannot be read here, or that a
// newer version wrote, is as good as none, and costs that one question.
const remembered = z.strictObject({
  version: z.literal(1),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  workspace: z.string().min(1).max(256)
})
const memory = join(root, 'luxor-workspace.json')
const mark = (key: string) => createHash('sha256').update(key).digest('hex')

function recall(key: string) {
  try {
    const known = remembered.parse(JSON.parse(readFileSync(memory, 'utf8')))
    return known.key === mark(key) ? known.workspace : undefined
  } catch {
    return
  }
}

// At sign-out, and when Luxor names no workspace for the key any more.
export function forgetWorkspace() {
  rmSync(memory, { force: true })
}

function remember(key: string, workspace: string) {
  try {
    const kept = z
      .object({ version: z.number() })
      .safeParse(JSON.parse(readFileSync(memory, 'utf8')))
    // What a newer version keeps there is not this version's to replace.
    if (kept.data && kept.data.version > 1) return
  } catch {
    // Nothing there, or nothing that anybody could read.
  }
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    durable(memory, JSON.stringify(remembered.parse({ version: 1, key: mark(key), workspace })))
  } catch {
    // Better nothing than what was there before. Luxor is asked again next time.
    forgetWorkspace()
  }
}

// Waits no longer than `limitMs`. What was waited for ends by itself.
function soon<T>(task: Promise<T>) {
  let timer: NodeJS.Timeout
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs)
  })
  return Promise.race([task, late]).finally(() => clearTimeout(timer))
}

// `ask` is whether Luxor may be asked for a workspace that is not known here yet.
async function workspaceFor(key: string, ask: boolean) {
  const known = recall(key)
  if (known || !ask) return known
  const workspace = await soon(workspaceOf(key, limitMs))
  if (workspace) remember(key, workspace)
  return workspace
}

// The choice was made for one Luxor workspace. A service that Nodia did not start cannot use it,
// so nothing is offered there. One that does not answer in time is not such a service.
async function accelerated(key: string, ask: boolean): Promise<Found> {
  const [workspace, hub] = await Promise.all([
    workspaceFor(key, ask).catch(() => undefined),
    hubState(limitMs)
  ])
  if (hub === 'external') return {}
  if (!workspace) throw new Fault('key')
  const { enabled, revision, damaged } = acceleration(workspace)
  return {
    setting: {
      id: 'acceleration',
      label: 'Start VMs faster',
      detail: [
        'For GitHub projects on this computer, all HTTPS traffic of the session, that of the ' +
          'agents included, can pass through a proxy that Luxor runs. Your Git login is shared ' +
          'with Luxor to copy the code, and withdrawn again once the code is checked out.',
        'After two starts of a project, its code, also when it is private, and the dependencies ' +
          'of a project you trust can be stored in your Luxor workspace. Everybody with access to ' +
          'that workspace can read them. Building and storing them is paid for. A stored copy is ' +
          'deleted after seven days without use.'
      ],
      value: enabled ? 'on' : 'off',
      revision,
      choices: [
        { value: 'on', label: 'On' },
        { value: 'off', label: 'Off' }
      ]
    },
    problem: damaged
      ? 'The choice for faster starts that was saved on this computer is damaged, and counts ' +
        'as off. Choose again to repair it.'
      : undefined
  }
}

// One setting that cannot be shown is left out and explained. The others stay usable.
async function list(ask: boolean) {
  const found: Found[] = []
  // A person who is not signed in has nothing at Luxor to set, and nobody is asked.
  const { key } = readCredential()
  if (key)
    found.push(
      await accelerated(key, ask).catch(() => ({
        problem:
          'It is not known here which Luxor account this is, so the setting for faster starts ' +
          'is not shown. Check your internet connection, then open this again.'
      }))
    )
  found.push(away())
  const problems = found.flatMap((f) => f.problem ?? [])
  return {
    settings: found.flatMap((f) => f.setting ?? []),
    ...(problems.length ? { problem: problems.join(' ') } : {})
  }
}

async function save({ id, value, revision }: Extract<Request, { method: 'settings.set' }>) {
  if (id === 'acceleration') {
    if (value !== 'on' && value !== 'off') throw new Fault('invalid_request')
    // Saving asks Luxor whose key this is. What it says replaces what was remembered, also
    // when it is the reason why this choice is refused: the next look is then right.
    return configureAcceleration(revision, value === 'on', (key, workspace) =>
      workspace ? remember(key, workspace) : forgetWorkspace()
    )
  }
  const chosen = awayChoices.find((ms) => short(ms) === value)
  if (id !== 'away' || chosen === undefined) throw new Fault('invalid_request')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  // Between the look at what is saved and the write nobody else may save.
  await exclusive(join(root, 'power'), async () => {
    const { setting } = away()
    if (!setting) throw new Fault('power')
    if (setting.revision !== revision) throw new Fault('plan_changed')
    await power({ method: 'power.set', awayMs: chosen })
  })
}

export async function settings(request: Request) {
  if (request.method === 'settings.list') return list(true)
  await save(request)
  // What was saved is answered with at once. The other settings are shown from what is known
  // here, and Luxor is not asked for them a second time.
  return list(false)
}
