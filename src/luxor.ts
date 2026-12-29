import { Fault } from './errors'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const version = 'v2.34.0'
const checksums: Record<string, string> = {
  'darwin-arm64': '7e76833df9a1861a1386f2601ac1fdb28ca12ab299fcce7e525f2e9956bfdb93',
  'linux-amd64': 'da72230ce08ba0c5ce4ee40792b678bba947a410016e5150de79d7b75d732520'
}
const root = join(homedir(), '.nodia')

const platform = process.platform + '-' + (process.arch === 'x64' ? 'amd64' : process.arch)
const opener = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open'
export const browserLogin = Boolean(checksums[platform] && existsSync(opener))

async function binary(temp: string, signal: AbortSignal) {
  const expected = checksums[platform]
  if (!expected)
    throw new Error(
      'Luxor browser login requires Apple silicon or Linux x64. Use an API key instead.'
    )
  const file = join(root, 'luxor-' + version + '-' + platform)
  const valid = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex') === expected
  try {
    if (valid(readFileSync(file))) return file
  } catch {
    // First use or incomplete download.
  }
  const url =
    'https://storage.googleapis.com/tenki-cloud-assets/tenki-cli/prod/' +
    version +
    '/tenki-cli-' +
    version +
    '-' +
    platform
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok) throw new Error('Luxor CLI download failed.')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!valid(bytes)) throw new Error('Luxor CLI checksum mismatch.')
  const staging = join(temp, 'luxor')
  writeFileSync(staging, bytes, { flag: 'wx', mode: 0o700 })
  renameSync(staging, file)
  return file
}

function approve(cli: string, env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    let opened = false
    let buffer = ''
    const child = execFile(
      cli,
      ['login', '--no-browser', '--json'],
      { cwd, env, signal, maxBuffer: 65536 },
      (error) => {
        if (error || !opened) reject(new Error('Luxor browser login did not complete.'))
        else resolve()
      }
    )
    child.stdin?.end()
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (opened || signal.aborted) return
      buffer += chunk
      const end = buffer.indexOf('\n}')
      if (end < 0 && !buffer.trimEnd().endsWith('}')) return
      try {
        const event = JSON.parse(end < 0 ? buffer : buffer.slice(0, end + 2))
        const url = new URL(event.url)
        if (
          event.event !== 'login_url' ||
          url.origin !== 'https://app.luxor.ai' ||
          url.pathname !== '/auth/cli-login' ||
          url.username ||
          url.password
        )
          throw new Error()
        const result = spawnSync(opener, [url.href], {
          cwd: homedir(),
          stdio: 'ignore',
          timeout: 10000
        })
        if (result.status !== 0) throw new Error()
        opened = true
      } catch {
        child.kill()
      }
    })
  })
}

export async function browserKey() {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const temp = mkdtempSync(join(root, 'login-'))
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const timer = setTimeout(cancel, 180000)
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const cli = await binary(temp, controller.signal)
    // Isolate the CLI login from existing user sessions and endpoint overrides.
    const env = { HOME: temp, XDG_CONFIG_HOME: temp, PATH: '/usr/bin:/bin' }
    await approve(cli, env, temp, controller.signal)
    controller.signal.throwIfAborted()
    const result = spawnSync(cli, ['auth', 'token'], {
      env,
      cwd: temp,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
      maxBuffer: 1024
    })
    if (result.status !== 0) throw new Error()
    return result.stdout.trim()
  } catch {
    throw new Fault(
      'browser',
      'Luxor browser login failed or timed out. Try again or use an API key.'
    )
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    clearTimeout(timer)
    rmSync(temp, { recursive: true, force: true })
  }
}
