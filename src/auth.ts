import { Fault } from './errors'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { parseEnv } from 'node:util'

export const agentHome = join(homedir(), '.agentbox')
const service = 'com.swaplabs.nodia'
const apple = process.platform === 'darwin'
const fields = apple ? ['-s', service, '-a', 'tenki'] : ['service', service, 'account', 'tenki']

function vault(action: 'read' | 'write' | 'delete', key?: string) {
  const args = apple
    ? action === 'write'
      ? ['-i']
      : action === 'read'
        ? ['find-generic-password', ...fields, '-w']
        : ['delete-generic-password', ...fields]
    : action === 'write'
      ? ['store', '--label=Nodia Tenki', ...fields]
      : [action === 'read' ? 'lookup' : 'clear', ...fields]
  // Keep the key out of argv and hex-encode it for the Keychain command interpreter.
  const input =
    apple && key
      ? `add-generic-password -U ${fields.join(' ')} -X ${Buffer.from(key).toString('hex')}\n`
      : key
  return spawnSync(apple ? '/usr/bin/security' : '/usr/bin/secret-tool', args, {
    input,
    encoding: 'utf8',
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'ignore']
  })
}

export function readCredential(): {
  source: 'environment' | 'agentbox' | 'keychain' | 'none'
  key?: string
} {
  const file = join(agentHome, 'secrets.env')
  const saved = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  for (const name of [
    'LUXOR_AUTH_TOKEN',
    'LUXOR_API_TOKEN',
    'TENKI_AUTH_TOKEN',
    'TENKI_API_TOKEN'
  ]) {
    if (process.env[name]) return { source: 'environment', key: process.env[name] }
    if (saved[name]) return { source: 'agentbox', key: saved[name] }
  }
  const sdkKey = process.env.LUXOR_API_KEY || process.env.TENKI_API_KEY
  if (sdkKey && /^(lx|tk)_/.test(sdkKey)) return { source: 'environment', key: sdkKey }
  const result = vault('read')
  if (result.status === 0 && result.stdout.trim()) {
    return { source: 'keychain', key: result.stdout.trim() }
  }
  return { source: 'none', key: undefined }
}

export function credentials() {
  const { key } = readCredential()
  if (!key) throw new Fault('key', 'Run nodia login tenki to connect your account.')
  return key
}

export function saveCredential(key: string) {
  if (vault('write', key).status !== 0 || vault('read').stdout?.trim() !== key) {
    throw new Fault(
      'vault',
      'Could not save the key. Unlock Keychain on macOS or install libsecret-tools and unlock your keyring on Linux.'
    )
  }
}

export function removeCredential() {
  if (vault('delete').status !== 0)
    throw new Fault('vault', 'Could not remove the Nodia key. Check your system keyring.')
}

export async function promptKey(fromPipe: boolean) {
  const input = process.stdin
  if (fromPipe && !input.isTTY) return (await text(input)).trim()
  if (!input.isTTY || fromPipe)
    throw new Error('Provide the key on stdin with --token-stdin or use an interactive terminal.')
  process.stderr.write('Tenki / Luxor API key (hidden): ')
  input.setRawMode(true)
  try {
    let key = ''
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const char of chunk.toString()) {
        if (char === '\u0003' || char === '\u0004') throw new Error('Login cancelled.')
        if (char === '\r' || char === '\n') return key.trim()
        key = char === '\b' || char === '\u007f' ? key.slice(0, -1) : key + char
      }
    }
    throw new Error('No key received.')
  } finally {
    input.setRawMode(false)
    input.pause()
    process.stderr.write('\n')
  }
}
