import { limits } from '../protocol/limits'
import { AccessFault, type ColdAccess, type Snapshot } from '../protocol/schema'

const at = (url: string, network: string, reader: string) =>
  new URL(`v1/${network}/${reader}`, url).href

async function call(url: string, token: string, init: RequestInit) {
  const response = await fetch(url, {
    ...init,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(10_000)
  }).catch(() => {
    throw new AccessFault('unavailable', 'Cold storage did not answer')
  })
  if (response.status === 404) return
  if (!response.ok) throw new AccessFault('unavailable', 'Cold storage refused the request')
  return response
}

// Returns whatever the store holds. The caller verifies it exactly like a copy from any other source.
export async function readCold({ url, token }: ColdAccess, network: string, reader: string) {
  const response = await call(at(url, network, reader), token, { method: 'GET' })
  if (!response) return
  const body = await response.text()
  if (body.length > limits.messageBytes)
    throw new AccessFault('limit', 'Cold storage reply too large')
  try {
    return JSON.parse(body) as unknown
  } catch {
    throw new AccessFault('invalid', 'Cold storage returned a damaged copy')
  }
}

export type ColdCopy = {
  reader: string
  readTokenHash: string
  snapshot: Snapshot
  expiresAt: number
}
// Replaces one reader's copy. Passing no copy deletes it.
export async function writeCold(
  store: { url: string; writeToken: string },
  network: string,
  reader: string,
  copy: Omit<ColdCopy, 'reader'> | undefined
) {
  await call(at(store.url, network, reader), store.writeToken, {
    method: copy ? 'PUT' : 'DELETE',
    ...(copy ? { body: JSON.stringify(copy) } : {})
  })
}
