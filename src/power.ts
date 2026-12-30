import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { delegationOf } from './access/fence'
import { durable } from './access/local/files'
import { Fault } from './errors'
import { idleMs, sizes } from './policy'
import { awayChoices, defaultAwayMs, type PowerRequest, type PowerResult } from './power-contract'

export const powerUsage = 'nodia away [15m | 1h | 2h | 4h | 8h | 12h]'

const root = join(homedir(), '.nodia')
const path = join(root, 'power.json')
const saved = z.strictObject({ version: z.literal(1), awayMs: z.literal([...awayChoices]) })
const hour = 60 * 60_000
// A running time as a person types it, and as a sentence says it.
export const short = (ms: number) => (ms < hour ? ms / 60_000 + 'm' : ms / hour + 'h')
export const words = (ms: number) =>
  ms < hour ? ms / 60_000 + ' minutes' : ms === hour ? '1 hour' : ms / hour + ' hours'

export type Away = PowerResult['awayMs']

// What is saved, or the default when nothing is. `undefined` is a file that is damaged, which a
// new choice replaces. One that a newer version wrote is an error, and not this version's to
// replace.
export function stored(): Away | undefined {
  if (!existsSync(path)) return saved.shape.awayMs.parse(defaultAwayMs)
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return
  }
  const version = z.object({ version: z.number() }).safeParse(value).data?.version
  if (version !== undefined && version > 1)
    throw new Fault(
      'power',
      'The running time in ~/.nodia/power.json was saved by a newer Nodia. Update Nodia, then try again.'
    )
  return saved.safeParse(value).data?.awayMs
}

// How long a VM may keep running after this computer was last seen. A file that cannot be read is
// an error for whoever asks: a guess would either spend money or stop work, and nobody chose it.
export function awayMs(): Away {
  const value = stored()
  if (value === undefined)
    throw new Fault(
      'power',
      'The running time saved in ~/.nodia/power.json cannot be read. Choose it again, for example: nodia away 4h'
    )
  return value
}

// A machine whose lease an authority holds is bounded here by that lease alone, as it always was.
// How long it runs unattended is the authority's decision.
export const awayFor = (instance: string) => (delegationOf(instance) ? 0 : awayMs())

export async function power(request: PowerRequest): Promise<PowerResult> {
  if (request.method === 'power.set') {
    // A choice replaces a damaged file, but never one that a newer version wrote.
    stored()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    durable(path, JSON.stringify(saved.parse({ version: 1, awayMs: request.awayMs })))
  }
  return { awayMs: awayMs(), choices: [...awayChoices] }
}

export async function powerCli(args: string[]): Promise<void> {
  const chosen = awayChoices.find((ms) => short(ms) === args[0])
  if (args.length > 1 || (args.length === 1 && chosen === undefined))
    throw new Error('Usage: ' + powerUsage)
  const { awayMs: away } = await power(
    chosen === undefined ? { method: 'power.get' } : { method: 'power.set', awayMs: chosen }
  )
  const time = words(away)
  console.log(
    [
      `A VM keeps running for up to ${time} after this computer was last seen, for example while`,
      'it sleeps or is switched off. Then it is paused. A VM that is doing nothing is billed for',
      'that time as well.',
      `While Orca is open on this computer, it still pauses an idle VM after ${words(idleMs)}.`,
      'Without it, nothing pauses a VM before that time is up.',
      '',
      `What ${time} can cost for each VM that is left running:`,
      ...sizes.map(
        (size) => `  ${size.id.padEnd(8)}$${((size.hourlyUsd * away) / hour).toFixed(2)}`
      ),
      '',
      ...(chosen === undefined
        ? []
        : ['VMs that are running now follow the next time this computer checks on them.']),
      `Choose another time with: ${powerUsage}`
    ].join('\n')
  )
}
