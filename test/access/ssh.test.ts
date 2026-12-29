import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startRelay } from '../../src/access/relay/server'
import { eventually, Phone, sweep } from './guest'
import { computer, pairPhone } from './owner-computer'
import { actor } from './network'

const sshd = ['/usr/sbin/sshd', '/usr/bin/sshd'].find(existsSync)
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolve(port))
    })
  })

test(
  'a real SSH host keeps a phone session after the client computer is gone',
  { skip: sshd ? false : 'No sshd here' },
  async (t) => {
    const relay = await startRelay({ origins: ['https://app.example'] })
    t.after(() => relay.close())
    const url = `http://127.0.0.1:${relay.port}/`
    const pc = computer(url)
    const remote = join(pc.root, 'remote-home')
    const dir = join(pc.root, 'sshd')
    mkdirSync(remote)
    mkdirSync(dir)
    const port = await freePort()
    const keygen = (name: string) =>
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, name)])
    keygen('host')
    keygen('user')
    writeFileSync(join(dir, 'authorized'), readFileSync(join(dir, 'user.pub')), { mode: 0o600 })
    // An unprivileged server of the test's own, with a private directory as the account's home.
    writeFileSync(
      join(dir, 'config'),
      `ListenAddress 127.0.0.1:${port}\nHostKey ${dir}/host\nAuthorizedKeysFile ${dir}/authorized\nPidFile none\nUsePAM no\nStrictModes no\nPasswordAuthentication no\nSetEnv HOME=${remote} SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100\n`
    )
    const server = spawn(sshd!, ['-D', '-e', '-f', join(dir, 'config')], { stdio: 'ignore' })
    t.after(() => {
      server.kill()
      sweep(remote)
      pc.close()
    })
    writeFileSync(
      join(dir, 'known'),
      `[127.0.0.1]:${port} ${readFileSync(join(dir, 'host.pub'), 'utf8')}`
    )
    writeFileSync(
      join(dir, 'client'),
      `Host devbox\n  HostName 127.0.0.1\n  Port ${port}\n  User ${userInfo().username}\n  IdentityFile ${dir}/user\n  IdentitiesOnly yes\n  UserKnownHostsFile ${dir}/known\n`
    )
    // The real client, only pointed at the configuration above.
    writeFileSync(
      join(pc.root, 'bin', 'ssh'),
      `#!/bin/sh\nexec /usr/bin/ssh -F "${dir}/client" "$@"\n`
    )
    chmodSync(join(pc.root, 'bin', 'ssh'), 0o755)

    const { workspaceId } = await eventually(() => pc.up('shop', 'devbox', pc.project('shop')))
    const phone = await actor()
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(phone, invited, digits.resolve)
    pairing.catch(digits.reject)
    const verification = await digits.promise
    await pc.rpc({
      method: 'access.pair.approve',
      invitation: invited.invitation,
      verification,
      scopes: ['inventory', 'attach'],
      acceptShellAccess: true
    })
    const { view } = await pairing
    await pc.rpc({ method: 'access.sync' })
    const { rows, replication } = await pc.rpc({ method: 'access.list' })
    assert.deepEqual([replication.acknowledged, replication.independentCopy], [1, true])

    // The only way back to the machine for the owner is gone. The runtime dialled out by itself.
    server.kill()
    await new Promise((resolve) => server.once('exit', resolve))
    const p = await new Phone(phone).connect({ url, ticket: view.routes[0].ticket }, rows[0].node!)
    t.after(() => p.close())
    const shell = await p.channel.call('terminal.create', { kind: 'shell', cols: 80, rows: 24 })
    await p.attach(shell)
    await p.write(shell, 'echo "in $(pwd)"\n')
    await p.sees(new RegExp(`in ${remote}/\\.nodia-${workspaceId}/repo`))

    // The host is off for the computer too. It says so and forgets nothing.
    const after = await pc.rpc({ method: 'access.sync' })
    assert.equal(after.replication.pending, 0)
    assert.equal((await pc.rpc({ method: 'access.list' })).rows.length, 1)

    // Somebody else's directory in the same place is not touched, even by `access disable`.
    const again = spawn(sshd!, ['-D', '-e', '-f', join(dir, 'config')], { stdio: 'ignore' })
    t.after(() => again.kill())
    writeFileSync(join(remote, `.nodia-${workspaceId}`, 'owner'), 'someone-else')
    const { removed, pending } = await eventually(() =>
      pc.rpc({ method: 'access.disable', confirm: true })
    )
    assert.deepEqual([removed, pending], [[], [workspaceId]])
    assert.ok(readdirSync(join(remote, '.nodia-runtime')).includes(workspaceId))
    // Revocation did not need that connection: the runtime heard it through the relay.
    await p.channel.closed
  }
)
