import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Publishes a change in the background. Without phone access this is one failed file lookup.
export function scheduleSync() {
  if (!existsSync(join(homedir(), '.nodia', 'access', 'state.json'))) return
  try {
    const child = spawn(process.execPath, [process.argv[1], 'access', 'sync', '--background'], {
      cwd: homedir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    /* The next command or `nodia access sync` tries again. */
  }
}
