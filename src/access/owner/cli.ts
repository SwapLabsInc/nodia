import { createInterface } from 'node:readline/promises'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { toString } from 'qrcode'
import { key as keySchema, relayUrl, target } from '../protocol/schema'
import { changeDelegations, delegations } from '../fence'
import { refreshLocal } from './authority'
import { runInteractive } from '../../workspaces/service'
import type { AccessRequest, AccessResult } from '../contract'
import { runBroker } from './broker'
import { access } from './index'
import { latest, sync } from './publish'
import {
  change,
  configured,
  erase,
  keyStorage,
  ownerKeys,
  read,
  readSecrets,
  saveSecrets
} from './state'

export const accessUsage = `nodia pair [--relay URL --app URL] [--selected ID…]
nodia devices [revoke DEVICE | allow DEVICE see|open|start]
nodia access status [--json] | enroll [ID…] | sync | include ID… | exclude ID…
nodia access cold --url URL (write token on stdin) | cold --off
nodia access authority set --key=KEY --seal=SEAL [--wake] [--budget-hours 12] [--lease-hours 4] ID…
nodia access authority snapshot | authority remove [--force]
nodia access direct ID --url URL --listen HOST:PORT | direct ID --off
nodia access disable --confirm | reset --confirm
nodia agent [--name NAME] [shell | claude | codex] [--new] [-- COMMAND…]`

type Input<M, R = AccessRequest> = R extends { method: infer X }
  ? M extends X
    ? Omit<R, 'method'> & { method: M }
    : never
  : never
const call = <M extends AccessRequest['method']>(request: { method: M } & Input<M>) =>
  access(request as unknown as AccessRequest) as Promise<AccessResult<M>>
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const date = (time: number) => new Date(time).toLocaleString()

async function pair(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      relay: { type: 'string' },
      app: { type: 'string' },
      selected: { type: 'string', multiple: true }
    }
  })
  const ids = values.selected?.map((id) => target.shape.workspace.parse(id))
  const { stdout, stderr } = process
  const started = await call({
    method: 'access.pair.start',
    relay: values.relay === undefined ? undefined : relayUrl.parse(values.relay),
    app: values.app === undefined ? undefined : relayUrl.parse(values.app),
    include: ids ? 'selected' : 'all',
    workspaces: ids
  })
  const { invitation } = started
  let finished = false
  const cancel = () => {
    if (!finished)
      void call({ method: 'access.pair.cancel', invitation }).finally(() => process.exit(130))
  }
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  stdout.write(
    (ids
      ? 'This phone will see the workspaces you selected.\n'
      : 'This phone will see all your current and future workspaces.\n') +
      started.preview
        .map(
          (p) =>
            `  ${p.state === 'excluded' ? 'not included' : 'included'}  ${p.label}${p.reason ? '  (' + p.reason + ')' : ''}\n`
        )
        .join('')
  )
  stdout.write(
    '\n' +
      (await toString(started.link, { type: 'terminal', small: true, errorCorrectionLevel: 'L' }))
  )
  stdout.write(
    `\nInstall the app from ${new URL(started.link).origin}, open it, then scan this code inside the app.\nNo camera? Enter ${started.code}. Expires ${date(started.expiresAt)}.\n`
  )
  for (;;) {
    const status = await call({ method: 'access.pair.status', invitation })
    if (status.state === 'verify' && status.candidate) {
      const { label, platform, verification } = status.candidate
      const prompt = createInterface({ input: process.stdin, output: stderr })
      stdout.write(
        `\n${label} (${platform}) wants to connect. Its screen must show this number:\n\n    ${verification.slice(0, 3)} ${verification.slice(3)}\n\n`
      )
      const same = await prompt.question('Same number on the phone? [y/N] ')
      if (!/^y(es)?$/i.test(same.trim())) {
        prompt.close()
        finished = true
        await call({ method: 'access.pair.cancel', invitation })
        throw new Error('Pairing cancelled.')
      }
      stdout.write(
        'Opening a workspace gives this phone its shell: it can run commands and use every login already in there.\n'
      )
      const open = await prompt.question(
        'Allow it to open workspaces? Otherwise it only sees the list. [y/N] '
      )
      prompt.close()
      const attach = /^y(es)?$/i.test(open.trim())
      const { replication } = await call({
        method: 'access.pair.approve',
        invitation,
        verification,
        scopes: attach ? ['inventory', 'attach'] : ['inventory'],
        acceptShellAccess: attach ? true : undefined
      })
      finished = true
      stdout.write('Paired.\n')
      return report(replication)
    }
    if (status.state !== 'waiting' && status.state !== 'verify') {
      finished = true
      throw new Error(status.reason ?? `Pairing ${status.state}.`)
    }
    await wait(1000)
  }
}
function report({
  acknowledged,
  pending,
  independentCopy,
  revision
}: AccessResult<'access.sync'>['replication']) {
  console.log(
    `Directory ${revision}: stored by ${acknowledged} workspace(s), ${pending} still to confirm.` +
      (independentCopy ? '' : ' No copy is stored away from this computer yet.')
  )
}

async function manage(args: string[]) {
  const [action, ...rest] = args
  const ids = () => rest.map((id) => target.shape.workspace.parse(id))
  switch (action) {
    case 'broker':
      return runBroker()
    case 'sync':
      if (rest[0] === '--background') return void (configured() && read().enabled && (await sync()))
      return report((await call({ method: 'access.sync' })).replication)
    case 'enroll': {
      const { enrollment, replication } = await call({
        method: 'access.enroll',
        workspaces: rest.length ? ids() : undefined
      })
      for (const e of enrollment)
        console.log([e.workspace, e.state, e.label, e.reason ?? ''].join('\t'))
      return report(replication)
    }
    case 'include':
    case 'exclude': {
      const chosen = ids()
      await change((s) => {
        s.excluded = s.excluded.filter((w) => !chosen.includes(w))
        s.selected = s.selected.filter((w) => !chosen.includes(w))
        s[action === 'include' ? 'selected' : 'excluded'].push(...chosen)
      })
      return report((await sync()).replication)
    }
    case 'cold': {
      const { values } = parseArgs({
        args: rest,
        options: { url: { type: 'string' }, off: { type: 'boolean' } }
      })
      if (values.off) await change((s) => void delete s.cold)
      else {
        const url = relayUrl.parse(values.url)
        const token = (await text(process.stdin)).trim()
        if (!token) throw new Error('Pass the write token on stdin.')
        saveSecrets({ ...readSecrets(), coldWriteToken: token })
        await change((s) => void (s.cold = url))
      }
      return report((await sync()).replication)
    }
    case 'authority':
      return authority(rest)
    case 'direct': {
      const [id, ...flags] = rest
      const workspace = target.shape.workspace.parse(id)
      const { values } = parseArgs({
        args: flags,
        options: { url: { type: 'string' }, listen: { type: 'string' }, off: { type: 'boolean' } }
      })
      const listen = /^(.+):(\d{1,5})$/.exec(values.listen ?? '')
      if (!values.off && !listen) throw new Error('Pass --listen HOST:PORT and --url URL.')
      const url = values.off ? undefined : relayUrl.parse(values.url)
      await change((s) => {
        if (url && listen)
          s.direct[workspace] = { url, listen: { host: listen[1], port: Number(listen[2]) } }
        else delete s.direct[workspace]
      })
      return report((await sync({ workspaces: [workspace] })).replication)
    }
    case 'disable': {
      if (rest[0] !== '--confirm') throw new Error('Pass --confirm to end phone access everywhere.')
      const { removed, pending } = await call({ method: 'access.disable', confirm: true })
      console.log(`Phone access is off. Removed from ${removed.length} workspace(s).`)
      if (pending.length)
        console.log('Not reachable now, access there ends by itself: ' + pending.join(', '))
      return
    }
    case 'reset':
      if (rest[0] !== '--confirm')
        throw new Error(
          'This forgets every phone and creates a new network. Pass --confirm, then pair again.'
        )
      await erase()
      return console.log('Phone access was reset. Run nodia pair.')
    case undefined:
    case 'status': {
      const capabilities = await call({ method: 'access.capabilities' })
      if (rest[0] === '--json') {
        const owner = capabilities.network && (await ownerKeys()).owner.key
        return console.log(JSON.stringify({ ...capabilities, owner }))
      }
      if (!capabilities.enabled) return console.log('Phone access is off. Run nodia pair.')
      console.log(
        `Relay ${capabilities.relay ?? 'none'}, app ${capabilities.app ?? 'none'}, keys in ${keyStorage() === 'system' ? 'the system credential store' : 'a private file'}.`
      )
      const { enrollment, replication } = await call({ method: 'access.list' })
      for (const e of enrollment)
        console.log([e.workspace, e.state, e.label, e.reason ?? ''].join('\t'))
      return report(replication)
    }
  }
  throw new Error(accessUsage)
}

async function authority([action, ...args]: string[]) {
  const hour = 60 * 60_000
  if (action === 'snapshot') {
    const current = latest()
    if (!current) throw new Error('Nothing has been published yet.')
    return console.log(JSON.stringify(current))
  }
  if (action === 'remove') {
    await change((s) => {
      if (s.authority) s.retiring = [...new Set([...s.retiring, s.authority.key])]
      delete s.authority
    })
    if (args[0] === '--force') {
      // Only right once that service has really been stopped. Nothing here can check that.
      await change((s) => void (s.retiring = []))
      for (const { instance } of delegations()) refreshLocal(instance)
      await changeDelegations(() => [])
    }
    const { replication } = await sync()
    console.log(
      delegations().length
        ? 'It has not confirmed that it let go, so it still keeps the leases. Run nodia access sync when it is reachable. If it is gone for good, stop it, then add --force.'
        : 'This computer keeps every lease again.'
    )
    return report(replication)
  }
  if (action !== 'set') throw new Error(accessUsage)
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      key: { type: 'string' },
      seal: { type: 'string' },
      wake: { type: 'boolean' },
      'budget-hours': { type: 'string' },
      'lease-hours': { type: 'string' }
    }
  })
  const hours = (value: string | undefined, fallback: number) => {
    const n = Number(value ?? fallback)
    if (!(n > 0 && n <= 24)) throw new Error('Hours must be between 0 and 24.')
    return Math.round(n * hour)
  }
  const budgetMs = hours(values['budget-hours'], 12)
  const maxLeaseMs = hours(values['lease-hours'], 4)
  const workspaces = positionals.map((id) => target.shape.workspace.parse(id))
  if (!workspaces.length) throw new Error('Name each workspace it may manage.')
  await change((s) => {
    const key = keySchema.parse(values.key)
    if (s.authority && s.authority.key !== key)
      s.retiring = [...new Set([...s.retiring, s.authority.key])]
    s.retiring = s.retiring.filter((k) => k !== key)
    s.authority = {
      key,
      seal: keySchema.parse(values.seal),
      acknowledged: s.authority?.key === key ? s.authority.acknowledged : 0,
      policies: workspaces.map((workspace) => ({
        workspace,
        wake: values.wake === true,
        maxLeaseMs,
        budgetMs
      }))
    }
  })
  const { replication } = await sync()
  console.log(
    delegations().length
      ? `It now keeps the lease of ${delegations().length} workspace(s), for at most ${budgetMs / hour} hours at a time.`
      : 'It has not answered yet, so this computer still keeps every lease. Run nodia access authority snapshot, give the output to nodia-authority apply, start it, then run nodia access sync.'
  )
  console.log(
    'Update every Nodia and Orca on this account first. Older versions do not know that somebody else holds a lease.'
  )
  return report(replication)
}

async function people(args: string[]) {
  if (args[0] === 'revoke' && args[1]) {
    const { device, replication } = await call({ method: 'access.devices.revoke', device: args[1] })
    console.log(
      device.revocation === 'pending'
        ? `${device.label} is revoked. Some workspaces have not confirmed it yet and will learn when they are next reached.`
        : `${device.label} is revoked everywhere.`
    )
    return report(replication)
  }
  if (args[0] === 'allow' && args[1]) {
    const levels = { see: 1, open: 2, start: 3 }
    const level = levels[args[2] as keyof typeof levels]
    if (!level) throw new Error(accessUsage)
    if (level === 3 && !(await call({ method: 'access.capabilities' })).wake)
      throw new Error('Nothing here can start a paused workspace yet.')
    await change((s) => {
      const device = s.devices.find((d) => d.key === args[1])
      if (!device) throw new Error('That phone is not paired.')
      device.scopes = (['inventory', 'attach', 'wake'] as const).slice(0, level)
    })
    return report((await sync()).replication)
  }
  if (args.length) throw new Error(accessUsage)
  const list = await call({ method: 'access.devices.list' })
  if (!list.length) return console.log('No phones are paired. Run nodia pair.')
  for (const d of list)
    console.log(
      [
        d.device,
        d.label,
        d.revocation ? `revoked, ${d.revocation}` : `${d.scopes.join('+')} until ${date(d.until)}`
      ].join('\t')
    )
}

function agent(args: string[]) {
  const split = args.indexOf('--')
  const own = split < 0 ? args : args.slice(0, split)
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: { name: { type: 'string' }, new: { type: 'boolean' } }
  })
  const forwarded = [
    ...positionals,
    ...(values.new ? ['--new'] : []),
    ...(split < 0 ? [] : args.slice(split))
  ]
  return runInteractive(
    values.name,
    (workspace, quote) =>
      `exec node "$HOME/.nodia-runtime/${workspace}/runtime.cjs" agent ${workspace} ${forwarded.map(quote).join(' ')}`
  )
}

export async function accessCli(mode: string, args: string[]) {
  if (mode === 'pair') return pair(args)
  if (mode === 'devices') return people(args)
  if (mode === 'agent') process.exitCode = await agent(args)
  else return manage(args)
}
