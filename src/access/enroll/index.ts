import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  AccessFault,
  key,
  target,
  type Snapshot,
  type Target,
  type Version
} from '../protocol/schema'

// Runs one script inside an already verified workspace over noninteractive stdio.
// The caller owns the identity check: container label, SSH owner marker, or Luxor instance.
export type Guest = {
  run: (script: string, input?: Uint8Array, timeoutMs?: number) => Promise<string>
}
export type Installed = { node: string; seal: string; software: string }
export type RuntimeStatus = {
  installed: boolean
  running: boolean
  node?: string
  target?: Target
  version?: Version
  software?: string
}

declare const NODIA_RUNTIME: string
export const runtimeBundle = () => NODIA_RUNTIME

const base = (workspace: string) => `umask 077
dir="$HOME/.nodia-runtime/${target.shape.workspace.parse(workspace)}"
file="$dir/runtime.cjs"
node=$(command -v node || true)
`
const reasons: Record<string, string> = {
  os: 'Phone access needs a Linux workspace.',
  arch: 'Phone access supports x64 and arm64 workspaces.',
  node: 'Install Node.js 22.15 or newer in this workspace, then run nodia access enroll.',
  pty: 'Install util-linux and coreutils in this workspace, then run nodia access enroll.',
  home: 'The home directory of this workspace is not writable.',
  copy: 'The runtime was damaged while copying. Run nodia access enroll again.'
}
const probe = `set -eu
fail() { echo "nodia-refused $1"; exit 0; }
[ "$(uname -s)" = Linux ] || fail os
case "$(uname -m)" in x86_64|aarch64|arm64) ;; *) fail arch;; esac
[ -n "$node" ] || fail node
"$node" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=15)?0:1)' || fail node
command -v script >/dev/null && command -v stty >/dev/null && command -v sha256sum >/dev/null || fail pty
mkdir -p "$dir" 2>/dev/null && [ -w "$dir" ] || fail home
`
const have = `if [ -f "$file" ]; then sha256sum "$file" | cut -d' ' -f1; else echo none; fi
`

function lastLine(output: string) {
  const line = output.trim().split('\n').at(-1) ?? ''
  const refused = /^nodia-refused (\w+)$/.exec(line)?.[1]
  if (refused)
    throw new AccessFault('unavailable', reasons[refused] ?? 'This workspace is unsupported.')
  const failed = /^nodia-failed (.*)$/.exec(line)?.[1]
  if (failed !== undefined)
    throw new AccessFault('unavailable', failed.slice(0, 200) || 'The workspace runtime failed')
  return line
}
async function command<T>(
  guest: Guest,
  target: Target,
  schema: z.ZodType<T>,
  name: string,
  input?: object
): Promise<T> {
  // The guest's own message travels on stdout, because provider errors hide stderr.
  const script = `${base(target.workspace)}[ -f "$file" ] && [ -n "$node" ] || { echo '{"installed":false,"running":false}'; exit 0; }
err=$(mktemp "$dir/err.XXXXXX")
if "$node" "$file" ${name} ${target.workspace} 2>"$err"; then :; else
  echo "nodia-failed $(tail -n 1 "$err" | sed 's/^nodia-runtime: //')"
fi
rm -f "$err"`
  const line = lastLine(
    await guest.run(script, Buffer.from(input ? JSON.stringify(input) : ''), 60_000)
  )
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new AccessFault('unavailable', 'The workspace runtime gave no answer')
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new AccessFault('unavailable', 'Unsupported workspace runtime')
  return parsed.data
}
const version = z.object({
  epoch: z.number().int().positive(),
  revision: z.number().int().nonnegative()
})

// Installs the runtime outside the checkout and creates its keys there. No private key leaves it.
export async function install(
  guest: Guest,
  input: {
    network: string
    owner: string
    target: Target
    // Serves this one runtime at an address the operator already exposes over TLS. `also` lists up
    // to 4 more addresses that lead to the same port. A phone may come in through any of them.
    direct?: {
      listen: { host: string; port: number }
      url: string
      also?: string[]
      origins: string[]
    }
  }
): Promise<Installed> {
  const bundle = Buffer.from(runtimeBundle())
  const digest = createHash('sha256').update(bundle).digest('hex')
  const start = base(input.target.workspace)
  let restart = false
  if (lastLine(await guest.run(start + probe + have, undefined, 30_000)) !== digest) {
    // Replacing the program restarts only the network side. Open terminals are separate processes.
    const upload = `set -eu
cat > "$file.new"
[ "$(sha256sum "$file.new" | cut -d' ' -f1)" = ${digest} ] || { rm -f "$file.new"; echo 'nodia-refused copy'; exit 0; }
was=stopped
if [ -f "$file" ]; then
  if "$node" "$file" status ${input.target.workspace} 2>/dev/null | grep -q '"running":true'; then was=running; fi
  "$node" "$file" stop ${input.target.workspace} >/dev/null 2>&1 || true
fi
mv -f "$file.new" "$file"
echo $was`
    restart = lastLine(await guest.run(start + upload, bundle, 120_000)) === 'running'
  }
  const { network, owner, direct } = input
  const installed = await command(
    guest,
    input.target,
    z.object({ node: key, seal: key, software: z.string().max(40) }),
    'enroll',
    { network, owner, target: input.target, direct }
  )
  // What was running before the program was replaced runs again, with whatever was installed now.
  if (restart) await command(guest, input.target, z.object({}), 'start')
  return installed
}
// Writes a revision to disk, starts the supervised process if needed, and returns what is stored.
export async function deliver(guest: Guest, target: Target, snapshot: Snapshot): Promise<Version> {
  const reply = await command(guest, target, z.object({ version }), 'apply', { snapshot })
  return reply.version
}
export async function status(guest: Guest, wanted: Target): Promise<RuntimeStatus> {
  return command(
    guest,
    wanted,
    z.object({
      installed: z.boolean(),
      running: z.boolean(),
      node: key.optional(),
      target: target.optional(),
      version: version.optional(),
      software: z.string().max(40).optional()
    }),
    'status'
  )
}
// What is going on in there right now: a supervised program at work, and the last thing a person typed.
// The program answers `activity WORKSPACE` with this on one line, also when nothing else is running.
// `active` holds for as long as a program runs or an agent has not said that it is done. The times
// are when an agent last said that it works, and when somebody last typed.
export type GuestActivity = { active: boolean; workedAt?: number; inputAt?: number }
// Stops only the processes and removes only the files that this runtime created. Terminals end too.
export async function remove(guest: Guest, target: Target): Promise<void> {
  await command(guest, target, z.object({}), 'remove')
  await guest.run(
    `${base(target.workspace)}rm -rf "$dir"; rmdir "$HOME/.nodia-runtime" 2>/dev/null || true`
  )
}
