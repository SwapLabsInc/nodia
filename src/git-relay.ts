import type { Session } from '@tenkicloud/sandbox'
import { Fault } from './errors'
import { gitReadiness } from './git-readiness'

declare const NODIA_GIT_SHIM: string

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
  for name in git nodia-git-check; do
    tmp=$(mktemp /usr/local/bin/.nodia-XXXXXXXX)
    if [[ $name = git ]]; then printf "%s" "$2"; else printf "%s" "$3"; fi > "$tmp"
    chmod 755 "$tmp"
    mv -f "$tmp" /usr/local/bin/"$name"
  done
' nodia "$origin" "$1" "$2"`

export async function ensureGitRelay(session: Session, signal?: AbortSignal) {
  const result = await session.exec(
    ['bash', '-c', install, 'nodia', NODIA_GIT_SHIM, gitReadiness],
    {
      signal,
      timeoutMs: 15000
    }
  )
  if (result.status !== 'SUCCEEDED' || result.exitCode !== 0)
    throw new Fault('provider', 'Could not install the AgentBox Git relay.')
}
