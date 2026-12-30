import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { GuestActivity } from '../enroll'
import { dial } from '../local/peer'
import type { HostInfo } from './host'
import { directory } from './store'

const answerMs = 1500
const most = 64

// What the terminal hosts say right now. The daemon is not asked, so this also answers while it is
// down, and it starts nothing. A host that stays silent is left out: silence never counts as work.
export async function working(workspace: string): Promise<GuestActivity> {
  const dir = directory(workspace)
  if (!existsSync(join(dir, 't'))) return { active: false }
  process.chdir(dir)
  const late = new Promise<undefined>((resolve) => {
    setTimeout(() => resolve(undefined), answerMs).unref()
  })
  const asked = readdirSync('t')
    .filter((name) => name.endsWith('.sock'))
    .slice(0, most)
    .map(async (name) => {
      const peer = await dial(join('t', name)).catch(() => undefined)
      return peer?.ask<{ info: HostInfo }>({ do: 'info' }, answerMs).then(
        ({ info }) => info,
        () => undefined
      )
    })
  const infos = await Promise.all(asked.map((answer) => Promise.race([answer, late])))
  const last = (of: 'inputAt' | 'workedAt') => {
    const times = infos.flatMap((info) => info?.[of] ?? [])
    return times.length ? Math.max(...times) : undefined
  }
  return {
    active: infos.some((info) => info?.activity === 'active'),
    workedAt: last('workedAt'),
    inputAt: last('inputAt')
  }
}
