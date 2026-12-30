import type { Session } from '@tenkicloud/sandbox'
import { Fault } from './errors'
import { gitReadiness } from './git-readiness'

declare const NODIA_GIT_SHIM: string

type Check = {
  id: 'git.fetch' | 'git.push'
  status: 'pass' | 'warn' | 'fail'
  message: string
  remediation?: string
}
const answer = (...checks: Check[]) => JSON.stringify({ version: 1, checks })
const fetched: Check = {
  id: 'git.fetch',
  status: 'pass',
  message: 'Origin is reachable through the Git relay.'
}
const unfetched = (message: string, remediation: string) =>
  answer({ id: 'git.fetch', status: 'fail', message, remediation })

// Run in a checkout of the VM, this prints what a client shows about Git there: one line of
// finished checks. Every sentence is written here. Nothing that the guest prints is passed on.
// `check` reports what it found, and `repository` is the only checkout this is about.
export function guestDoctor(
  check = '/usr/local/bin/nodia-git-check',
  repository = '/workspace/.git'
) {
  const found: [string, string][] = [
    [
      '{"version":1,"fetch":"changed","push":"unknown"}',
      unfetched(
        'The origin URL differs from the repository linked to this VM.',
        'Restore the original fetch and push URLs or create a VM for the new repository.'
      )
    ],
    [
      '{"version":1,"fetch":"failed","push":"unknown"}',
      unfetched(
        'The Git relay could not fetch from origin.',
        'Check the Luxor connection and repository access on the host.'
      )
    ],
    [
      '{"version":1,"fetch":"ok","push":"allowed"}',
      answer(fetched, {
        id: 'git.push',
        status: 'pass',
        message: 'GitHub reports repository write access. Relay and branch rules still apply.'
      })
    ],
    [
      '{"version":1,"fetch":"ok","push":"denied"}',
      answer(fetched, {
        id: 'git.push',
        status: 'fail',
        message: 'GitHub reports no repository write access.',
        remediation: 'Check the GitHub account and repository permissions on the host.'
      })
    ],
    [
      '{"version":1,"fetch":"ok","push":"unknown"}',
      answer(fetched, {
        id: 'git.push',
        status: 'warn',
        message: 'The Git relay could not verify push access.'
      })
    ],
    [
      '{"version":1,"fetch":"ok","push":"elsewhere"}',
      answer(fetched, {
        id: 'git.push',
        status: 'fail',
        message:
          'A plain push of this branch does not go to origin, the only remote this VM can reach.',
        remediation: 'Push to origin here, or push the branch from the host.'
      })
    ]
  ]
  const unknown = unfetched('Could not verify the Git relay.', 'Check the Luxor setup and retry.')
  // Each of these stands between single quotes below.
  if ([...found.flat(), unknown, check, repository].some((text) => text.includes("'")))
    throw new Error('Unquotable check')
  return `#!/bin/bash
set -uo pipefail
# Another checkout than the one this VM was made for has nothing to report.
common=$(/usr/bin/git rev-parse --git-common-dir 2>/dev/null) || common=
if [[ -z "$common" || "$(readlink -f -- "$common")" != '${repository}' ]]; then
  echo '${answer()}'
  exit 0
fi
report=$(timeout 32 '${check}' </dev/null 2>/dev/null) || report=
# The check knows about origin alone. The relay refuses a push that would go anywhere else.
branch=$(/usr/bin/git symbolic-ref --quiet --short HEAD) || branch=
remote=$(/usr/bin/git config "branch.$branch.pushRemote" || /usr/bin/git config remote.pushDefault ||
  /usr/bin/git config "branch.$branch.remote" || echo origin)
if [[ "$remote" != origin && "$report" == *'"fetch":"ok"'* ]]; then
  report=\${report/%'"push":"'*/'"push":"elsewhere"}'}
fi
case "$report" in
${found.map(([report, line]) => `  '${report}') echo '${line}' ;;`).join('\n')}
  *) echo '${unknown}' ;;
esac
`
}

const install = `set -euo pipefail
origin=$(/usr/bin/git -C /workspace remote get-url --all origin) || exit 0
[[ -n "$origin" && "$origin" != *$'\\n'* && ! "$origin" =~ ^https?://[^/]*@ ]] || exit 1
sudo -n /bin/bash -euo pipefail -c '
  install -d -m 755 /etc/nodia
  cd /etc/nodia
  test -x /usr/local/bin/agentbox-ctl
  if ! test -f agentbox-git; then
    echo "7fafcc45e4024178b322541928164725290e049ce53430e32439c09e7c267dbc  /usr/local/bin/git" | sha256sum -c --status
    install -m 755 /usr/local/bin/git agentbox-git
  fi
  if ! test -f origin; then printf "%s\\n" "$1" > origin; fi
  for name in git nodia-git-check nodia-doctor; do
    tmp=$(mktemp /usr/local/bin/.nodia-XXXXXXXX)
    case $name in
      git) printf "%s" "$2" ;;
      nodia-git-check) printf "%s" "$3" ;;
      *) printf "%s" "$4" ;;
    esac > "$tmp"
    chmod 755 "$tmp"
    mv -f "$tmp" /usr/local/bin/"$name"
  done
' nodia "$origin" "$1" "$2" "$3"`

export async function ensureGitRelay(session: Session, signal?: AbortSignal) {
  const result = await session.exec(
    ['bash', '-c', install, 'nodia', NODIA_GIT_SHIM, gitReadiness, guestDoctor()],
    {
      signal,
      timeoutMs: 15000
    }
  )
  if (result.status !== 'SUCCEEDED' || result.exitCode !== 0)
    throw new Fault('provider', 'Could not install the Git relay in the VM.')
}
