import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { FakeCloud } from '../../src/access/authority/fake'

// Run as its own process: a provider that outlives everything the test kills. Pausing a machine
// freezes the real processes of its workspace, the way a paused VM keeps its memory.
if (process.argv[2] === 'fake-cloud') {
  const { machines } = JSON.parse(process.argv[3]) as {
    machines: { instance: string; home: string; state: 'running' | 'paused'; deadline?: number }[]
  }
  const cloud = new FakeCloud()
  const signal = (home: string, name: string) =>
    spawn('/bin/sh', [
      '-c',
      `for p in $(grep -lzx "HOME=${home}" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do kill -${name} $p 2>/dev/null; done; true`
    ])
  const homes = new Map(machines.map((m) => [m.instance, m.home]))
  cloud.onchange = (instance, state) => {
    const home = homes.get(instance)!
    if (state !== 'running') return void signal(home, 'STOP')
    signal(home, 'CONT')
    // `script` stops itself when it learns that its child was stopped by a signal. A real pause sends
    // none, so this only undoes what the imitation caused.
    for (const ms of [200, 600]) setTimeout(() => signal(home, 'CONT'), ms)
  }
  for (const { instance, state, deadline } of machines) cloud.add(instance, { state, deadline })
  setInterval(() => cloud.enforce(), 50)
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    if (body.inspect)
      return response.end(
        JSON.stringify({
          calls: cloud.calls,
          machine: cloud.machine(body.inspect),
          ranMs: cloud.ranMs(body.inspect)
        })
      )
    if (body.trouble) {
      cloud.trouble = body.trouble
      return response.end('{}')
    }
    try {
      response.end(JSON.stringify({ reading: await cloud.call(body.call, body.instance, body.at) }))
    } catch {
      response.writeHead(500).end()
    }
  })
  server.listen(0, '127.0.0.1', () => console.log((server.address() as AddressInfo).port))
}
