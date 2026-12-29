import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { text } from 'node:stream/consumers'
import { key, networkId, snapshot } from '../protocol/schema'
import { runningPid, takeLock } from '../runtime/store'
import { fakeOverHttp } from './fake'
import { luxorProvider } from './luxor'
import { initialise, serve } from './service'

const usage = `nodia-authority init --directory DIR --owner=KEY --network NET
nodia-authority apply --directory DIR (one directory snapshot on stdin)
nodia-authority serve --directory DIR --provider luxor --accept-unverified-luxor [--http HOST:PORT]
Keeps leases while your computer is off. The provider key comes from LUXOR_AUTH_TOKEN or
LUXOR_AUTH_TOKEN_FILE. --http accepts POST /tick with the token whose SHA-256 is NODIA_TICK_TOKEN_SHA256.`

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  const { values } = parseArgs({
    args,
    options: {
      directory: { type: 'string' },
      owner: { type: 'string' },
      network: { type: 'string' },
      provider: { type: 'string' },
      http: { type: 'string' },
      'accept-unverified-luxor': { type: 'boolean' }
    }
  })
  const { directory } = values
  if (!directory || !['init', 'apply', 'serve'].includes(mode)) {
    console.log(usage)
    process.exitCode = mode === '--help' ? 0 : 2
    return
  }
  if (mode === 'init')
    return console.log(
      JSON.stringify(
        await initialise(directory, key.parse(values.owner), networkId.parse(values.network))
      )
    )
  const lock = directory + '/serve.pid'
  if (!takeLock(lock)) throw new Error('Already running as process ' + runningPid(lock))
  const refused = { supported: false as const, reason: '' }
  if (mode === 'apply') {
    const idle = { boundedResume: refused } as unknown as Parameters<typeof serve>[0]['provider']
    const service = await serve({ directory, provider: idle, tickMs: 1e9 })
    await service.accepted(snapshot.parse(JSON.parse(await text(process.stdin))))
    service.close()
    process.exit(0)
  }
  const { env } = process
  let provider
  if (values.provider === 'fake' && env.NODIA_FAKE_PROVIDER_URL)
    provider = fakeOverHttp(env.NODIA_FAKE_PROVIDER_URL, env.NODIA_FAKE_PROVIDER_BOUNDED !== '0')
  else if (values.provider === 'luxor') {
    if (!values['accept-unverified-luxor'])
      throw new Error(
        'Independent idle control for Luxor has not been verified against the live service. Pass --accept-unverified-luxor to try it on a disposable workspace.'
      )
    const token = env.LUXOR_AUTH_TOKEN_FILE
      ? readFileSync(env.LUXOR_AUTH_TOKEN_FILE, 'utf8').trim()
      : env.LUXOR_AUTH_TOKEN
    if (!token) throw new Error('Set LUXOR_AUTH_TOKEN_FILE or LUXOR_AUTH_TOKEN.')
    provider = luxorProvider(token)
  } else throw new Error('Pass --provider luxor.')
  const http = /^(.+):(\d{1,5})$/.exec(values.http ?? '')
  const tokenHash = env.NODIA_TICK_TOKEN_SHA256 ?? ''
  if (values.http && (!http || !/^[a-f0-9]{64}$/.test(tokenHash)))
    throw new Error('--http needs HOST:PORT and NODIA_TICK_TOKEN_SHA256.')
  const service = await serve({
    directory,
    provider,
    policy: values.provider === 'fake' ? JSON.parse(env.NODIA_FAKE_POLICY ?? '{}') : undefined,
    tickMs: values.provider === 'fake' ? 100 : undefined,
    http: http ? { host: http[1], port: Number(http[2]), tokenHash } : undefined
  })
  console.log(JSON.stringify({ serving: service.key }))
  const stop = () => {
    service.close()
    process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
main().catch((error) => {
  console.error('nodia-authority:', error.message)
  process.exit(1)
})
