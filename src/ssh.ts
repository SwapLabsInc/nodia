import { LuxorSandbox, type Session } from '@tenkicloud/sandbox'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseEnv } from 'node:util'
import { id } from './hub'

export function credentials() {
  const file = join(homedir(), '.agentbox/secrets.env')
  const saved = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  for (const source of [process.env, saved]) {
    const key =
      source.LUXOR_AUTH_TOKEN ||
      source.LUXOR_API_TOKEN ||
      source.TENKI_AUTH_TOKEN ||
      source.TENKI_API_TOKEN
    if (key) return key
  }
  throw new Error('Set LUXOR_AUTH_TOKEN in ~/.agentbox/secrets.env')
}

async function withSession(sandboxId: string, run: (session: Session) => Promise<void>) {
  const client = new LuxorSandbox({ authToken: credentials() })
  try {
    const session = await client.get(id(sandboxId))
    try {
      await run(session)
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
  install -d -m 755 /run/sshd /etc/tether
  cd /etc/tether
  ssh-keygen -q -t ed25519 -N "" -f host
  printf "%s\\n" "$1" > authorized_keys
  chmod 644 authorized_keys
  cat > config <<EOF
HostKey /etc/tether/host
AuthorizedKeysFile /etc/tether/authorized_keys
UsePAM yes
AllowUsers tenki
AuthenticationMethods publickey
Subsystem sftp internal-sftp
EOF
  /usr/sbin/sshd -t -f /etc/tether/config
  cat host.pub
' tether "$1"`

export async function prepare(sandboxId: string, key: string, host: string, signal: AbortSignal) {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'tether', '-f', key])
  const pub = readFileSync(key + '.pub', 'utf8').trim()
  await withSession(sandboxId, async (session) => {
    const result = await session.exec(['sh', '-c', setup, 'tether', pub], {
      signal,
      timeoutMs: 30000
    })
    if (result.exitCode !== 0)
      throw new Error('Tenki SSH setup failed. Check /workspace, sudo and openssh-server.')
    const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: |$)/.exec(
      Buffer.from(result.stdout).toString()
    )
    if (!match) throw new Error('Invalid guest host key')
    const ssh = join(homedir(), '.ssh')
    mkdirSync(ssh, { recursive: true, mode: 0o700 })
    appendFileSync(join(ssh, 'known_hosts'), `\n${host} ssh-ed25519 ${match[1]}\n`, { mode: 0o600 })
  })
}

export async function proxy(sandboxId: string) {
  await withSession(sandboxId, async (session) => {
    const child = session.run(
      ['sudo', '-n', '/usr/sbin/sshd', '-i', '-e', '-f', '/etc/tether/config'],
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
