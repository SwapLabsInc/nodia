import {
  capture,
  location,
  points,
  readCatalog,
  restoreGuest,
  restoreName,
  saveCatalog,
  verifyPoint,
  type Point
} from './checkpoints'
import { installLogin } from './login'
import { inspectGit, destroyChecked, authStatus } from './guest'
import { SessionNotFoundError } from '@tenkicloud/sandbox'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { id, isNodiaName, localHub } from './hub'
import {
  arm,
  exclusive,
  letGo,
  readLabel,
  readLease,
  resources,
  saveLabel,
  saveState,
  stopping
} from './policy'
import { fleet, launched } from './fleet'
import { ensureGitRelay } from './git-relay'
import { prepare, proxy, withSession } from './ssh'
import { report } from './launch'
import { cache, maintain, schedule } from './seeds'
import { candidate, readChoice, type Launch } from './acceleration'
import { checkRemote, hasSeedProfile } from './seed-plan'
import { hubState, ensureRuntime, snapshotId } from './runtime'
import { credentials } from './auth'
import { onboard } from './setup'
import { machineName, workspaceId, quote } from './identity'
import { Fault } from './errors'
import { rpc, type WorkspaceCommand } from './rpc'
import { awayFor, awayMs, powerCli, powerUsage } from './power'
import { checkpointCli, checkpointUsage } from './checkpoint-cli'
import { recipe } from './orca-recipe'

import { accessCli, accessUsage } from './access/owner'
import { takeBack } from './access/owner/authority'
import { cli, standalone, usage as standaloneUsage } from './workspaces/cli'

const root = join(homedir(), '.nodia')
// How long a VM that was started can take to show at the hub and the provider. Until then a look
// that finds nothing has not found out anything.
const settleMs = 5 * 60_000
const minutes = (ms: number) => (ms > 60_000 ? Math.ceil(ms / 60_000) + ' minutes' : 'a minute')
const usage = `${standaloneUsage}

Phone access
${accessUsage}

Luxor and integration commands
nodia rpc (one v1 request on stdin)
nodia status [--json] | doctor | login tenki [--browser | --token-stdin] [--stop-hub] | logout tenki [--stop-hub]
nodia setup [--token-stdin] [--accept-plugin] [--prepare] [--json]
nodia cache status | prepare --accept-charges [--dependencies] | remove
nodia cache enable-cloud --accept-proxy | disable-cloud
nodia create NAME [--size small|medium|large]
nodia ssh NAME | pause NAME | resume NAME | destroy NAME [--expect ID]
nodia fleet [--stdin] | attach MACHINE --expect ID
${powerUsage}
${checkpointUsage}`

async function main([mode, arg, ...options]: string[]) {
  // Orca runs this file with no arguments as the recipe of a VM. Nobody else sets that variable.
  if (!mode && process.env.ORCA_VM_MODE) return recipe()
  if (!mode || mode === '--help') return console.log(usage)
  if (standalone(mode, arg, options[0])) return cli(mode, process.argv.slice(3))
  if (['pair', 'devices', 'access', 'agent'].includes(mode))
    return accessCli(mode, process.argv.slice(3))
  if (mode === 'away') return powerCli(process.argv.slice(3))
  if (mode === 'checkpoint') return checkpointCli(process.argv.slice(3), workspace)
  if (mode === 'maintain-cache') return maintain(arg, options[0])
  if (mode === 'cache') return cache(process.argv.slice(3))
  if (mode === 'rpc') return rpc(workspace, arg !== undefined)
  if (mode === 'fleet') {
    if (options.length || (arg && arg !== '--stdin')) throw new Error(usage)
    return fleet(arg === '--stdin')
  }
  if (mode === 'proxy') return proxy(id(arg))
  if (['status', 'setup', 'login', 'logout', 'doctor'].includes(mode)) {
    return onboard(mode, process.argv.slice(3))
  }
  if (!['create', 'pause', 'resume', 'destroy', 'ssh', 'attach'].includes(mode))
    throw new Error(usage)
  let expected: { boxId: string; sandboxId: string } | undefined
  let size = resources()
  if (mode === 'create' && options.length) {
    if (options.length !== 2 || options[0] !== '--size') throw new Error(usage)
    size = resources(options[1])
  } else if (options.length) {
    if (mode === 'create' || options.length !== 2 || options[0] !== '--expect')
      throw new Error(usage)
    const [box, sandbox, ...extra] = options[1].split('.')
    if (extra.length) throw new Error('Invalid workspace ID')
    expected = { boxId: id(box), sandboxId: id(sandbox) }
  }
  const name = mode === 'attach' ? arg : machineName(arg)
  if (!isNodiaName(name) || (mode === 'attach' && !expected)) throw new Error(usage)
  const result = await workspace({ mode, name, expected, size })
  if (result) console.log(JSON.stringify(result))
}

async function workspace(input: WorkspaceCommand) {
  const logical = input.name
  if (input.mode === 'attach') return instance(input, logical)
  mkdirSync(join(root, 'continuity'), { recursive: true, mode: 0o700 })
  async function route() {
    const data = readCatalog(logical)
    const name = data.current
    const owner = join(root, name, 'logical')
    if (
      (existsSync(owner) && readFileSync(owner, 'utf8') !== logical) ||
      (name !== logical && existsSync(join(root, name)) && !existsSync(owner))
    )
      throw new Fault('stale_instance')
    if (input.mode === 'checkpoint.list' || input.mode === 'checkpoint.remove')
      return points(localHub(), logical, input.ref)
    if (input.mode === 'restore') {
      const { ref, operationId, expected } = input
      if (!ref || !operationId || !expected) throw new Fault('invalid_request')
      const p = data.points.find((p) => p.ref === ref)
      const old = expected.boxId + '.' + expected.sandboxId
      const candidate = restoreName(logical, ref, operationId)
      if (data.current === candidate && data.previous === old && data.replacement) {
        const [boxId, sandboxId] = data.replacement.split('.')
        return instance({ mode: 'connect', name, expected: { boxId, sandboxId } }, logical)
      }
      if (!p) throw new Fault('checkpoint')
      const hub = localHub()
      const dir = join(root, name)
      return exclusive(dir, async () => {
        await takeBack(old)
        if (existsSync(dir)) {
          readLease(dir, expected.boxId, expected.sandboxId)
          const current = await hub.details(expected.boxId)
          if (
            current.sandboxId !== expected.sandboxId ||
            current.projectRoot !== p.project ||
            current.name !== name
          )
            throw new Fault('stale_instance')
          if (!(await withSession(expected.sandboxId, async (s) => s.state === 'PAUSED')))
            throw new Fault('pause_first')
        } else if (p.instance !== old || p.source !== name || (await hub.exists(expected.boxId))) {
          throw new Fault('stale_instance')
        }
        await verifyPoint(hub, p)
        // The new machine is the same workspace, and is called what the old one was.
        const label = readLabel(dir)
        const result = await instance(
          { mode: 'create', name: candidate, size: input.size, expected, label },
          logical,
          p
        )
        if (!result || !('instanceId' in result)) throw new Fault('checkpoint')
        // A provider-side resume during provisioning leaves the candidate unattached.
        if (existsSync(dir)) {
          readLease(dir, expected.boxId, expected.sandboxId)
          if (
            (await hub.box(expected.boxId)) !== expected.sandboxId ||
            !(await withSession(expected.sandboxId, async (s) => s.state === 'PAUSED'))
          )
            throw new Fault('pending')
        }
        saveCatalog(logical, {
          ...data,
          current: candidate,
          previous: old,
          replacement: result.instanceId
        })
        return result
      })
    }
    return instance({ ...input, name }, logical)
  }
  if (input.mode === 'ssh')
    return instance({ ...input, name: readCatalog(logical).current }, logical)
  return exclusive(location(logical), route)
}

async function instance(
  {
    mode,
    name,
    expected,
    size,
    operationId,
    borrowCredentials,
    login,
    agent,
    trustedRepository,
    awayMs: approved,
    label
  }: WorkspaceCommand,
  logical: string,
  restore?: Point
) {
  const dir = join(root, name)
  const operation = join(dir, 'create-operation')
  const key = join(dir, 'identity')
  const state = join(dir, 'state.json')
  const prefix = [process.execPath, process.argv[1]]
    .map((path) => {
      if (path.includes('%')) throw new Error('Unsupported path in SSH proxy')
      return quote(path)
    })
    .join(' ')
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
    return {
      workspaceId: workspaceId(logical),
      id: boxId + '.' + sandboxId,
      instanceId: boxId + '.' + sandboxId,
      directory: '/workspace',
      ssh: target(sandboxId)
    }
  }
  const hub = localHub()
  if (mode === 'create' || mode === 'destroy') mkdirSync(root, { recursive: true, mode: 0o700 })
  if (mode === 'create') {
    return exclusive(dir, async () => {
      if (existsSync(dir)) {
        const again = 'then run the same command again.'
        const sentAt = unsettledSince()
        if (sentAt === undefined)
          throw new Fault(
            'pending',
            restore
              ? `An earlier attempt left ${name} behind. nodia fleet lists it. Destroy it, ${again}`
              : 'Workspace already exists. Check its inventory.'
          )
        await settle(sentAt, `Destroy it in AgentBox, ${again}`)
        rmSync(dir, { recursive: true, force: true })
      }
      credentials()
      // Known before anything is started. A VM that cannot be bounded must not come to exist. A
      // running time that was approved with the plan is the one to use: the setting may have
      // changed since, and nobody was shown what it says now.
      const away = approved ?? awayMs()
      checkRemote(restore?.project ?? process.cwd())
      await hub.doctor()
      const abort = new AbortController()
      // The first signal cancels, and what follows is the cancelling: taking back a job, or a VM
      // that was started all the same. Whoever stops a whole group of processes reaches this one
      // more than once, and a later signal must not cut that short, so it is ignored.
      // The cancelling can wait for a provider that keeps a connection open and says nothing,
      // and nobody signals again. This process would then keep the machine's lock for ever, and
      // nothing else could remove what it left. So after a while it ends by itself: the record
      // says what was begun, and whoever destroys the workspace next takes that back.
      const cancel = () => {
        if (abort.signal.aborted) return
        abort.abort()
        setTimeout(() => {
          letGo()
          const end = () => process.exit(1)
          // Whoever started this may be gone, and with them the other end of this pipe.
          process.stderr.once('error', end)
          process.stderr.write(
            'Nodia: Stopping took too long, and what was started may still be there. ' +
              (restore
                ? 'nodia fleet lists it. Destroy it there.\n'
                : 'Destroy the workspace to remove it.\n'),
            end
          )
        }, stopping.limitMs).unref()
      }
      process.on('SIGTERM', cancel)
      process.on('SIGINT', cancel)
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10 * 60 * 1000)])
      let fast: Launch | 1 | undefined
      if (!restore) {
        try {
          const choice = readChoice()
          const launch = choice
            ? candidate(process.cwd(), snapshotId(), trustedRepository === true)
            : hasSeedProfile(process.cwd())
              ? 1
              : undefined
          if (launch && (await hubState()) === 'managed') {
            ensureRuntime()
            fast = launch
          }
        } catch {
          report('Using standard repository transfer')
        }
      }
      const projectId = await hub.project(signal, restore?.project)
      signal.throwIfAborted()
      mkdirSync(dir, { mode: 0o700 })
      if (fast) writeFileSync(join(dir, 'seed-enabled'), JSON.stringify(fast), { mode: 0o600 })
      if (logical !== name)
        writeFileSync(join(dir, 'logical'), logical, { mode: 0o600, flag: 'wx' })
      if (label) saveLabel(dir, label)
      const pendingAt = Date.now()
      if (operationId) writeFileSync(operation, operationId, { mode: 0o600, flag: 'wx' })
      saveState(dir, { pendingAt })
      let jobId: string | undefined
      let boxId: string | undefined
      let verifiedSandbox: string | undefined
      try {
        jobId = await hub.submit(projectId, name, signal, size ?? resources(), {
          snapshot: restore?.ref,
          borrowCredentials
        })
        saveState(dir, { jobId, pendingAt })
        boxId = await hub.wait(jobId, signal)
        const current = await hub.details(boxId)
        const sandboxId = current.sandboxId
        if (
          current.name !== name ||
          (restore &&
            (current.projectRoot !== restore.project ||
              restore.instance.split('.')[0] === boxId ||
              restore.instance.split('.')[1] === sandboxId)) ||
          (expected && (expected.boxId === boxId || expected.sandboxId === sandboxId))
        )
          throw new Fault('stale_instance')
        verifiedSandbox = sandboxId
        if (restore) await restoreGuest(sandboxId, restore)
        if (!restore && operationId) report('Connecting to the workspace over SSH')
        let accessScope: string | undefined
        const lease = await withSession(sandboxId, async (session) => {
          if (session.workspaceId)
            accessScope = createHash('sha256').update(session.workspaceId).digest('hex')
          if (
            fast &&
            fast !== 1 &&
            (session.workspaceId !== fast.workspace || session.networkMode === 'RESTRICTED')
          )
            fast = undefined
          const [ssh, armed] = await Promise.allSettled([
            prepare(session, key, target(sandboxId).host, signal),
            arm(session, id(boxId), away)
          ])
          if (ssh.status === 'rejected') throw ssh.reason
          if (armed.status === 'rejected') throw armed.reason
          return armed.value
        })
        signal.throwIfAborted()
        saveState(dir, lease)
        if (fast && fast !== 1) schedule(name, fast, sandboxId)
        return { ...ready(boxId, sandboxId), accessScope }
      } catch (error) {
        if (!jobId) {
          // A hub that answered "no" has started nothing, so nothing is left to look for. Its
          // answer is recognised by the words that `localHub` gives a 4xx reply.
          if (
            error instanceof Fault &&
            error.code === 'hub' &&
            / HTTP 4\d\d\./.test(error.message)
          ) {
            rmSync(dir, { recursive: true, force: true })
            throw new Fault(
              'hub',
              error.message + ' Nothing was started, so the same command can be run again.'
            )
          }
          throw new Fault(
            'pending',
            `It is not known whether a VM named ${name} was started. Run the same command ` +
              `again in ${minutes(settleMs)}: it looks for that VM before it starts another.`
          )
        } else if (boxId) {
          if (!verifiedSandbox || (await hub.box(boxId)) !== verifiedSandbox)
            throw new Fault('stale_instance')
          await hub.action(boxId, 'destroy')
        } else await cancelJob(jobId)
        rmSync(dir, { recursive: true, force: true })
        throw error
      }
    })
  }

  // When a submission was sent whose outcome nobody learned. Its record has no job and no box,
  // only that time.
  function unsettledSince(): number | undefined {
    try {
      const saved = JSON.parse(readFileSync(state, 'utf8'))
      if (Number.isFinite(saved.pendingAt) && !saved.jobId && !saved.boxId && !saved.sandboxId)
        return saved.pendingAt
    } catch {
      // Not such a record.
    }
  }

  // Nobody learned whether that submission started a VM. Look for it before its record is taken
  // away, and not before it had the time to show. A time that lies ahead is no time to wait for.
  async function settle(sentAt: number, found: string) {
    const wait = sentAt + settleMs - Date.now()
    if (wait > 0 && wait <= settleMs)
      throw new Fault(
        'pending',
        `It is not known yet whether an earlier attempt started a VM named ${name}. One ` +
          'that was started can take a while to show. ' +
          `Run the same command again in ${minutes(wait)}.`
      )
    const there = await launched(name).catch(() => undefined)
    if (there)
      throw new Fault(
        'pending',
        `An earlier attempt started a VM named ${name} and never attached it. ${found}`
      )
    if (there === undefined)
      throw new Fault(
        'pending',
        `It is still not known whether an earlier attempt started a VM named ${name}: ` +
          'AgentBox or the provider did not answer. Run the same command again when they do.'
      )
  }

  async function cancelJob(jobId: string) {
    const job = await hub.cancel(jobId)
    if (job.id !== jobId) throw new Fault('stale_instance')
    if (job.boxId && !job.boxDestroyed) {
      if (job.status !== 'done') throw new Fault('pending')
      const box = id(job.boxId)
      const current = await hub.details(box)
      if (current.name !== name) throw new Fault('stale_instance')
      await destroyChecked(hub, box, current.sandboxId)
    } else if (
      typeof job.status !== 'string' ||
      !['done', 'failed', 'cancelled'].includes(job.status)
    )
      throw new Error('Job still running: ' + jobId)
  }

  async function act() {
    if (mode === 'destroy' && !existsSync(dir)) {
      if (expected && (await hub.exists(expected.boxId))) {
        throw new Error(
          'Missing local state. Check AgentBox before destroying box ' + expected.boxId
        )
      }
      return
    }
    if (
      mode === 'destroy' &&
      operationId &&
      (!existsSync(operation) || readFileSync(operation, 'utf8') !== operationId)
    )
      throw new Fault('stale_instance')
    const sentAt = unsettledSince()
    if (mode === 'destroy' && !expected && sentAt !== undefined) {
      await settle(sentAt, 'Destroy it in AgentBox, then destroy the workspace again.')
      return rmSync(dir, { recursive: true, force: true })
    }
    const saved = JSON.parse(readFileSync(state, 'utf8'))
    if (saved.pendingAt && !saved.jobId)
      throw new Fault(
        'pending',
        `No job ID received. Check AgentBox and Luxor for ${name} before removing its local record.`
      )
    if (mode === 'destroy' && saved.jobId) {
      if (expected) throw new Error('Refusing to cancel a different provisioning job')
      await cancelJob(id(saved.jobId))
      return rmSync(dir, { recursive: true, force: true })
    }
    const boxId = id(saved.boxId)
    const sandboxId = id(saved.sandboxId)
    if (expected && (expected.boxId !== boxId || expected.sandboxId !== sandboxId))
      throw new Fault('stale_instance', 'Stale workspace ID')
    if (mode === 'destroy' && !(await hub.exists(boxId))) {
      try {
        const gone = await withSession(sandboxId, async (session) => session.state === 'TERMINATED')
        if (!gone)
          throw new Error('AgentBox lost this VM. Check Luxor before removing local state.')
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error
      }
      return rmSync(dir, { recursive: true, force: true })
    }
    if (['pause', 'resume', 'destroy', 'checkpoint.create'].includes(mode))
      await takeBack(boxId + '.' + sandboxId, mode === 'resume')
    if ((await hub.box(boxId)) !== sandboxId)
      throw new Fault('stale_instance', 'AgentBox sandbox changed')
    if (mode === 'checkpoint.create') return capture(hub, logical, name, boxId, sandboxId)
    if (mode === 'review') {
      const running = await withSession(sandboxId, async (s) => s.state === 'RUNNING')
      const history = await points(hub, logical)
      if (!running) return { ...history, running: false }
      const git = await inspectGit(sandboxId).catch(() => null)
      const credentials = await authStatus(hub, sandboxId)
      return { ...history, running: true, git, credentials }
    }
    if (mode === 'inspect') return inspectGit(sandboxId)
    if (mode === 'credentials.install') {
      if (!login || !expected) throw new Fault('invalid_request')
      return withSession(sandboxId, (session) => installLogin(session, login))
    }
    if (mode === 'credentials.renew') await hub.renew(boxId, sandboxId, agent!)
    if (mode === 'credentials.status' || mode === 'credentials.renew')
      return authStatus(hub, sandboxId)
    if (mode === 'connect') return ready(boxId, sandboxId)
    if (mode === 'ssh' || mode === 'attach') {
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
      // A workspace may have been renamed, or made before names were kept.
      if (label && label !== readLabel(dir)) saveLabel(dir, label)
      const old = readLease(dir, boxId, sandboxId)
      const away = awayFor(boxId + '.' + sandboxId)
      const paused = await withSession(sandboxId, async (session) => session.state === 'PAUSED')
      if (paused) await hub.action(boxId, 'resume')
      try {
        const lease = await withSession(sandboxId, async (session) => {
          await ensureGitRelay(session)
          return arm(session, boxId, away, paused ? undefined : old, 'resume')
        })
        saveState(dir, lease)
      } catch (error) {
        if (paused) await hub.action(boxId, 'pause')
        throw error
      }
      return ready(boxId, sandboxId)
    }
    if (mode === 'destroy') {
      await destroyChecked(hub, boxId, sandboxId)
      return rmSync(dir, { recursive: true, force: true })
    }
    if (mode !== 'pause') throw new Fault('invalid_request')
    await hub.action(boxId, 'pause')
  }
  if (mode === 'ssh' || mode === 'attach') return act()
  return exclusive(dir, act)
}

export { createClient, nodeClient, NodiaError } from './sdk'

// The whole command line, so that a test can run it against a stand-in for the provider.
export async function nodia(argv: string[]) {
  await main(argv).catch((error) => {
    console.error('Nodia:', error.message)
    process.exitCode = 1
  })
}

if (typeof module === 'object' && require.main === module) void nodia(process.argv.slice(2))
