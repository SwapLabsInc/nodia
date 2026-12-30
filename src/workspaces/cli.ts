import { parseArgs } from 'node:util'
import { init } from './config'
import { upRequest, workspaceName } from './schema'
import { control } from './docker'
import { lookup, readable } from './registry'
import { defaultName, portable, projectRoot, run, selected } from './service'
import { word } from './provider'
import { awayMs, words } from '../power'

// Nobody was shown a plan here. The command has done its work by now, so nothing about the notice
// may fail it.
function unattended() {
  try {
    console.error(
      `This VM can run, and be billed, for up to ${words(awayMs())} after this computer goes away. nodia away changes that.`
    )
  } catch {
    // The time cannot be read. Whatever starts a VM says so.
  }
}

export const usage = `nodia init
nodia providers | ls [--json]
nodia up [--name NAME] [--provider docker|ssh|luxor] [--host HOST] [--trust | --ignore-config]
         [--size small|medium|large] [--accept-charges] [--json]
nodia run [--name NAME] [--expect ID] [--] COMMAND [ARG...]
nodia shell | ssh | pause | resume | destroy [--name NAME] [--expect ID] [--json]
         Resume Luxor with --accept-charges. Destroy with --confirm.
Defaults to the Git project name and local Docker. Positional lifecycle names use legacy Luxor.`

export function standalone(mode: string, arg?: string, option?: string) {
  if (
    ['ssh', 'pause', 'resume', 'destroy'].includes(mode) &&
    arg &&
    workspaceName.safeParse(arg).success &&
    option !== '--expect' &&
    lookup(arg)
  )
    throw new Error(
      'Use --name for a registered workspace, or provide --expect INSTANCE for legacy Luxor.'
    )
  return (
    ['init', 'providers', 'up', 'ls', 'run', 'shell'].includes(mode) ||
    (['ssh', 'pause', 'resume', 'destroy'].includes(mode) && (!arg || arg.startsWith('--')))
  )
}

function commandArgs(args: string[]) {
  let i = 0
  while (i < args.length && args[i].startsWith('--')) {
    if (args[i] === '--') return args
    i += ['--name', '--expect'].includes(args[i]) ? 2 : 1
  }
  return [...args.slice(0, i), '--', ...args.slice(i)]
}

function print(result: Awaited<ReturnType<typeof portable>>, json?: boolean) {
  if (json) return console.log(JSON.stringify(result))
  if (!result) return console.log('Workspace removed.')
  if (!Array.isArray(result))
    return console.log(
      result.name + ' (' + result.provider + ') ' + result.state + '  ' + result.workspaceId
    )
  if (!result.length) return console.log('No registered workspaces.')
  console.log('name' in result[0] ? 'NAME\tPROVIDER\tLAST STATE\tID' : 'PROVIDER\tPAUSE\tBILLED')
  for (const row of result)
    console.log(
      'name' in row
        ? [row.name, row.provider, row.state, row.workspaceId].join('\t')
        : [row.provider, row.pause, row.charges].join('\t')
    )
}

export async function cli(mode: string, args: string[]) {
  if (mode === 'init') {
    if (args.length) throw new Error(usage)
    return console.log(init(process.cwd()))
  }
  const interactive = ['run', 'shell', 'ssh'].includes(mode)
  const { values, positionals } = parseArgs({
    args: mode === 'run' ? commandArgs(args) : args,
    allowPositionals: mode === 'run',
    options: {
      provider: { type: 'string' },
      name: { type: 'string' },
      host: { type: 'string' },
      size: { type: 'string' },
      'accept-charges': { type: 'boolean' },
      trust: { type: 'boolean' },
      'ignore-config': { type: 'boolean' },
      json: { type: 'boolean' },
      confirm: { type: 'boolean' },
      expect: { type: 'string' }
    }
  })
  const allowed =
    mode === 'up'
      ? ['name', 'provider', 'host', 'size', 'trust', 'ignore-config', 'accept-charges', 'json']
      : mode === 'ls' || mode === 'providers'
        ? ['json']
        : [
            'name',
            'expect',
            ...(interactive ? [] : ['json']),
            ...(mode === 'destroy' ? ['confirm'] : []),
            ...(mode === 'resume' ? ['accept-charges'] : [])
          ]
  if (Object.keys(values).some((k) => !allowed.includes(k))) throw new Error(usage)
  if (mode === 'ls' || mode === 'providers') {
    const rows = await portable({ method: mode === 'ls' ? 'portable.list' : 'providers.list' })
    return print(rows, values.json)
  }
  const name = values.name ?? defaultName()
  const acceptCharges = values['accept-charges']
  if (mode === 'up') {
    const parsed = upRequest.safeParse({
      method: 'portable.up',
      name,
      provider: values.provider,
      host: values.host,
      size: values.size,
      acceptCharges,
      trust: values.trust,
      ignoreConfig: values['ignore-config']
    })
    if (!parsed.success) throw new Error(usage)
    const { host } = parsed.data
    // Said once for each machine, to the person and not to a program: before its first workspace
    // no record names it. A record of another workspace that cannot be read is no reason to stop.
    const named = () =>
      readable().some((e) => e.target.provider === 'ssh' && e.target.host === host)
    const first = host && !named()
    let result
    try {
      result = await portable(parsed.data)
    } finally {
      // Also when setting it up failed: its record names the machine from now on.
      if (first && named()) console.error(control(host))
    }
    if (values.provider === 'luxor') unattended()
    return print(result, values.json)
  }
  const entry = selected(name, values.expect)
  if (!values.name && entry.project !== projectRoot())
    throw new Error('This name belongs to another project. Use --name to select it explicitly.')
  const expected = entry.workspaceId
  if (interactive) {
    if (mode === 'run' && !positionals.length) throw new Error('Pass a command to nodia run.')
    const script = positionals.length > 1 ? positionals.map(word).join(' ') : positionals[0]
    process.exitCode = await run(name, expected, script)
    return
  }
  if (mode === 'destroy' && !values.confirm)
    throw new Error('Save your work first. Pass --confirm to permanently delete the workspace.')
  const result = await portable(
    mode === 'destroy'
      ? { method: 'portable.destroy', name, expected, confirmLossOfWork: true }
      : mode === 'pause'
        ? { method: 'portable.pause', name, expected }
        : {
            method: 'portable.resume',
            name,
            expected,
            acceptCharges: acceptCharges ? true : undefined
          }
  )
  if (mode === 'resume' && entry.target.provider === 'luxor') unattended()
  print(result, values.json)
}
