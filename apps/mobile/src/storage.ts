import {
  generateKeys,
  identity,
  publicSealKey,
  type Identity,
  type Keys
} from '../../../src/access/protocol/keys'
import type { Snapshot } from '../../../src/access/protocol/schema'

export type Paired = {
  owner: string
  network: string
  relay: string
  pairedAt: number
  name: string
}
export type Records = {
  keys: Keys
  paired: Paired
  // Stays sealed on the phone too. Only the key above can open it.
  snapshot: { value: Snapshot; checkedAt: number }
  wake: Record<string, string>
}

let opened: Promise<IDBDatabase> | undefined
const database = () =>
  (opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('nodia', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('records')
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
  }))
async function run<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>) {
  const transaction = (await database()).transaction('records', mode, { durability: 'strict' })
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

export type Device = { me: Identity; keys: Keys; seal: string }
const deviceFrom = async (keys: Keys): Promise<Device> => ({
  keys,
  me: await identity(keys.sign),
  seal: await publicSealKey(keys.seal)
})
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
