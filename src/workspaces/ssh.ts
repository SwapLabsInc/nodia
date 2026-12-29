import { execute, ssh, checkout, type Handle, type Provider } from './provider'
import { host } from './schema'

export function sshTarget(value?: string): Handle<'ssh'> {
  if (!host.safeParse(value).success)
    throw new Error('Pass --host with a trusted SSH alias or user@host.')
  const target = host.parse(value)
  execute(ssh(target, 'command -v git >/dev/null && command -v tar >/dev/null'))
  return { provider: 'ssh', host: target }
}

export function bareMetal(target: Handle<'ssh'>, id: string): Provider {
  const start = `set -eu
umask 077
base="$HOME/.nodia-${id}"
`
  const owned = `${start}
test -d "$base" && test ! -L "$base" || exit 41
test -f "$base/owner" && test ! -L "$base/owner" || exit 42
test "$(cat "$base/owner")" = '${id}' || exit 43
`
  return {
    seed: 'git',
    async create(_, seed) {
      execute(
        ssh(
          target.host,
          `${start}
mkdir "$base"
printf '%s' '${id}' > "$base/owner"
mkdir "$base/repo"
cd "$base/repo"
${checkout}`
        ),
        { input: seed }
      )
    },
    async command(script, tty = script === undefined) {
      return ssh(
        target.host,
        `${owned}
test ! -L "$base/repo"
cd "$base/repo"
set +eu
${script ?? 'exec "\${SHELL:-/bin/sh}" -i'}`,
        tty
      )
    },
    async destroy() {
      execute(ssh(target.host, owned + 'rm -rf "$base"'))
    }
  }
}
