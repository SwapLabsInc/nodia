import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod'
import { acceleration } from './acceleration'
import { readCredential } from './auth'
import type { request } from './contract'
import { Fault } from './errors'
import { configureAcceleration, workspaceOf } from './launch'
import { exclusive } from './policy'
import { awayMs, power, short, words } from './power'
import { awayChoices } from './power-contract'
import { hubState } from './runtime'

// What a person can change, worded so that a client can show and save it without knowing what it
// is. Exactly the choices `on` and `off` mean a switch.
export type Setting = {
  id: string
  label: string
  // Paragraphs. Whatever saving a value accepts stands here.
  detail: string[]
  value: string
  // Changes with the value. Saving against an older one is refused.
  revision: string
  choices: { value: string; label: string }[]
}
type Request = Extract<z.infer<typeof request>, { method: 'settings.list' | 'settings.set' }>

const root = join(homedir(), '.nodia')
const revisionOf = (...fields: string[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex')

function away(): Setting {
  const value = short(awayMs())
  return {
    id: 'away',
    label: 'Keep running while this computer is off',
    detail: [
      'How long a VM may keep running after this computer goes away, for example when it sleeps ' +
        'or is switched off. After that time the VM is paused.',
      'A VM is billed for that time even when nothing happens in it.'
    ],
    value,
    revision: revisionOf('away', value),
    choices: awayChoices.map((ms) => ({ value: short(ms), label: words(ms) }))
  }
}

// Only Luxor knows which of its workspaces the key belongs to, and the choice was made for one of
// them. A service that Nodia did not start cannot use it, so nothing is offered there.
async function accelerated(key: string): Promise<Setting | undefined> {
  if ((await hubState()) === 'external') return
  const workspace = await workspaceOf(key, 8000)
  if (!workspace) throw new Fault('key')
  const { enabled, revision } = acceleration(workspace)
  return {
    id: 'acceleration',
    label: 'Start VMs faster',
    detail: [
      'For GitHub projects on this computer, Luxor can route HTTPS to GitHub through its own ' +
        'servers during the session. Your Git login is shared with Luxor to copy the code, and ' +
        'withdrawn again once the code is checked out.',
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
  }
}

async function list() {
  const settings: Setting[] = []
  const problems: string[] = []
  // A person who is not signed in has nothing at Luxor to set, and Luxor is not asked.
  const { key } = readCredential()
  if (key)
    try {
      const setting = await accelerated(key)
      if (setting) settings.push(setting)
    } catch {
      problems.push(
        'The setting for faster starts could not be read. Check your internet connection, then ' +
          'open this again.'
      )
    }
  try {
    settings.push(away())
  } catch (error) {
    if (!(error instanceof Fault) || error.code !== 'power') throw error
    problems.push(error.message)
  }
  // One setting that cannot be read is left out and explained. The others stay usable.
  return { settings, ...(problems.length ? { problem: problems.join(' ') } : {}) }
}

async function save({ id, value, revision }: Extract<Request, { method: 'settings.set' }>) {
  if (id === 'acceleration') {
    if (value !== 'on' && value !== 'off') throw new Fault('invalid_request')
    return configureAcceleration(revision, value === 'on')
  }
  const chosen = awayChoices.find((ms) => short(ms) === value)
  if (id !== 'away' || chosen === undefined) throw new Fault('invalid_request')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  // Between the look at what is saved and the write nobody else may save.
  await exclusive(join(root, 'power'), async () => {
    if (away().revision !== revision) throw new Fault('plan_changed')
    await power({ method: 'power.set', awayMs: chosen })
  })
}

export async function settings(request: Request) {
  if (request.method === 'settings.set') await save(request)
  return list()
}
