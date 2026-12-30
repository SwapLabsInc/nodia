import {
  generateKeys,
  identity,
  publicSealKey,
  type Identity,
  type Keys
} from '../../../src/access/protocol/keys'
import { z } from 'zod'
import { key, label, networkId, type Snapshot } from '../../../src/access/protocol/schema'

const paired = z.strictObject({
  v: z.literal(2),
  owner: key,
  network: networkId,
  pairedAt: z.number().int().positive(),
  name: label
})
export type Paired = z.infer<typeof paired>
// Before version 2 the record also named the relay the phone had paired through. Nothing read it, and
// where to ask has always come from the directory, so the rest carries over as it is.
const pairedBefore = paired.omit({ v: true }).extend({ relay: z.string() })
export type Records = {
  keys: Keys
  paired: unknown
  // Stays sealed on the phone too. Only the key above can open it.
  snapshot: { value: Snapshot; checkedAt: number }
  wake: Record<string, string>
  // A workspace that had proven its key said that this phone was removed.
  removed: true
  // How the app looks and behaves on this phone. Read by options.ts, which trusts none of it.
  options: unknown
}

let opened: Promise<IDBDatabase> | undefined
const database = () =>
  (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('nodia', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('records')
    request.onsuccess = () => {
      const { result } = request
      // Another tab disconnects this phone. The keys that this one still holds go with it.
      result.onversionchange = () => {
        result.close()
        location.reload()
      }
      // Safari takes it away from an app that was in the background for long.
      result.onclose = () => (opened = undefined)
      resolve(result)
    }
    request.onerror = () => {
      opened = undefined
      reject(request.error)
    }
  }))
async function begin(mode: IDBTransactionMode) {
  const start = async () =>
    (await database()).transaction('records', mode, { durability: 'strict' })
  return start().catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error
    opened = undefined
    return start()
  })
}
async function run<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>) {
  const transaction = await begin(mode)
  const request = task(transaction.objectStore('records'))
  return new Promise<T>((resolve, reject) => {
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error)
  })
}
export const load = <K extends keyof Records>(key: K) =>
  run('readonly', (s) => s.get(key)) as Promise<Records[K] | undefined>
export const save = <K extends keyof Records>(key: K, value: Records[K]) =>
  run('readwrite', (s) => s.put(value, key)).then(() => {})
// Reads a record and writes what `change` makes of it in one step, so that what another tab wrote
// in between is part of it.
export const amend = <K extends keyof Records>(
  key: K,
  change: (stored: Records[K] | undefined) => Records[K]
) =>
  run('readwrite', (s) => {
    const stored = s.get(key)
    stored.onsuccess = () => s.put(change(stored.result), key)
    return stored
  }).then(() => {})
// Another tab may have paired again since this one loaded what is stored. Whatever belongs to a
// pairing is therefore written only while the stored pairing is still `mine`, and that is decided
// inside the transaction that writes. False means that another pairing is stored now, and that
// nothing was written.
type Pairing = Pick<Paired, 'owner' | 'network' | 'pairedAt'>
const same = (a: Pairing, b: Pairing) =>
  a.owner === b.owner && a.network === b.network && a.pairedAt === b.pairedAt
export async function whileMine(mine: Paired, write: (store: IDBObjectStore) => void) {
  let still = false
  await run('readwrite', (store) => {
    const stored = store.get('paired')
    stored.onsuccess = () => {
      const now = paired.safeParse(stored.result)
      still = now.success && same(now.data, mine)
      if (still) write(store)
    }
    return stored
  })
  return still
}

// Throws for a record this version cannot read. That is never the same as not being paired.
export async function loadPaired(): Promise<Paired | undefined> {
  const stored = await load('paired')
  if (stored === undefined) return
  const current = paired.safeParse(stored)
  if (current.success) return current.data
  const { relay: _relay, ...rest } = pairedBefore.parse(stored)
  const upgraded: Paired = { v: 2, ...rest }
  // Another tab may have paired again since this was read. The record is rewritten only while it
  // is still the one that was read. If it is not, this tab finds out the first time it stores
  // something of its own.
  await run('readwrite', (store) => {
    const stored = store.get('paired')
    stored.onsuccess = () => {
      const now = pairedBefore.safeParse(stored.result)
      if (now.success && same(now.data, rest)) store.put(upgraded, 'paired')
    }
    return stored
  })
  return upgraded
}

export type Device = { me: Identity; keys: Keys; seal: string }
const deviceFrom = async (keys: Keys): Promise<Device> => ({
  keys,
  me: await identity(keys.sign),
  seal: await publicSealKey(keys.seal)
})
// Keys that nothing has seen yet. They are kept only once a pairing made with them has succeeded.
export const newDevice = async () => deviceFrom(await generateKeys(false))
// Puts a pairing in the place of whatever was there, in one step: its keys, its record and its list,
// and nothing that belonged to the pairing before. Until this is written the earlier one is whole.
export const adopt = (device: Device, pairing: Paired, snapshot: Records['snapshot']) =>
  run('readwrite', (s) => {
    s.put(device.keys, 'keys')
    s.put(snapshot, 'snapshot')
    s.delete('wake')
    s.delete('removed')
    return s.put(pairing, 'paired')
  }).then(() => {})
async function exportable(key: CryptoKey) {
  return crypto.subtle.exportKey('pkcs8', key).then(
    () => true,
    () => false
  )
}
// Generates the keys once, then proves that what was stored still signs and still cannot be read.
export async function openDevice(): Promise<Device> {
  if (!(await load('keys'))) await save('keys', await generateKeys(false))
  const keys = await load('keys')
  if (!keys) throw new Error('Keys were not kept')
  const device = await deviceFrom(keys)
  await device.me.sign(new Uint8Array(1))
  if ((await exportable(keys.sign.privateKey)) || (await exportable(keys.seal.privateKey)))
    throw new Error('Keys are readable')
  return device
}

export async function forget() {
  const db = await database()
  db.close()
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase('nodia')
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Close Nodia in other tabs first.'))
  })
  for (const name of await caches.keys()) await caches.delete(name)
  for (const registration of (await navigator.serviceWorker?.getRegistrations()) ?? [])
    await registration.unregister()
}
