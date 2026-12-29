// A relay push, even a dry run, can transfer objects and update refs on the host.
export const gitReadiness = `#!/bin/bash
set -euo pipefail
export GIT_TERMINAL_PROMPT=0 GH_PROMPT_DISABLED=1
common=$(/usr/bin/git rev-parse --git-common-dir)
[[ "$(readlink -f -- "$common")" == /workspace/.git ]]
origin=$(cat /etc/nodia/origin)
if [[ -z "$origin" || "$(/usr/bin/git remote get-url --all origin)" != "$origin" || "$(/usr/bin/git remote get-url --push --all origin)" != "$origin" ]]; then
  echo '{"version":1,"fetch":"changed","push":"unknown"}'
  exit 0
fi
if ! timeout 20 /etc/nodia/agentbox-git -C /workspace fetch --dry-run </dev/null >/dev/null 2>&1; then
  echo '{"version":1,"fetch":"failed","push":"unknown"}'
  exit 0
fi
push=unknown
if [[ "$origin" =~ ^(https://github[.]com/|git@github[.]com:|ssh://git@github[.]com/)([A-Za-z0-9_-]+/[A-Za-z0-9_.-]+)$ ]]; then
  repo=\${BASH_REMATCH[2]}
  if permission=$(timeout 10 /usr/local/bin/gh api "repos/\${repo%.git}" --jq .permissions.push </dev/null 2>/dev/null); then
    case "$permission" in
      true) push=allowed ;;
      false) push=denied ;;
    esac
  fi
fi
printf '{"version":1,"fetch":"ok","push":"%s"}\\n' "$push"
`
