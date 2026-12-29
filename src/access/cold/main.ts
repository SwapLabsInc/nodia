import { parseArgs } from 'node:util'
import { startStore } from './server'

const usage = `NODIA_STORE_WRITE_TOKEN_SHA256=… nodia-store --directory DIR --origin https://app.example [--host 127.0.0.1] [--port 8791]
Optional. Keeps sealed directory copies for phones while every workspace is paused. Put it behind TLS.`

async function main() {
  const { values } = parseArgs({
    options: {
      directory: { type: 'string' },
      origin: { type: 'string', multiple: true },
      host: { type: 'string' },
      port: { type: 'string' }
    }
  })
  const writeTokenHash = process.env.NODIA_STORE_WRITE_TOKEN_SHA256 ?? ''
  if (!values.directory || !values.origin?.length || !/^[a-f0-9]{64}$/.test(writeTokenHash)) {
    console.log(usage)
    process.exitCode = 2
    return
  }
  const store = await startStore({
    directory: values.directory,
    origins: values.origin,
    writeTokenHash,
    host: values.host,
    port: Number(values.port ?? 8791)
  })
  console.log(JSON.stringify({ listening: store.port }))
}
main().catch((error) => {
  console.error('nodia-store:', error.message)
  process.exitCode = 1
})
