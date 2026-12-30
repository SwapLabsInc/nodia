#!/bin/bash
# Non-network operations stay on the original fast path.
set -euo pipefail
real=/usr/bin/git
relay=/etc/nodia/agentbox-git
ctl=/usr/local/bin/agentbox-ctl
fail() { echo "fatal: Nodia Git relay: $*" >&2; exit 2; }
original=("$@")
dirs=()
configs=()
while (($#)); do
  case "$1" in
    -C) (($# >= 2)) || break; dirs+=("$2"); shift 2 ;;
    -c) (($# >= 2)) || break; configs+=("$2"); shift 2 ;;
    --no-pager|--no-optional-locks) shift ;;
    *) break ;;
  esac
done
case "${1:-}" in
  fetch|pull|push|ls-remote) ;;
  *) exec "$relay" "${original[@]}" ;;
esac
op=$1
shift
if [[ $op == ls-remote && ${1:-} == --get-url ]]; then exec "$real" "${original[@]}"; fi
common=$(
  for dir in "${dirs[@]}"; do [[ -z $dir ]] || cd -- "$dir" || exit 1; done
  path=$("$real" rev-parse --git-common-dir 2>/dev/null) && readlink -f -- "$path"
) || exec "$relay" "${original[@]}"
if [[ $common != /workspace/.git ]]; then exec "$relay" "${original[@]}"; fi
for dir in "${dirs[@]}"; do [[ -z $dir ]] || cd -- "$dir"; done
origin=$(cat /etc/nodia/origin)
[[ "$origin" && $("$real" remote get-url --all origin) == "$origin" ]] || fail "origin changed"
branch=$("$real" symbolic-ref --quiet --short HEAD || :)
for setting in "${configs[@]}"; do
  case "$setting" in
    maintenance.auto=false|maintenance.commit-graph.auto=0|gc.auto=0) ;;
    "remote.origin.fetch=+refs/heads/$branch:refs/remotes/origin/$branch") ;;
    *) fail "unsupported Git configuration override" ;;
  esac
done
flags=()
refs=()
pull=()
end=false
for arg in "$@"; do
  if $end || [[ $arg != -* ]]; then refs+=("$arg"); continue; fi
  case "$op:$arg" in
    *:--|*:--end-of-options) end=true ;;
    ls-remote:--heads|ls-remote:--refs|ls-remote:--tags|ls-remote:--symref|ls-remote:--exit-code) flags+=("$arg") ;;
    fetch:--no-write-fetch-head|fetch:--no-recurse-submodules|push:-u|push:--set-upstream) ;;
    push:--force-with-lease)
      tip=$("$real" rev-parse --verify --quiet "refs/remotes/origin/$branch" || :)
      flags+=("--force-with-lease=refs/heads/$branch:$tip") ;;
    push:--force-with-lease=*)
      [[ $arg == "--force-with-lease=refs/heads/$branch:"* && ${arg##*:} =~ ^([a-f0-9]{40}|[a-f0-9]{64})?$ && ${arg%:*} == "--force-with-lease=refs/heads/$branch" ]] || fail "invalid lease"
      flags+=("$arg") ;;
    pull:--ff-only|pull:--ff|pull:--no-ff|pull:--no-rebase|pull:--rebase|pull:--autostash|pull:--no-autostash) pull+=("$arg") ;;
    pull:--prune|fetch:--prune|fetch:--prune-tags|fetch:--no-tags|fetch:--tags|fetch:--dry-run|fetch:-p|fetch:--force|fetch:-f|*:--quiet|*:-q|*:--verbose|*:-v|*:--progress|*:--no-progress) flags+=("$arg") ;;
    *) fail "unsupported $op option" ;;
  esac
done
if [[ ${#refs[@]} == 0 && $op != ls-remote ]]; then
  default=$("$real" config --get "branch.$branch.remote" || echo origin)
  if [[ $op == push ]]; then
    default=$("$real" config --get "branch.$branch.pushRemote" || "$real" config --get remote.pushDefault || echo "$default")
  fi
  [[ $default == origin ]] || fail "default remote is not origin"
fi
if ((${#refs[@]})); then
  [[ ${refs[0]} == origin || ${refs[0]} == "$origin" ]] || fail "only the registered origin is supported"
  refs=("${refs[@]:1}")
fi
remote_refs() {
  "$ctl" git fetch --cwd /workspace -- --nodia-refs "$@" || {
    code=$?
    if [[ $code != 2 ]]; then echo 'Nodia: check Git access. After an upgrade, restart the local service that Luxor needs on your computer.' >&2; fi
    return "$code"
  }
}
if [[ $op == ls-remote ]]; then remote_refs "${flags[@]}" "${refs[@]}"; exit; fi
if [[ $op == push ]]; then
  [[ "$branch" && $("$real" remote get-url --push --all origin) == "$origin" ]] || fail "detached HEAD or different push URL"
  ((${#refs[@]} <= 1)) || fail "multiple destinations"
  if (( ! ${#refs[@]} )); then
    [[ $("$real" config --get "branch.$branch.merge" || echo "refs/heads/$branch") == "refs/heads/$branch" ]] || fail "specify the same-name branch explicitly"
  fi
  [[ -z ${refs[0]+x} || -n ${refs[0]} ]] || fail "empty push refspec"
  case "${refs[0]:-HEAD}" in
    HEAD|"$branch"|"HEAD:$branch"|"HEAD:refs/heads/$branch"|"$branch:$branch") ;;
    *) fail "publish the current branch under its existing name" ;;
  esac
  top=$("$real" rev-parse --show-toplevel)
  if [[ $top != /workspace ]]; then
    [[ ${AGENTBOX_GIT_LEASE:-} != 1 && ${AGENTBOX_GIT_DIRECT:-} != 1 ]] || fail "linked pushes require the managed relay"
    flags=("--nodia-branch=$branch" "${flags[@]}")
  fi
  "$ctl" git push --cwd "$top" -- "${flags[@]}" || {
    echo 'Nodia: check push permissions. For linked worktrees, restart the local service that Luxor needs on your computer after an upgrade.' >&2
    exit 1
  }
  # Single-branch seeds need an explicit mapping to recognize the new upstream.
  if [[ $("$real" rev-parse --symbolic-full-name '@{upstream}' 2>/dev/null || :) != "refs/remotes/origin/$branch" ]]; then
    if ! "$real" config --get-all remote.origin.fetch | grep -Fqx -e "+refs/heads/*:refs/remotes/origin/*" -e "+refs/heads/$branch:refs/remotes/origin/$branch"; then
      "$real" remote set-branches --add origin "$branch"
    fi
    "$real" branch --set-upstream-to="origin/$branch" "$branch"
  fi
  exit
fi
if [[ $op == pull ]]; then
  ((${#refs[@]} <= 1)) || fail "multiple pull sources"
  if (( ! ${#refs[@]} )); then
    [[ "$("$real" config --get "branch.$branch.remote" || echo origin)" == origin ]] || fail "upstream remote is not origin"
    refs=("$("$real" config --get "branch.$branch.merge" || echo "refs/heads/$branch")")
  fi
fi
wanted=()
for ref in "${refs[@]}"; do
  src=${ref%%:*}
  name=${src#+}
  name=${name#refs/heads/}
  "$real" check-ref-format "refs/heads/$name" || fail "invalid branch"
  [[ "$ref" == "$name" || "$ref" == "refs/heads/$name" || "$ref" == "+refs/heads/$name:refs/remotes/origin/$name" ]] || fail "unsupported refspec"
  wanted+=("$name")
done
"$relay" -C /workspace fetch "${flags[@]}"
for arg in "${flags[@]}"; do if [[ $arg == --dry-run ]]; then exit 0; fi; done
if ((${#wanted[@]})); then
  tips=$(remote_refs --heads "${wanted[@]/#/refs/heads/}")
fi
for name in "${wanted[@]}"; do
  tracking="refs/remotes/origin/$name"
  sha=$("$real" show-ref --verify --hash "$tracking" 2>/dev/null || :)
  grep -Fq -- $'\t'"refs/heads/$name" <<<"$tips" || fail "couldn't find remote ref refs/heads/$name"
  grep -Fxq -- "$sha"$'\t'"refs/heads/$name" <<<"$tips" || fail "origin/$name changed or was not fetched. Refresh and try again."
done
if [[ $op == pull ]]; then
  # Use Git's own reconciliation and stash rules against the just-fetched tracking ref.
  exec "$real" pull "${pull[@]}" /workspace/.git "$tracking"
fi
