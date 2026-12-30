import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccessRequest, AccessResult } from '../../src/access/contract'
import { connect, connectUnverified } from '../../src/access/protocol/channel'
import {
  commitmentTo,
  mailboxForCode,
  newNonce,
  readInvitation,
  verificationDigits
} from '../../src/access/protocol/pairing'
import { connectRelay } from '../../src/access/protocol/relay-client'
import type { Payloads } from '../../src/access/protocol/schema'
import { openEnvelope, verifySnapshot, type Verified } from '../../src/access/protocol/snapshot'
import { standIn } from './container-host'
import { scratch, sweep } from './guest'
import type { Actor } from './network'

const cli = process.env.NODIA_TEST_CLI!
export const defaultApp = 'https://app.example/'

// A person's computer: its own HOME, a project, and an `ssh` that reaches private pretend hosts.
export function computer(relay?: string, app = defaultApp) {
  const root = scratch()
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const hosts = join(root, 'hosts')
  for (const dir of [home, bin, hosts]) mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
# The provider's own arguments end in: -- HOST SCRIPT
while [ "$1" != -- ]; do shift; done
[ -e "${root}/offline-$2" ] && exit 255
mkdir -p "${hosts}/$2"
cd "${hosts}/$2"
HOME="${hosts}/$2" SHELL=/bin/sh NODIA_TEST_INTERVAL_MS=100 PATH="${hosts}/$2/bin:$PATH" exec /bin/sh -c "$3"
`
  )
  chmodSync(join(bin, 'ssh'), 0o755)
  // A machine over SSH needs Docker. The pretend hosts inherit this PATH and so find this one.
  standIn(bin)
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    NODIA_ACCESS_KEYS: 'file',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    ...(relay ? { NODIA_RELAY_URL: relay, NODIA_APP_URL: app } : {})
  }
  function project(name: string) {
    const dir = join(root, 'projects', name)
    mkdirSync(dir, { recursive: true })
    execFileSync(
      '/bin/sh',
      ['-c', 'git init -q . && echo hi > a && git add a && git commit -qm one'],
      { cwd: dir, env }
    )
    return dir
  }
  const transcript: string[] = []
  function nodia(
    args: string[],
    options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {}
  ) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], {
        cwd: options.cwd ?? home,
        env: { ...env, ...options.env }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => (stdout += d))
      child.stderr.on('data', (d) => (stderr += d))
      child.stdin.on('error', () => {})
      child.stdin.end(options.input ?? '')
      child.on('close', (code) => {
        transcript.push(stdout, stderr)
        resolve({ code, stdout, stderr })
      })
    })
  }
  async function rpc<M extends AccessRequest['method']>(
    request: { method: M } & Record<string, unknown>
  ): Promise<AccessResult<M>> {
    const { stdout } = await nodia(['rpc'], { input: JSON.stringify({ version: 1, ...request }) })
    const reply = JSON.parse(stdout)
    if (!reply.ok)
      throw Object.assign(new Error(reply.error.remediation), { code: reply.error.code })
    return reply.result
  }
  async function up(name: string, host: string, cwd = project(name)) {
    const r = await nodia(['up', '--name', name, '--provider', 'ssh', '--host', host, '--json'], {
      cwd
    })
    if (r.code !== 0) throw new Error(r.stderr)
    return JSON.parse(r.stdout) as { workspaceId: string; name: string }
  }
  const close = () => {
    for (const host of ['one', 'two', 'three']) sweep(join(hosts, host))
    sweep(home)
    sweep(root)
  }
  return { root, home, hosts, env, project, nodia, rpc, up, transcript, close }
}
export type Computer = ReturnType<typeof computer>

export type Paired = { owner: string; verified: Verified; view: Payloads['device'] }
// The phone's half of pairing, exactly as the app performs it.
export async function pairPhone(
  who: Actor,
  how: { link: string } | { relay: string; code: string },
  shown: (digits: string) => void,
  options: { label?: string; breakCommitment?: boolean; dropReply?: boolean } = {}
): Promise<Paired> {
  const invitation = 'link' in how ? readInvitation(how.link, defaultApp) : undefined
  const relay = invitation?.meet ?? (how as { relay: string }).relay
  const mailbox = invitation?.mailbox ?? (await mailboxForCode((how as { code: string }).code))
  const link = await connectRelay({ url: relay, identity: who.me, mailbox })
  try {
    const pipe = await link.open()
    const channel = invitation
      ? await connect(pipe, who.me, { surface: 'pairing', audience: invitation.owner })
      : await connectUnverified(pipe, who.me)
    const nonce = newNonce()
    const begun = await channel.call('pair.begin', {
      commitment: await commitmentTo(options.breakCommitment ? newNonce() : nonce),
      seal: who.seal,
      label: options.label ?? 'Test phone',
      platform: 'iOS',
      secret: invitation?.secret
    })
    shown(
      await verificationDigits({
        owner: channel.remote,
        device: who.me.key,
        seal: who.seal,
        deviceNonce: nonce,
        ownerNonce: begun.nonce
      })
    )
    const reveal = channel.call('pair.reveal', { nonce }, { timeoutMs: 60_000 })
    if (options.dropReply) {
      reveal.catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 300))
      throw new Error('dropped')
    }
    const { owner, snapshot } = await reveal
    if (owner !== channel.remote) throw new Error('Another owner answered')
    const verified = await verifySnapshot(snapshot, owner, who.me.key)
    return {
      owner,
      verified,
      view: await openEnvelope('device', verified, who.me.key, who.keys.seal)
    }
  } finally {
    link.close()
  }
}
