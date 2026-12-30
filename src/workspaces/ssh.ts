import { dockerTarget, there } from './docker'
import { execute, ssh, type Handle, type Provider } from './provider'
import { host } from './schema'

export function sshTarget(value?: string): Handle<'ssh'> {
  if (!host.safeParse(value).success)
    throw new Error('Pass --host with a trusted SSH alias or user@host.')
  const target = host.parse(value)
  return { provider: 'ssh', host: target, ...dockerTarget(there(target)) }
}

// A workspace from before SSH machines ran containers: a private directory of the remote account.
export function bareMetal(target: Handle<'ssh'>, id: string): Provider {
  const owned = `set -eu
umask 077
base="$HOME/.nodia-${id}"
test -d "$base" && test ! -L "$base" || exit 41
test -f "$base/owner" && test ! -L "$base/owner" || exit 42
test "$(cat "$base/owner")" = '${id}' || exit 43
`
  return {
    seed: 'git',
    async create() {
      throw new Error('Workspaces on SSH machines run in containers. Run nodia up for a new one.')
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
