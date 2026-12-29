import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readCold, writeCold } from '../../src/access/cold/client'
import { startStore } from '../../src/access/cold/server'
import { random, toBase64 } from '../../src/access/protocol/bytes'
import {
  forReader,
  openEnvelope,
  supersedes,
  verifySnapshot
} from '../../src/access/protocol/snapshot'
import { actor, network, targetOf } from './network'

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const token = () => toBase64(random(32))

test('cold storage returns one reader a sealed copy, and forgets it on expiry or removal', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'nodia-cold-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  let now = Date.now()
  const writeToken = token()
  const store = await startStore({
    directory,
    writeTokenHash: hash(writeToken),
    origins: ['https://app.example'],
    now: () => now
  })
  t.after(() => store.close())
  const url = `http://127.0.0.1:${store.port}/`
  const net = await network([])
  const [phone, other, node] = await Promise.all([actor(), actor(), actor()])
  const nodes = [{ ...node, target: targetOf(1), label: 'secret-project' }]
  const full = await net.snapshot(2, { devices: [phone, other], nodes })
  const mine = { url, token: token() }
  const copy = {
    readTokenHash: hash(mine.token),
    snapshot: forReader(full, phone.me.key),
    expiresAt: now + 60_000
  }
  await writeCold({ url, writeToken }, net.id, phone.me.key, copy)

  const saved = await verifySnapshot(
    await readCold(mine, net.id, phone.me.key),
    net.owner.me.key,
    phone.me.key
  )
  assert.equal(
    (await openEnvelope('device', saved, phone.me.key, phone.keys.seal)).rows[0].label,
    'secret-project'
  )
  const stored = readdirSync(directory)
    .map((f) => readFileSync(join(directory, f), 'utf8'))
    .join()
  assert.ok(
    !stored.includes('secret-project') &&
      !stored.includes(mine.token) &&
      !stored.includes(targetOf(1).workspace)
  )

  // An older copy in the store never replaces what the phone already verified.
  const newer = await verifySnapshot(
    await net.snapshot(3, { devices: [phone], nodes }),
    net.owner.me.key
  )
  assert.equal(supersedes(newer, saved), false)

  assert.equal(await readCold({ url, token: token() }, net.id, phone.me.key), undefined)
  assert.equal(await readCold(mine, net.id, other.me.key), undefined)
  await assert.rejects(writeCold({ url, writeToken: mine.token }, net.id, phone.me.key, undefined))
  now += 60_000
  assert.equal(await readCold(mine, net.id, phone.me.key), undefined)
  await writeCold({ url, writeToken }, net.id, phone.me.key, { ...copy, expiresAt: now + 60_000 })
  await writeCold({ url, writeToken }, net.id, phone.me.key, undefined)
  assert.equal(await readCold(mine, net.id, phone.me.key), undefined)

  await writeCold({ url, writeToken }, net.id, phone.me.key, { ...copy, expiresAt: now + 60_000 })
  writeFileSync(join(directory, readdirSync(directory)[0]), '{"damaged":')
  await assert.rejects(readCold(mine, net.id, phone.me.key))
})
