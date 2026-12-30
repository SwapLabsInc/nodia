import { basename, dirname } from 'node:path'
import { text } from 'node:stream/consumers'
import { dial } from '../local/peer'
import { movedFrom } from './chat/bridge'
import { loose, words } from './chat/rows'

// `runtime.cjs hook STATE`, started by Claude Code when a session begins, works or stops. It runs inside
// the agent, so it must never fail loudly or hold the agent up.
export async function hook(state: string) {
  const socket = process.env.NODIA_TERMINAL
  if (!socket) return
  setTimeout(() => process.exit(0), 1000).unref()
  let event = loose(undefined)
  try {
    if (!process.stdin.isTTY) event = loose(JSON.parse(await text(process.stdin)))
  } catch {
    // Then it is about the session on the screen, as it was before sessions were told apart.
  }
  // A conversation that is made shorter begins again, in the middle of the work.
  if (event.source === 'compact') return
  // A helper that works on beside it begins another turn when it is done.
  const tasks = Array.isArray(event.background_tasks) ? event.background_tasks : []
  if (tasks.some((task) => /^(subagent|workflow)$/.test(String(loose(task).type)))) state = 'active'
  const session = words(event.session_id)?.slice(0, 200)
  // Sessions in the background of this terminal have the same hooks and the same socket, and a folder
  // for their job.
  const behind = session !== undefined && process.env.CLAUDE_JOB_DIR !== undefined
  const more = behind ? { behind, from: movedFrom() } : {}
  // A socket's full path may be longer than the system allows. Its name never is.
  process.chdir(dirname(socket))
  const peer = await dial(basename(socket))
  await peer.ask({ do: 'activity', state, session, ...more }, 800)
}
