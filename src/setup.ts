import { planLaunch, prepareAndVerify, registryStatus } from './launch'
import { failure, Fault } from './errors'
import { defaultSize, sizes, policy } from './policy'
import { homedir } from 'node:os'
import { LuxorSandbox, SnapshotNotFoundError, UnauthorizedError } from '@tenkicloud/sandbox'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { agentHome, promptKey, readCredential, removeCredential, saveCredential } from './auth'
import { localHub } from './hub'
import { browserKey, browserLogin } from './luxor'
import { hubState, ensureRuntime, snapshotId, startHub, stopManagedHub } from './runtime'
import { forgetWorkspace } from './settings'

type Account = ReturnType<typeof readCredential>

async function verify(
  key?: string
): Promise<{ tenki: string; image: string; reauthRequired?: boolean }> {
  if (!key) return { tenki: 'missing', image: 'unchecked' }
  let client: LuxorSandbox | undefined
  const deadline = setTimeout(() => client?.close(), 12000)
  try {
    client = new LuxorSandbox({ authToken: key, baseUrl: 'https://api.luxor.ai' })
    await client.getUsage()
    try {
      const id = snapshotId()
      if (!id) return { tenki: 'verified', image: 'missing' }
      const registry = await registryStatus(client, id)
      if (registry) return { tenki: 'verified', image: registry }
      const snapshot = await client.getSnapshot(id)
      const ready =
        snapshot.state === 'READY' &&
        (!snapshot.expiresAt || snapshot.expiresAt.getTime() > Date.now())
      if (['DELETED', 'FAILED'].includes(snapshot.state))
        return { tenki: 'verified', image: 'missing' }
      return { tenki: 'verified', image: ready ? 'ready' : 'unavailable' }
    } catch (error) {
      if (error instanceof SnapshotNotFoundError) return { tenki: 'verified', image: 'missing' }
      return { tenki: 'verified', image: 'unavailable' }
    }
  } catch (error) {
    return {
      tenki: 'unverified',
      image: 'unchecked',
      reauthRequired: error instanceof UnauthorizedError
    }
  } finally {
    clearTimeout(deadline)
    client?.close()
  }
}

function backup(name: string) {
  const file = statSync(join(agentHome, name + '-credentials.json'), { throwIfNoEntry: false })
  return Boolean(file?.isFile() && file.size)
}

export function capabilities() {
  return {
    provider: 'luxor',
    name: 'Luxor',
    supported: ['darwin', 'linux'].includes(process.platform),
    browserLogin,
    tokenLogin: true,
    pause: true,
    resume: true,
    checkpoints: true,
    succession: true,
    credentialAgents: ['claude', 'codex'],
    sizes,
    defaultSize,
    policy
  }
}

type Status = Awaited<ReturnType<typeof status>>

// Why there is no plan for a new VM, and what the person can do about it. The first cause that
// applies is the one to fix first. `unplanned` is what kept a plan from being made.
function remedy({ hub, source, tenki, image, reauthRequired }: Status, unplanned?: unknown) {
  if (hub === 'external' && source === 'keychain')
    return (
      'Another program started the local service that Luxor needs, so it cannot be used from ' +
      'here. Stop that service in AgentBox, the program that runs it, then check again.'
    )
  if (hub === 'unavailable')
    return (
      'The local service that Luxor needs is running but does not answer. Check again in a ' +
      'moment. If nothing changes, restart this computer.'
    )
  if (tenki === 'missing')
    return hub === 'managed'
      ? 'The local service that Luxor needs is running, but its key is no longer saved on this ' +
          'computer. Unlock your keychain, then check again. If the key is gone, restart this ' +
          'computer and sign in again.'
      : 'The local service that Luxor needs is running, but no Luxor key is available here. Add ' +
          'the key to the AgentBox settings on this computer, then check again.'
  if (tenki === 'unverified') {
    if (!reauthRequired)
      return 'Your Luxor key could not be checked. Check your internet connection, then check again.'
    if (source === 'agentbox')
      return (
        'Luxor rejected the key saved in the AgentBox settings on this computer. Replace it ' +
        'there, then check again.'
      )
    return source === 'environment'
      ? 'Luxor rejected the key that this app was started with. Replace it, then check again.'
      : 'Your Luxor key expired or was revoked. Sign in again.'
  }
  if (unplanned instanceof Fault) return failure(unplanned, true).remediation
  if (unplanned !== undefined)
    return (
      'Luxor did not say what a new VM would need. Check your internet connection, then check ' +
      'again.'
    )
  if (image === 'unavailable')
    return (
      'Luxor could not confirm the image that new VMs start from. It may still be building. ' +
      'Check again in a moment.'
    )
  return 'Luxor is not ready on this computer. Check again.'
}

export function discovery(result: Status, unplanned?: unknown) {
  const { hub, source, image, tenki } = result
  const hubUsable = hub === 'managed' || (hub === 'external' && source !== 'keychain')
  const renew = result.reauthRequired && source === 'keychain'
  let nextAction = 'retry'
  if (result.ready) nextAction = 'ready'
  else if (hub !== 'unavailable' && !(hub === 'external' && source === 'keychain')) {
    if ((tenki === 'missing' && hub === 'stopped') || renew) nextAction = 'login'
    else if (tenki === 'verified' && image !== 'unavailable') {
      if (hub === 'stopped') nextAction = 'setup'
      else if (hubUsable && image === 'missing') nextAction = 'prepare'
    }
  }
  // A plan follows only for a verified key that is not asked to try again. Everybody else, except
  // a person who is asked to sign in, is told why there is none.
  const planned = tenki === 'verified' && nextAction !== 'retry'
  return {
    ...result,
    nextAction,
    remediation: planned || nextAction === 'login' ? undefined : remedy(result, unplanned),
    hubUsable,
    canLogout: source === 'keychain' && hub !== 'unavailable',
    disconnectRequired: hub === 'managed',
    capabilities: capabilities()
  }
}

async function status({ source, key }: Account) {
  const gitCheck = new Promise<boolean>((resolve) => {
    execFile(
      'gh',
      ['auth', 'status', '--active', '--hostname', 'github.com'],
      {
        cwd: homedir(),
        timeout: 5000,
        env: { ...process.env, GH_PROMPT_DISABLED: '1' }
      },
      (error) => resolve(!error)
    )
  })
  const [cloud, hub, github] = await Promise.all([verify(key), hubState(), gitCheck])
  const usable = hub === 'managed' || (hub === 'external' && source !== 'keychain')
  return {
    ready: usable && cloud.tenki === 'verified' && cloud.image === 'ready',
    ...cloud,
    source,
    hub,
    github,
    claude: backup('claude'),
    codex: backup('codex')
  }
}

async function confirmPlugin() {
  if (!process.stdin.isTTY)
    throw new Error('Review the provider and pass --accept-plugin to install it.')
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await prompt.question(
      'Install AgentBox 0.38.0 and trust @luxorai/agentbox-provider 0.3.1 with host and credential access? [y/N] '
    )
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error('Setup cancelled.')
  } finally {
    prompt.close()
  }
}

export async function onboard(mode: string, args: string[], rpc?: { token?: string }) {
  if (!['darwin', 'linux'].includes(process.platform))
    throw new Fault('platform', 'Nodia setup requires macOS or Linux.')
  const flags = new Set(args)
  const allowed: Record<string, string[]> = {
    setup: ['--json', '--accept-plugin', '--prepare', '--token-stdin'],
    login: ['--json', '--token-stdin', '--browser', '--stop-hub'],
    logout: ['--json', '--stop-hub'],
    status: ['--json'],
    doctor: ['--json']
  }
  if (['login', 'logout'].includes(mode) && args.shift() !== 'tenki')
    throw new Error('Specify tenki as the provider.')
  if (args.some((flag) => !allowed[mode].includes(flag)))
    throw new Error('Unsupported option. Run nodia --help.')
  const json = flags.has('--json')
  const pipe = flags.has('--token-stdin')
  const browser = flags.has('--browser')
  if (browser && pipe) throw new Error('Choose --browser or --token-stdin.')
  const setup = mode === 'setup'
  let account = readCredential()
  if (mode === 'logout') {
    if (account.source !== 'keychain')
      throw new Fault(
        'key',
        'No active Nodia keychain login. Manage environment or AgentBox keys at their source.'
      )
    const hub = await hubState()
    if (hub === 'managed' && flags.has('--stop-hub')) await stopManagedHub()
    else if (hub === 'managed' || hub === 'unavailable')
      throw new Fault(
        'hub',
        'Stop the hub first. To disconnect its users and sign out, run nodia logout tenki --stop-hub.'
      )
    removeCredential()
    // What was remembered about that key's account goes with it.
    forgetWorkspace()
    account = readCredential()
  }
  if (rpc && setup && !account.key && !rpc.token) throw new Fault('key')
  if (setup && !flags.has('--accept-plugin')) await confirmPlugin()
  if (mode === 'login' || (setup && (pipe || !account.key))) {
    if (account.key && account.source !== 'keychain')
      throw new Fault(
        'key',
        'Remove the existing environment or AgentBox token before saving a different key.'
      )
    const hub = await hubState()
    const disconnect = hub === 'managed' && flags.has('--stop-hub') && account.source === 'keychain'
    if (hub !== 'stopped' && !disconnect)
      throw new Fault('hub', 'Stop the running AgentBox hub before changing its key.')
    if (browser && !json)
      console.error('Opening Luxor in your browser. Sign in and choose a workspace…')
    const key = browser ? await browserKey() : rpc ? (rpc.token ?? '') : await promptKey(pipe)
    if (!/^(lx|tk)_[A-Za-z0-9_.=-]{1,512}$/.test(key) || (await verify(key)).tenki !== 'verified') {
      throw new Fault(
        'key',
        'Could not verify the key. Check the Luxor API key and network connection.'
      )
    }
    // Browser approval can take minutes. Never replace a newer login or stop an unrelated hub.
    const current = readCredential()
    if (
      current.key !== account.key ||
      current.source !== account.source ||
      (await hubState()) !== hub
    )
      throw new Fault('hub', 'The login or hub changed during sign-in. Check status and try again.')
    if (disconnect) await stopManagedHub()
    saveCredential(key)
    account = { source: 'keychain', key }
  }
  let result = await status(account)
  if (setup && account.key) {
    if (result.tenki !== 'verified')
      throw new Fault(
        'key',
        'Could not verify the Luxor key. Check the key and network connection.'
      )
    if (result.hub === 'stopped') {
      if (!json) console.error('Installing the local Luxor tools and starting the local service…')
      startHub(account.key)
      result = await status(account)
    }
    if (result.hub !== 'managed' && !(result.hub === 'external' && account.source !== 'keychain')) {
      throw new Fault(
        'hub',
        'AgentBox is unavailable or running outside Nodia. Stop the existing hub and retry setup.'
      )
    }
    if (flags.has('--prepare') && result.image === 'unavailable') {
      throw new Fault('image', 'Could not verify the recorded image. Check Luxor before retrying.')
    }
    if (flags.has('--prepare') && result.image === 'missing') {
      if (!json) console.error('Preparing the Luxor image…')
      const job = await localHub().preparation()
      if (!job && result.hub === 'managed') ensureRuntime()
      await prepareAndVerify(account.key, job, (line) => {
        if (!json) console.error(line)
      })
      result = await status(account)
      if (!result.ready)
        throw new Fault(
          'image',
          'The image could not be verified. Check the provider before trying again.'
        )
    }
  }
  if (rpc) {
    const info = discovery(result)
    if (!account.key || result.tenki !== 'verified' || info.nextAction === 'retry') return info
    try {
      const launch = await planLaunch(account.key, result.hub)
      return { ...info, launch }
    } catch (error) {
      return discovery({ ...result, ready: false, image: 'unavailable' }, error)
    }
  }
  if (json) console.log(JSON.stringify(result))
  else {
    console.log(
      `Tenki: ${result.tenki} (${result.source})\nAgentBox: ${result.hub}\nBase image: ${result.image}`
    )
    console.log(
      `GitHub CLI: ${result.github ? 'connected' : 'not detected'}\nAgentBox backups: Claude ${result.claude ? 'found' : 'not found'}, Codex ${result.codex ? 'found' : 'not found'}`
    )
    if ('reauthRequired' in result && result.reauthRequired) {
      console.log(
        result.source === 'keychain'
          ? 'Login expired or revoked. Run nodia login tenki --browser. Add --stop-hub to disconnect a managed hub.'
          : 'Update the rejected key in your environment or AgentBox settings.'
      )
    } else if (mode !== 'logout' && !result.ready)
      console.log(
        result.image === 'missing'
          ? 'Run nodia setup --prepare to build the cloud image. Charges may apply.'
          : 'Run nodia setup to connect and start AgentBox.'
      )
  }
  if (mode === 'doctor' && !result.ready) process.exitCode = 1
}
