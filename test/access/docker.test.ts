import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { eventually, Phone } from './guest'
import { computer, pairPhone } from './owner-computer'
import { actor } from './network'

// Set NODIA_TEST_DOCKER to the command that reaches an engine, such as "docker" or "sudo -n docker".
const engine = process.env.NODIA_TEST_DOCKER?.split(' ')
const skip = engine ? false : 'Set NODIA_TEST_DOCKER to run against a real engine'
const docker = (...args: string[]) =>
  execFileSync(engine![0], [...engine!.slice(1), ...args], { encoding: 'utf8' }).trim()

test(
  'a phone keeps working in a real container after the computer that made it is gone',
  { skip },
  async (t) => {
    const pc = computer()
    // Undone in reverse, so that what a step needs is still there when it is undone.
    const undo: (() => unknown)[] = [() => pc.close()]
    t.after(async () => {
      for (const step of undo.reverse()) await step()
    })
    const tls = join(pc.root, 'tls')
    mkdirSync(tls)
    const subnet = docker(
      'network',
      'inspect',
      'bridge',
      '--format',
      '{{(index .IPAM.Config 0).Gateway}}'
    ).replace(/\d+$/, '')
    const names = Array.from({ length: 40 }, (_, i) => `IP:${subnet}${i + 2}`).join()
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
        '-subj',
        '/CN=nodia-test',
        '-addext',
        'subjectAltName=' + names,
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem'
      ],
      { cwd: tls, stdio: 'ignore' }
    )
    copyFileSync(process.env.NODIA_TEST_RELAY!, join(tls, 'relay.cjs'))
    // Ends TLS in front of the relay, as an operator's proxy would.
    writeFileSync(
      join(tls, 'front.cjs'),
      `const { createServer } = require('node:tls'), { connect } = require('node:net'), { readFileSync } = require('node:fs')
createServer({ key: readFileSync('/relay/key.pem'), cert: readFileSync('/relay/cert.pem') }, (a) => {
  const b = connect(8790, '127.0.0.1')
  a.pipe(b).pipe(a)
  a.on('error', () => b.destroy())
  b.on('error', () => a.destroy())
}).listen(8443)\n`
    )
    // The test's own image: Node, Git and trust for the certificate above. Removed at the end.
    const image = 'nodia-access-test:' + process.pid
    writeFileSync(
      join(tls, 'Dockerfile'),
      'FROM node:24-bookworm-slim\nRUN apt-get update -qq && apt-get install -qqy --no-install-recommends git >/dev/null\nCOPY . /relay\nENV NODE_EXTRA_CA_CERTS=/relay/cert.pem\nWORKDIR /workspace\n'
    )
    docker('build', '-q', '-t', image, tls)
    undo.push(() => spawnSync(engine![0], [...engine!.slice(1), 'image', 'rm', '-f', image]))
    const relay = docker(
      'run',
      '-d',
      '--init',
      '--label',
      'io.swaplabs.nodia.test=relay',
      image,
      'sh',
      '-c',
      'node /relay/front.cjs & exec node /relay/relay.cjs --url https://$(hostname -i):8443/ --origin https://app.example'
    )
    undo.push(() => spawnSync(engine![0], [...engine!.slice(1), 'rm', '-f', relay]))
    const url = `https://${docker('inspect', relay, '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')}:8443/`

    const shim = join(pc.root, 'bin', 'docker')
    writeFileSync(shim, `#!/bin/sh\nexec ${process.env.NODIA_TEST_DOCKER} "$@"\n`)
    chmodSync(shim, 0o755)

    const cwd = pc.project('shop')
    writeFileSync(join(cwd, 'nodia.yaml'), `version: 1\nworkspace:\n  image: ${image}\n`)
    // The runner holds output back until the end, which is no help when a step hangs.
    const step = (name: string) =>
      appendFileSync(
        process.env.NODIA_TEST_LOG ?? '/dev/null',
        `${name} at ${Math.round(performance.now() / 1000)} s\n`
      )
    const env = {
      NODIA_RELAY_URL: url,
      NODIA_APP_URL: 'https://app.example/',
      NODE_EXTRA_CA_CERTS: join(tls, 'cert.pem'),
      DOCKER_HOST: 'unix:///var/run/docker.sock'
    }
    Object.assign(pc.env, env)
    const up = await pc.nodia(['up', '--name', 'shop', '--trust', '--json'], { cwd })
    undo.push(() => pc.nodia(['destroy', '--name', 'shop', '--confirm']))
    assert.equal(up.code, 0, up.stderr)
    const { workspaceId } = JSON.parse(up.stdout)
    const label = `label=io.swaplabs.nodia.workspace=${workspaceId}`
    const container = docker('ps', '-q', '--no-trunc', '--filter', label)
    assert.match(container, /^[a-f0-9]{64}$/)

    step('container created')
    // This test process plays the phone, so it needs to trust the same certificate.
    const { setDefaultCACertificates, getCACertificates } = await import('node:tls')
    setDefaultCACertificates([
      ...getCACertificates('default'),
      readFileSync(join(tls, 'cert.pem'), 'utf8')
    ])
    const phone = await actor()
    const invited = await pc.rpc({ method: 'access.pair.start', include: 'all' })
    const digits = Promise.withResolvers<string>()
    const pairing = pairPhone(phone, invited, digits.resolve)
    pairing.catch(digits.reject)
    await pc.rpc({
      method: 'access.pair.approve',
      invitation: invited.invitation,
      verification: await digits.promise,
      scopes: ['inventory', 'attach'],
      acceptShellAccess: true
    })
    step('approved')
    const paired = await pairing
    step('phone has the directory')
    await pc.rpc({ method: 'access.sync' })
    const listed = await pc.rpc({ method: 'access.list' })
    assert.deepEqual(
      listed.enrollment.map((e) => [e.state, e.reason]),
      [['enrolled', undefined]]
    )
    assert.equal(listed.replication.acknowledged, 1)
    // It runs on this very computer, so the phone must not be told otherwise.
    assert.equal(listed.replication.independentCopy, false)
    assert.match(listed.rows[0].note!, /only while that computer is on/)

    step('paired and enrolled')
    const [row] = listed.rows
    const target = {
      workspace: row.workspace,
      incarnation: row.incarnation,
      generation: row.generation
    }
    const open = async () => {
      const p = new Phone(phone)
      undo.push(() => p.close())
      return eventually(
        () => p.connect({ url, ticket: paired.view.routes[0].ticket }, row.node!, target),
        40_000
      )
    }
    // No Nodia process is left on the computer. What keeps running is inside the container.
    await eventually(() => spawnSync('pgrep', ['-f', `HOME=${pc.home}`]).status !== 0)
    const first = await open()
    const shell = await first.channel.call('terminal.create', { kind: 'shell', cols: 90, rows: 30 })
    await first.attach(shell)
    await first.write(shell, 'echo "me=$$ $(hostname) $(stty size) $(ls /workspace)"\n')
    const [, pid] = await first.sees(new RegExp(`me=(\\d+) ${container.slice(0, 12)} 30 90 a`))
    first.close()

    step('shell used')
    // Frozen for longer than the runtime tolerates, like a paused machine with its memory kept.
    docker('pause', container)
    await new Promise((resolve) => setTimeout(resolve, 23_000))
    docker('unpause', container)
    const second = await open()
    await second.attach(shell, first.cursor)
    await second.write(shell, 'echo "still=$$"\n')
    assert.equal((await second.sees(/still=(\d+)/))[1], pid)
    second.close()

    step('back after a freeze')
    // A restart ends every program. That is reported as cut off, and nothing pretends to continue it.
    docker('stop', '-t', '1', container)
    await pc.nodia(['resume', '--name', 'shop'])
    await pc.rpc({ method: 'access.sync' })
    const third = await open()
    step('back after a restart')
    const after = await third.channel.call('terminal.list', {})
    assert.deepEqual(
      after.map((i) => [i.life, i.state]),
      [[shell.life, 'lost']]
    )

    step('listed')
    const usage = docker(
      'exec',
      container,
      'sh',
      '-c',
      'for p in /proc/[0-9]*; do c=$(tr "\\0" " " < $p/cmdline 2>/dev/null); case "$c" in *runtime.cjs*daemon*) case "$c" in node*|/usr*) grep VmRSS $p/status; cat $p/stat | cut -d" " -f14,15;; esac;; esac; done'
    )
    t.diagnostic('daemon in the container: ' + usage.replace(/\s+/g, ' '))
  }
)
