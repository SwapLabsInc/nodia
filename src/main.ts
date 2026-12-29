import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { id, localHub } from './hub'
import { prepare, proxy } from './ssh'
import { credentials } from './auth'
import { onboard } from './setup'

const root = join(homedir(), '.nodia')
const usage = `nodia status [--json] | doctor | login tenki [--browser | --token-stdin] [--stop-hub] | logout tenki [--stop-hub]
nodia setup [--token-stdin] [--accept-plugin] [--prepare] [--json]
nodia create NAME | ssh NAME | pause NAME | resume NAME | destroy NAME [--expect ID]`

function quote(path: string) {
  if (/[\r\n%]/.test(path)) throw new Error('Unsupported path in SSH proxy')
  return "'" + path.replaceAll("'", "'\\''") + "'"
}

async function main([mode, arg, ...options]: string[]) {
  if (!mode || mode === '--help') return console.log(usage)
  if (mode === 'proxy') return proxy(id(arg))
  if (['status', 'setup', 'login', 'logout', 'doctor'].includes(mode)) {
    return onboard(mode, process.argv.slice(3))
  }
  if (!['create', 'pause', 'resume', 'destroy', 'ssh'].includes(mode)) throw new Error(usage)
  let expected: { boxId: string; sandboxId: string } | undefined
  if (options.length) {
    if (mode === 'create' || options.length !== 2 || options[0] !== '--expect')
      throw new Error(usage)
    const [box, sandbox, ...extra] = options[1].split('.')
    if (extra.length) throw new Error('Invalid workspace ID')
    expected = { boxId: id(box), sandboxId: id(sandbox) }
  }
  const hash = createHash('sha256').update(id(arg)).digest('hex').slice(0, 24)
  const name = 'nodia-' + hash
  const dir = join(root, name)
  const key = join(dir, 'identity')
  const state = join(dir, 'state.json')
  const prefix = [process.execPath, process.argv[1]].map(quote).join(' ')
  function target(sandboxId: string) {
    return {
      host:
        'nodia-' + createHash('sha256').update(sandboxId).digest('hex').slice(0, 24) + '.invalid',
      port: 22,
      user: 'tenki',
      identityFile: key,
      proxyCommand: `${prefix} proxy ${id(sandboxId)}`
    }
  }
  function ready(boxId: string, sandboxId: string) {
    console.log(
      JSON.stringify({
        id: boxId + '.' + sandboxId,
        directory: '/workspace',
        ssh: target(sandboxId)
      })
    )
  }
  const hub = localHub()
  if (mode === 'create') {
    credentials()
    await hub.doctor()
    mkdirSync(root, { recursive: true, mode: 0o700 })
    mkdirSync(dir, { mode: 0o700 })
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.once('SIGTERM', cancel)
    process.once('SIGINT', cancel)
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60 * 1000)])
    let jobId: string | undefined
    let boxId: string | undefined
    try {
      jobId = await hub.submit(name, signal)
      writeFileSync(state, JSON.stringify({ jobId }))
      boxId = await hub.wait(jobId, signal)
      const sandboxId = await hub.box(boxId)
      await prepare(sandboxId, key, target(sandboxId).host, signal)
      signal.throwIfAborted()
      writeFileSync(state + '.tmp', JSON.stringify({ boxId, sandboxId }))
      renameSync(state + '.tmp', state)
      return ready(boxId, sandboxId)
    } catch (error) {
      if (!jobId) console.error(`Check AgentBox for ${name} before retrying. No job ID received.`)
      else if (boxId) await hub.action(boxId, 'destroy')
      else await cancelJob(jobId)
      rmSync(dir, { recursive: true, force: true })
      throw error
    }
  }

  async function cancelJob(jobId: string) {
    const job = await hub.cancel(jobId)
    if (job.boxId && !job.boxDestroyed) await hub.action(id(job.boxId), 'destroy')
    else if (
      typeof job.status !== 'string' ||
      !['done', 'failed', 'cancelled'].includes(job.status)
    )
      throw new Error('Job still running: ' + jobId)
  }

  if (mode === 'destroy' && !existsSync(dir)) {
    if (expected && (await hub.exists(expected.boxId))) {
      throw new Error('Missing local state. Check AgentBox before destroying box ' + expected.boxId)
    }
    return
  }
  const saved = JSON.parse(readFileSync(state, 'utf8'))
  if (mode === 'destroy' && saved.jobId) {
    if (expected) throw new Error('Refusing to cancel a different provisioning job')
    await cancelJob(id(saved.jobId))
    return rmSync(dir, { recursive: true, force: true })
  }
  const boxId = id(saved.boxId)
  const sandboxId = id(saved.sandboxId)
  if (expected && (expected.boxId !== boxId || expected.sandboxId !== sandboxId))
    throw new Error('Stale workspace ID')
  if (mode === 'destroy' && !(await hub.exists(boxId)))
    return rmSync(dir, { recursive: true, force: true })
  if ((await hub.box(boxId)) !== sandboxId) throw new Error('AgentBox sandbox changed')
  if (mode === 'ssh') {
    execFileSync(
      'ssh',
      [
        '-i',
        key,
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'ProxyCommand=' + target(sandboxId).proxyCommand,
        'tenki@' + target(sandboxId).host
      ],
      { stdio: 'inherit' }
    )
    return
  }
  if (mode === 'resume') {
    await hub.action(boxId, 'resume')
    return ready(boxId, sandboxId)
  }
  if (mode === 'destroy') {
    await hub.action(boxId, 'destroy')
    return rmSync(dir, { recursive: true, force: true })
  }
  await hub.action(boxId, 'pause')
}

main(process.argv.slice(2)).catch((error) => {
  console.error('Nodia:', error.message)
  process.exitCode = 1
})
