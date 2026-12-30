import { createHash } from 'node:crypto'
import { z } from 'zod'
import { awayChoices } from './power-contract'
import { nodeClient, NodiaError, type Request } from './sdk'

// Orca's recipe protocol for a VM: the context in the environment, the lifecycle payload on stdin,
// one line of JSON on stdout for a VM that can be connected to, and on stderr nothing but progress
// and sentences written here or in the table of remedies.

// Said instead of whatever went wrong. An error from anywhere else can carry a path, a stack or
// what the provider answered.
class Refusal extends Error {}
const context = 'Missing or invalid Orca recipe context'
const mismatch = 'Mismatched Orca lifecycle request'

const modes = ['create', 'suspend', 'resume', 'destroy'] as const
const launch = z.strictObject({
  size: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,128}$/)
    .optional(),
  approval: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  trustedRepository: z.literal(true).optional(),
  awayMs: z.literal([...awayChoices]).optional()
})
// Orca's own record of the VM, and in it what a create or a resume returned. Orca may know more
// fields than these.
const lifecycle = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(modes),
  instanceId: z.string(),
  recipeResult: z.object({ userData: z.unknown() }).nullish()
})
const record = z.object({ id: z.string().min(1), workspaceId: z.string().min(1).optional() })

// The name a person gave the workspace, as far as it can be shown: no control or direction
// characters, one line, and no longer than a label may be, without cutting a character in two.
function cleaned(name: string | undefined) {
  let text = ''
  for (const character of (name ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()) {
    if (text.length + character.length > 80) break
    text += character
  }
  return text.trim() || undefined
}

async function input() {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Refusal(mismatch)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parsed<T>(schema: z.ZodType<T>, json: string, otherwise: string): T {
  try {
    return schema.parse(JSON.parse(json))
  } catch {
    throw new Refusal(otherwise)
  }
}

async function run(cli: string) {
  const { ORCA_VM_MODE, ORCA_VM_INSTANCE_ID: instance } = process.env
  const mode = modes.find((m) => m === ORCA_VM_MODE)
  if (!mode || !instance || instance.length > 1024) throw new Refusal(context)
  // The same instance always means the same machine, so that a create can be asked for twice.
  const name = 'orca-' + createHash('sha256').update(instance).digest('hex')
  const label = cleaned(process.env.ORCA_WORKSPACE_NAME)
  let request: Request
  if (mode === 'create') {
    const { size, approval, awayMs, trustedRepository } = parsed(
      launch,
      process.env.ORCA_NODIA_LAUNCH || '{}',
      context
    )
    request = {
      method: 'workspace.create',
      target: { name },
      operationId: name,
      size,
      label,
      trustedRepository,
      // Always: the plan is made again before anything is charged, and refuses a create that it
      // would have to ask consent for and was not given the approval of.
      setup: { approval, awayMs, acceptPlugin: true, acceptCharges: true }
    }
  } else {
    const payload = parsed(lifecycle, await input(), mismatch)
    if (payload.mode !== mode || payload.instanceId !== instance) throw new Refusal(mismatch)
    if (!payload.recipeResult && mode === 'destroy') {
      // A create that never reported a VM may still have left one behind.
      request = { method: 'workspace.cancel', target: { name }, operationId: name }
    } else {
      const { data } = record.safeParse(payload.recipeResult?.userData)
      if (!data) throw new Refusal('Missing Nodia instance ID')
      // Older records resolve by their original name until the next successful resume.
      const target = data.workspaceId ? { workspaceId: data.workspaceId } : { name }
      request =
        mode === 'resume'
          ? { method: 'workspace.resume', target, expected: data.id, label }
          : {
              method: mode === 'suspend' ? 'workspace.pause' : 'workspace.destroy',
              target,
              expected: data.id
            }
    }
  }
  const stop = new AbortController()
  // A group that is stopped is signalled more than once. Each time means the same.
  process.on('SIGTERM', () => stop.abort())
  process.on('SIGINT', () => stop.abort())
  // The request runs in a process of its own. What that one prints is read here and never passed
  // on, except for progress, which the client lets through only when it is a plain sentence.
  const result = await nodeClient(cli, {
    signal: stop.signal,
    ...(mode === 'create'
      ? { timeoutMs: 50 * 60_000, onProgress: (line) => console.error(line) }
      : {})
  })(request)
  if (!result || !('ssh' in result)) return
  const { instanceId: id, workspaceId, directory, ssh } = result
  return JSON.stringify({
    schemaVersion: 1,
    connection: {
      type: 'ssh',
      projectRoot: directory,
      target: {
        label: name,
        host: ssh.host,
        port: ssh.port,
        username: ssh.user,
        identityFile: ssh.identityFile,
        identitiesOnly: true,
        proxyCommand: ssh.proxyCommand
      }
    },
    userData: { id, workspaceId, accessScope: result.accessScope }
  })
}

export async function recipe(cli = process.argv[1]) {
  try {
    const line = await run(cli)
    if (line) console.log(line)
  } catch (error) {
    const sentence =
      error instanceof Refusal || error instanceof NodiaError
        ? error.message
        : 'Nodia could not finish this. Check the list of VMs before trying again.'
    // The request may still be cleaning up after itself in its own process. Orca is not kept
    // waiting for that.
    process.stderr.write(sentence + '\n', () => process.exit(1))
  }
}
