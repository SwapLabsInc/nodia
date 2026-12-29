import type { Session } from '@tenkicloud/sandbox'
import { Fault } from './errors'
import { withSession } from './ssh'
import { loginStatusPath } from './login-status'
import { localHub } from './hub'

export async function runGuest(
  session: Session,
  script: string,
  args: string[] = [],
  timeoutMs = 30000
) {
  if (session.state !== 'RUNNING') throw new Fault('not_running')
  const result = await session.exec(['bash', '-euo', 'pipefail', '-c', script, 'nodia', ...args], {
    timeoutMs
  })
  if (result.exitCode !== 0 || result.status !== 'SUCCEEDED') throw new Fault('inspection_failed')
  return Buffer.from(result.stdout).toString().trim()
}

// Read NUL-delimited paths in the guest. A missing worktree or a failed Git command is never clean.
export const scanGit = String.raw`
cd /workspace
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
test "$(git rev-parse --show-toplevel)" = /workspace
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
git worktree list --porcelain -z > "$tmp"
trees=0 dirty=0 ahead=0
while IFS= read -r -d '' line; do
  [[ "$line" == worktree\ * ]] || continue
  tree=$(printf "%s" "$line" | cut -c 10-)
  test -d "$tree"
  test "$(git -C "$tree" rev-parse --show-toplevel)" = "$tree"
  trees=$((trees+1))
  changes=$(git -C "$tree" -c core.fsmonitor=false -c core.untrackedCache=false status --porcelain --ignore-submodules=none --untracked-files=normal)
  if [[ -n "$changes" ]]; then dirty=1; fi
  commits=$(git -C "$tree" rev-list -1 HEAD --branches --tags --not --remotes)
  if [[ -n "$commits" ]]; then ahead=1; fi
done < "$tmp"
test "$trees" -gt 0
stashes=$(git stash list --format=%H -1)
if [[ -n "$stashes" ]]; then dirty=1; fi
printf '%s %s\n' "$dirty" "$ahead"`

export async function inspectGit(sandbox: string) {
  const flags = await withSession(sandbox, (s) => runGuest(s, scanGit)).catch((error) => {
    if (error instanceof Fault) throw error
    throw new Fault('inspection_failed')
  })
  if (!/^[01] [01]$/.test(flags)) throw new Fault('inspection_failed')
  return { changes: flags[0] === '1', unpushed: flags[2] === '1' }
}

export async function destroyChecked(
  hub: ReturnType<typeof localHub>,
  box: string,
  sandbox: string
) {
  const status = await inspectGit(sandbox)
  if (status.changes || status.unpushed) throw new Fault('unsaved_work')
  if ((await hub.box(box)) !== sandbox) throw new Fault('stale_instance')
  await hub.action(box, 'destroy')
}

const authProbe = `
check(){
  if ! command -v "$1" >/dev/null; then printf unavailable; return; fi
  if [[ -x ${loginStatusPath} ]]; then set -- ${loginStatusPath} "$1"; fi
  if timeout 10 "$@" </dev/null >/dev/null 2>&1; then printf signed_in
  elif [[ $? == 1 || $? == 65 ]]; then printf needs_login
  else printf unknown; fi
}
check claude auth status
printf ' '
check codex login status`

export async function authStatus(hub: ReturnType<typeof localHub>, sandbox: string) {
  const [git, agents] = await Promise.all([
    hub.gitAccess().catch(() => 'unknown' as const),
    withSession(sandbox, (s) => runGuest(s, authProbe)).catch(() => 'unknown unknown')
  ])
  if (
    !/^(signed_in|needs_login|unavailable|unknown) (signed_in|needs_login|unavailable|unknown)$/.test(
      agents
    )
  )
    throw new Fault('inspection_failed')
  const [claude, codex] = agents.split(' ')
  return {
    git,
    claude,
    codex,
    actions: [
      ...(git === 'local' || git === 'rejected'
        ? [{ where: 'host', command: 'gh auth login' }]
        : []),
      ...(claude === 'needs_login' ? [{ where: 'guest', command: 'claude auth login' }] : []),
      ...(codex === 'needs_login' ? [{ where: 'guest', command: 'codex login --device-auth' }] : [])
    ]
  }
}
