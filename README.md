# Nodia

A standalone CLI for disposable development workspaces on AgentBox and Tenki (Luxor).
The first version handles one Git repository and one disposable Linux VM per workspace.
It builds a standalone Node executable. There is no Nodia daemon or global Nodia install.

## Build

Use macOS or Linux with Node 24, pnpm 12.18 and OpenSSH. From this checkout:

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/nodia.cjs --help
```

To embed the CLI in a project, run `node build.mjs /path/to/output` from this checkout.
Keep the resulting `nodia.cjs` and Node available for SSH reconnects.

AgentBox requires Node 22.15 or later. When the client launches Nodia with
an older Node, setup checks the installed versions under `~/.nvm/versions/node`
and runs AgentBox with the newest compatible one. This leaves the shell default
unchanged. Without a compatible version, setup returns `node_version` before
running npm. An AgentBox plugin registration failure returns `provider`.

## Connect Tenki

Use a trusted computer and project.
Have Node 24, npm and OpenSSH available. On Linux you also need Secret Service and
`secret-tool` (libsecret-tools) to save a login. On macOS Nodia uses Keychain.

```sh
node dist/nodia.cjs login tenki --browser
node dist/nodia.cjs setup
node dist/nodia.cjs status --json
```

On Apple silicon macOS or Linux x64 with xdg-open, browser sign-in downloads
the [Luxor CLI](https://luxor.ai/docs/sandbox/cli) v2.34.0 into `~/.nodia` and
checks its SHA-256 before use. Approve the workspace in your browser within
three minutes. Nodia uses a temporary CLI profile, verifies the resulting
30-day key against Luxor and saves it in the system keychain. Your regular
Luxor CLI login stays separate. For headless use or other supported machines,
omit `--browser` and enter a [Luxor Sandbox API key](https://luxor.ai/docs/account/api-keys)
at the hidden prompt.

Setup asks for approval and prompts for a key if needed. With no running hub it installs
[AgentBox](https://agent-box.sh/docs/api) 0.38.0 and the
[Luxor provider](https://github.com/LuxorLabs/tenki-agentbox-provider) 0.3.1
under `~/.nodia/runtime`, registers the plugin in your local AgentBox profile
and starts a loopback hub. These programs have access to your files and credentials.
Setup passes the key to the hub through its environment. The hub stays running
when the CLI exits. The default port is 8787. If you changed it in AgentBox,
set `AGENTBOX_RELAY_PORT` to the same port.

**Paid step.** If the base image is missing, run the following only after
reviewing your account and agent configuration. Preparation can start a billable
builder and copy local agent settings, plugins, MCP configuration and skills into
a reusable snapshot. Review those files for embedded secrets. The provider records
the snapshot ID in `~/.agentbox/tenki-prepared.json`. Creating workspaces also costs money.

```sh
node dist/nodia.cjs setup --prepare
node dist/nodia.cjs doctor
```

- `status --json` reports `ready`, `tenki`, `source`, `hub`, `image`, `github`, `claude`
  and `codex`. It checks the key, provider registration and snapshot without provisioning.
  `doctor` exits nonzero if required checks fail. Check your dashboard before retrying
  an interrupted preparation or an unverified snapshot.
- `login tenki` saves a key without installing software. Stop an existing hub before
  switching accounts. If status reports `reauthRequired: true` for a keychain login,
  sign in again to the same workspace. Add `--stop-hub` to disconnect a managed
  hub after the new key is verified, then rerun setup. A network error alone
  does not trigger renewal. Existing AgentBox token settings in the environment or
  `~/.agentbox/secrets.env` take precedence over the keychain. An independently
  started hub must already have matching credentials and the provider configured.
- `logout tenki --stop-hub` disconnects the Nodia-managed hub and deletes the stored
  login. This can interrupt other users. It does not delete VMs, revoke the API key,
  or sign out a separately configured hub. Destroy workspaces first.
- For integration, launch the built CLI from a trusted location. After explicit user
  approval, run `login tenki --browser --json` or `login tenki --token-stdin --json`
  with the manual key on stdin. Run `setup --accept-plugin --json` after plugin
  approval. Request `setup --accept-plugin --prepare --json`
  separately after explaining charges. Do not log input or put the key in arguments.

AgentBox clones the project into `/workspace` and can include local edits.
Nodia requests a plain box so the client can launch its own agent. The GitHub CLI
indicator checks local sign-in only. The Claude and Codex indicators show whether
AgentBox credential backups exist. They do not prove the credentials are valid.
You may need to log in inside the VM. AgentBox manages agent history and memory.
The SSH flow still needs an end-to-end restore check. Save uncommitted changes
before destroying a VM.

## Standalone trial

From the Git project to provision, use the absolute path to the built executable:

```sh
NODIA=/absolute/path/to/nodia/dist/nodia.cjs
"$NODIA" create demo --size medium
"$NODIA" ssh demo
"$NODIA" pause demo
"$NODIA" resume demo
"$NODIA" destroy demo
```

Names are unique per local user and accept 1–128 letters, digits, underscores or hyphens.
Destroy removes the VM and local identity. Save work before destroying. There is no
automatic backup, replacement, migration or multi-device handoff.

## Runtime and cost controls

Each VM starts with a 15-minute provider deadline. A client reports workspace
activity through the CLI. Each report of user input or active chat work keeps
that VM running for another 15 minutes, even across the four-hour limit.
Without client activity, guest builds can renew idle time only up to that
limit. Explicit extension adds four hours and keeps idle expiry enabled.
A resume from paused starts a new window. An SSH connection alone does not renew it. No client daemon or concurrency limit is
required. The managed hub gets the same initial timeout on its next start.
Nodia sets and verifies the deadline again on each successful create and resume.

| `--size` | vCPU | RAM | Disk | Estimated USD/hour |
| --- | ---: | ---: | ---: | ---: |
| small | 2 | 4 GiB | 20 GiB | 0.17 |
| medium (default) | 4 | 8 GiB | 20 GiB | 0.33 |
| large | 8 | 16 GiB | 40 GiB | 0.67 |

Estimates use [Luxor list prices](https://luxor.ai/pricing) before credits.
Use `nodia fleet` for actual resources, billed running seconds and total USD
when metering is available. Paused storage can still incur charges. On expiry
Luxor normally pauses a used VM. [Provider exceptions and retention limits](https://luxor.ai/docs/sandbox/sessions)
apply. Check the dashboard after outages or interrupted actions.

## JSON API v1

Run `node dist/nodia.cjs rpc` once per request. Send a single JSON object of at
most 1 MiB on stdin. Use the project directory as the working directory for creation.
Start with these read-only requests.

```json
{"version":1,"method":"capabilities"}
```

```json
{"version":1,"method":"workspace.identify","name":"demo"}
```

Success exits 0 with `{version: 1, ok: true, result}`. Failure exits 1 with a
safe error, for example

```json
{"version":1,"ok":false,"error":{"code":"stale_instance","remediation":"Refresh the workspace inventory.","retryable":false}}
```

Check the version, ignore unknown response fields, and branch on the code.
Inspect inventory before repeating any ambiguous write. See [the request
schemas](src/rpc.ts) for all required fields.

- `capabilities` reports the provider, login methods, pause and resume support,
  default size, size catalog with estimated USD per hour, and timing policy.
  `setup.status` includes these capabilities, readiness, `nextAction`, and
  whether changing credentials requires disconnecting hub users.
- `auth.login` accepts `login: {browser: true}` or `login: {token: "..."}`.
  Both login and logout require an explicit `disconnect` boolean. Keep tokens
  off command lines and out of logs. Obtain user consent for `acceptPlugin`
  before `setup.install` and for both `acceptPlugin` and `acceptCharges`
  before `setup.prepare`.
- `workspace.create` takes a target, a unique operation ID per attempt, and
  an optional size. Persist the resulting `workspaceId` and `instanceId`.
  A stable client name maps to the same logical ID as its legacy directory.
  After destroy, use that ID to create fresh compute. This does not restore files.
- `workspace.connect`, `workspace.pause`, `workspace.resume`, and
  `workspace.destroy` require a target and the current instance ID as
  `expected`. Connect returns SSH metadata without resuming a paused machine.
  `workspace.cancel` takes the original target and `operationId` if the
  create result was lost. A busy workspace can be retried after the lock clears.

```json
{"version":1,"method":"workspace.create","target":{"name":"demo"},"operationId":"attempt-1"}
```

```json
{"version":1,"method":"workspace.pause","target":{"workspaceId":"ws-2a97516c354b68848cdbd8f5"},"expected":"box.sandbox"}
```

Use `workspace.list` for read-only inventory. Send `fleet.tick` with an
`active` array of instance IDs on startup and after each returned `nextTickMs`.
A null interval means to wait for a lifecycle or activity event. Set `known`
when the client has saved machines. Only report recent input or ongoing work.
Nodia renews those instances before inventory. For an immediate heartbeat
without a scan, use `workspace.activity` with the same array. Check `pending`
for unconfirmed activity. Fleet results can report partial failures through
`error` and `failures` even when the request succeeded. Display the returned
`warning`, `deadline`, and allowed actions. Use `fleet.pause`, `fleet.pauseAll`,
`fleet.reconnect`, `fleet.extend`, and `fleet.destroy` with the fields described below.

### Legacy fleet CLI

Send one JSON request on stdin to `nodia fleet --stdin`. Use the opaque IDs
from creation or inventory. Responses include `machines` and an `error` flag
for partial failures. Times are Unix milliseconds. Examples use placeholder IDs.

- `{"action":"list"}` reconciles the local records, hub and provider without changes.
- `{"action":"tick","active":["box.sandbox"]}` reports recent work. Call at startup
  and about every 30 seconds while running, even when `active` is empty. Near
  idle expiry Nodia checks for common build tools in the guest. Custom workloads
  should report activity directly. Send active IDs only for live work or recent
  input. Merely having an open chat does not count. Warn users when `deadline`
  is within two minutes.
- `{"action":"extend","id":"box.sandbox","limitAt":1800000000000}` requires the
  last observed limit to prevent duplicate extensions.
- `{"action":"pause","id":"box.sandbox"}` pauses one VM. `{"action":"pauseAll"}`
  pauses verified, locally managed instances.
- `{"action":"reconnect","id":"box.sandbox"}` recovers a matching completed
  job or reconnects a saved VM and may resume paid compute. Run
  `nodia attach MACHINE --expect box.sandbox` with the returned machine name.
- `{"action":"destroy","id":"box.sandbox"}` permanently removes a verified VM.
  Confirm the ID first. Reconciliation never deletes infrastructure automatically.

Treat conflicting identities, missing local evidence and uncertain submissions
as read-only. Check AgentBox and Luxor before removing a pending local record
or retrying a create. A stopped hub must be restarted with `nodia setup`.

## Legacy lifecycle CLI

Run the CLI in the project directory. On success, `create` and `resume` print one JSON
object with an opaque `id`, the remote `directory` and an `ssh` object containing
`host`, `port`, `user`, `identityFile` and `proxyCommand`. Use the identity exclusively
and keep host key checking enabled. Treat the proxy command as trusted local code.

Store the ID and pass it as `--expect ID` after the name on subsequent commands,
for example `pause demo --expect "$ID"`. This prevents stale clients from controlling
a replacement under the same name. Errors go to stderr with a nonzero exit code.

## Transport and recovery

- Only AgentBox provisions and removes machines. Nodia uses the authenticated Tenki
  process stream for guest setup and as an OpenSSH ProxyCommand. Each connection runs
  an inetd-mode sshd, with no public SSH listener. The guest needs the tenki account,
  passwordless sudo, Git and openssh-server. Use only a trusted guest image.
- Local keys and operation IDs live under `~/.nodia/`. The guest's public host key
  is pinned in `~/.ssh/known_hosts` under a per-sandbox .invalid alias. Historical
  public key entries remain after destroy. No private keys or tokens go into CLI output.
- A create failure after the hub returns a job ID triggers cancellation or cleanup.
  If the hub becomes unreachable or the process is killed, inspect AgentBox jobs,
  boxes and the provider inventory before retrying. Keep the local state until the VM
  is confirmed gone. A lost HTTP response can mean a create succeeded remotely.
- Pause disconnects SSH. Resume targets the original sandbox and refuses a replacement.
  The provider's session and retention limits apply.
