import { parseArgs } from 'node:util'
import { relayUrl } from '../protocol/schema'
import { startRelay } from './server'

const usage = `nodia-relay --url https://relay.example/ --origin https://app.example [--origin …]
            [--host 127.0.0.1] [--port 8790] [--trust-proxy]
--url is the address phones and workspaces use for it, --origin the address of the app.
Forwards encrypted Nodia traffic. Keeps routes in memory only. Put it behind TLS.`

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', multiple: true },
      origin: { type: 'string', multiple: true },
      host: { type: 'string' },
      port: { type: 'string' },
      'trust-proxy': { type: 'boolean' },
      help: { type: 'boolean' }
    }
  })
  if (values.help || !values.origin?.length || !values.url?.length) return console.log(usage)
  const origins = values.origin.map((value) => {
    const { origin } = new URL(value)
    if (origin !== value) throw new Error('Pass an exact origin, such as https://app.example')
    return origin
  })
  const port = Number(values.port ?? 8790)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid --port')
  const relay = await startRelay({
    origins,
    names: values.url.map((value) => new URL(relayUrl.parse(value)).host),
    port,
    host: values.host,
    trustProxy: values['trust-proxy']
  })
  console.log(JSON.stringify({ listening: relay.port }))
  // Aggregate counters only. A relay operator never needs keys or routes to run it.
  setInterval(() => console.log(JSON.stringify(relay.core.stats)), 60_000).unref()
  const stop = () => void relay.close().then(() => process.exit(0))
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
main().catch((error) => {
  console.error('nodia-relay:', error.message)
  process.exitCode = 1
})
