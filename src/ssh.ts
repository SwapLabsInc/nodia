import { LuxorSandbox, type Session } from '@tenkicloud/sandbox'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { credentials } from './auth'
import { Fault } from './errors'
import { id } from './hub'
import { ensureGitRelay } from './git-relay'

export async function withSession<T>(sandboxId: string, run: (session: Session) => Promise<T>) {
  // Keep gateway discovery on the authenticated service, even in a project shell.
  delete process.env.LUXOR_SANDBOX_GATEWAY_URL
  delete process.env.TENKI_SANDBOX_GATEWAY_URL
  const client = new LuxorSandbox({ authToken: credentials(), baseUrl: 'https://api.luxor.ai' })
  try {
    const session = await client.get(id(sandboxId))
    try {
      if (session.id !== sandboxId) throw new Fault('stale_instance')
      return await run(session)
    } finally {
      session.release() // close() terminates the VM.
    }
  } finally {
    client.close()
  }
}

const setup = `set -eu
test "$(git -C /workspace rev-parse --show-toplevel)" = /workspace
sudo -n sh -eu -c '
  install -d -m 755 /run/sshd /etc/nodia
  cd /etc/nodia
  test -f host || ssh-keygen -q -t ed25519 -N "" -f host
  printf "%s\\n" "$1" > authorized_keys
  chmod 644 authorized_keys
  cat > config <<EOF
HostKey /etc/nodia/host
AuthorizedKeysFile /etc/nodia/authorized_keys
UsePAM yes
AllowUsers tenki
AuthenticationMethods publickey
Subsystem sftp internal-sftp
EOF
  /usr/sbin/sshd -t -f /etc/nodia/config
  cat host.pub
' nodia "$1"`

export async function prepare(session: Session, key: string, host: string, signal: AbortSignal) {
  if (!existsSync(key))
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'nodia', '-f', key])
  const pub = readFileSync(key + '.pub', 'utf8').trim()
  const result = await session.exec(['sh', '-c', setup, 'nodia', pub], {
    signal,
    timeoutMs: 30000
  })
  if (result.exitCode !== 0 || result.status !== 'SUCCEEDED')
    throw new Error('Tenki SSH setup failed. Check /workspace, sudo and openssh-server.')
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: |$)/.exec(
    Buffer.from(result.stdout).toString()
  )
  if (!match) throw new Error('Invalid guest host key')
  await ensureGitRelay(session, signal)
  const ssh = join(homedir(), '.ssh')
  mkdirSync(ssh, { recursive: true, mode: 0o700 })
  appendFileSync(join(ssh, 'known_hosts'), `\n${host} ssh-ed25519 ${match[1]}\n`, { mode: 0o600 })
}

export async function proxy(sandboxId: string) {
  await withSession(sandboxId, async (session) => {
    const child = session.run(
      ['sudo', '-n', '/usr/sbin/sshd', '-i', '-e', '-f', '/etc/nodia/config'],
      {
        stdin: Readable.toWeb(process.stdin),
        streamOnly: true
      }
    )
    const [result] = await Promise.all([
      child,
      pipeline(child.stdout, process.stdout),
      pipeline(child.stderr, process.stderr, { end: false })
    ])
    if (result.exitCode !== 0) throw new Error('Guest sshd exited unsuccessfully')
  })
}
