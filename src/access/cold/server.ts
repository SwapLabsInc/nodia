import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { atomic } from '../../acceleration'
import { limits } from '../protocol/limits'
import { snapshot } from '../protocol/schema'

// A reference store for sealed snapshots. It keeps ciphertext, signed manifests and token hashes.
const copy = z.strictObject({
  readTokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  snapshot,
  expiresAt: z.number().int().positive()
})
export type StoreOptions = {
  directory: string
  writeTokenHash: string
  origins: string[]
  host?: string
  port?: number
  now?: () => number
  maxRetentionMs?: number
}
const digest = (token: string) => createHash('sha256').update(token).digest()
const matches = (token: string, expected: string) =>
  timingSafeEqual(digest(token), Buffer.from(expected, 'hex'))

export async function startStore(options: StoreOptions) {
  const now = options.now ?? Date.now
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  const read = (path: string) => copy.parse(JSON.parse(readFileSync(path, 'utf8')))

  function prune() {
    for (const name of readdirSync(options.directory)) {
      if (!name.endsWith('.json')) continue
      const path = join(options.directory, name)
      try {
        if (read(path).expiresAt <= now()) rmSync(path, { force: true })
      } catch {
        // A damaged copy is of no use to anyone. The owner still has the original.
        rmSync(path, { force: true })
      }
    }
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const origin = request.headers.origin
    const end = (status: number, body = '') =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(body)
    response.setHeader('cache-control', 'no-store')
    response.setHeader('vary', 'origin')
    if (origin && !options.origins.includes(origin)) return end(403)
    if (origin) {
      response.setHeader('access-control-allow-origin', origin)
      response.setHeader('access-control-allow-headers', 'authorization, content-type')
    }
    if (request.method === 'OPTIONS') return end(204)
    const match = /^\/v1\/(net-[a-f0-9]{32})\/([A-Za-z0-9_-]{43})$/.exec(request.url ?? '')
    if (!match) return end(404)
    const path = join(options.directory, match[1] + '.' + match[2] + '.json')
    const token = request.headers.authorization?.replace(/^Bearer /, '') ?? ''
    if (request.method === 'GET') {
      const saved = existsSync(path) ? read(path) : undefined
      // Missing, expired and wrong-token answers are the same, so nobody can probe for readers.
      if (!saved || saved.expiresAt <= now() || !matches(token, saved.readTokenHash))
        return end(404)
      return end(200, JSON.stringify(saved.snapshot))
    }
    // Pages only read. Writing belongs to the owner's own process.
    if (origin || !matches(token, options.writeTokenHash)) return end(403)
    if (request.method === 'DELETE') {
      rmSync(path, { force: true })
      return end(200, '{}')
    }
    if (request.method !== 'PUT') return end(405)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > limits.envelopeBytes * 3) return end(413)
      chunks.push(chunk)
    }
    const value = copy.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    const latest = now() + (options.maxRetentionMs ?? limits.maxOfflineWindowMs)
    prune()
    atomic(path, { ...value, expiresAt: Math.min(value.expiresAt, latest) })
    return end(200, '{}')
  }
  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400)
      response.end()
    })
  })
  prune()
  const timer = setInterval(prune, 60 * 60_000)
  timer.unref()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve)
  })
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      clearInterval(timer)
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}
