import { fromBase64, toBase64, utf8 } from './bytes'
import { verify, type Identity } from './keys'
import { AccessFault, bodies, signed, type Bodies, type Signed } from './schema'

const message = (kind: string, body: string) => utf8(`nodia/${kind}/1\0${body}`)

export async function sign<K extends keyof Bodies>(
  kind: K,
  body: Bodies[K],
  by: Identity
): Promise<Signed> {
  // The signature covers these exact bytes, so nobody has to agree on a canonical form.
  const json = JSON.stringify(bodies[kind].parse(body))
  return { body: json, key: by.key, signature: toBase64(await by.sign(message(kind, json))) }
}

export async function open<K extends keyof Bodies>(
  kind: K,
  value: unknown,
  signer?: string
): Promise<Bodies[K] & { signer: string }> {
  const parsed = signed.safeParse(value)
  if (!parsed.success) throw new AccessFault('invalid', 'Malformed signed ' + kind)
  const { body, key, signature } = parsed.data
  if (signer !== undefined && key !== signer)
    throw new AccessFault('unauthorized', 'Unexpected signer for ' + kind)
  if (!(await verify(key, message(kind, body), fromBase64(signature))))
    throw new AccessFault('unauthorized', 'Invalid signature on ' + kind)
  let content: unknown
  try {
    content = JSON.parse(body)
  } catch {
    throw new AccessFault('invalid', 'Malformed ' + kind)
  }
  const result = bodies[kind].safeParse(content)
  if (!result.success) throw new AccessFault('invalid', 'Unsupported ' + kind)
  return { ...(result.data as Bodies[K]), signer: key }
}
