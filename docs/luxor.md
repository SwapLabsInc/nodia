# Luxor and AgentBox

This guide covers the managed VM provider. Start with the [portable workspace CLI](../README.md). Run build and setup examples from the Nodia checkout.

## Optional release image

A trusted release job can use a dedicated Luxor workspace to prepare a clean
base once per recipe. This incurs builder and storage charges. Install
`@madarco/agentbox@0.38.0`, `@luxorai/agentbox-provider@0.3.1` and
`@tenkicloud/sandbox@1.15.0` in an isolated tools directory with
`npm install --prefix "$TOOLS" --ignore-scripts`. Set `LUXOR_AUTH_TOKEN`
from a publisher secret for the image step only. Set `NODIA_IMAGE_NAMESPACE`
to its registry namespace and `NODIA_IMAGE_VISIBILITY` to `private` unless
the image is intended for other workspaces. Use an empty home directory.

```sh
node release-image.mjs "$TOOLS" "$RUNNER_TEMP/nodia-image.json"
node build.mjs dist "$RUNNER_TEMP/nodia-image.json"
```

The recipe installs generic AgentBox assets and tools. It skips the personal
configuration upload. The release embeds a verified immutable registry reference.
Never publish an existing personal base, repository checkout or session checkpoint.
A trusted client build may set `NODIA_IMAGE_STEPS` to a JSON array of
`{name, command}` objects for both build commands. These commands run in
the image builder and contribute to the recipe version. Keep secrets out of them.
A verified local base still takes precedence. Without a prebuilt image, the
client can offer recovery or a separately approved personal build.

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

The Luxor provider requires the `tenki` guest account. Nodia applies a checksum-guarded
compatibility patch to its own provider 0.3.1 installation so new builders request
Luxor base v1. The v2 default uses `sandbox`. This leaves workspace defaults,
explicit registry images and existing snapshots unchanged.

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

## Legacy Luxor trial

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
Destroy removes the VM and local identity. Save work before destroying. Checkpointing and replacement require explicit requests.
There is no automatic backup, migration or multi-device handoff.

## Faster launches for private repositories

Clients can ask once during setup. Read `launch.acceleration` from
`setup.status`. An absent field means unavailable. An `enabled` value of
`null` means the user has not decided. Explain the proxy, private snapshot
access and builder/storage charges below, then send `setup.acceleration`
with the returned `revision` and an explicit boolean `acceptProxyAndCharges`.
Refresh status after a stale revision. Decisions are local to this computer
and the selected Luxor workspace. A new workspace requires a new decision.
Choosing standard launches stops automatic cloning, cache use and renewals.
Existing snapshots expire on their own or can be removed immediately.

For clean, eligible projects with acceleration enabled, the first launch
tries a cloud clone. After the second successful creation, Nodia can start
a separate builder in the background. A local lock and attempt record
prevent duplicate charges across checkouts of the same GitHub repository
in this Luxor workspace. A failed or uncertain build blocks further
automatic attempts. Check Luxor before explicitly preparing a replacement.
The builder has a 45-minute provider limit. Each successful cache hit
renews its expiry to seven days after use. A changed base or dependency
inputs can trigger a replacement. Restores and resumes do not count.

Only send `trustedRepository: true` with `workspace.create` when the user
has granted repository-wide trust. Nodia only installs dependencies
automatically for those projects with a supported lockfile. Other projects
can still use a source-only cache.

For manual controls run these from the Git root. Set `NODIA` to the absolute
path of your built or bundled `nodia.cjs`. Disabling cloud clones for this
checkout overrides workspace acceleration for Git credential injection.

```sh
node "$NODIA" cache status
node "$NODIA" cache enable-cloud --accept-proxy
node "$NODIA" cache disable-cloud
```

Cloud clone requires a GitHub.com origin and Luxor session credential
injection. This allows Luxor to intercept HTTPS traffic for the session.
The worker reads a noninteractive host HTTPS credential for GitHub or uses
the active `gh` token. Luxor receives that credential and substitutes it only
on the repository's Git discovery and fetch requests. The guest gets a
placeholder. Nodia verifies HEAD and revokes the grant before handing off.
If revocation cannot be confirmed, provisioning stops. The grant is for
initial checkout only. SSH keys stay on the host. With SSH-only access,
unsupported injection or a rejected clone, AgentBox can transfer the local
checkout. Keep credentials out of origin URLs.

```sh
node "$NODIA" cache prepare --accept-charges
# Or include dependencies when preparing a trusted project
node "$NODIA" cache prepare --accept-charges --dependencies
node "$NODIA" cache remove
```

Preparation incurs **builder and storage charges**. It uploads committed
Git history to a clean builder in your Luxor workspace, then saves a
workspace snapshot for up to seven days. Only use a workspace whose members
may access that source. The snapshot may contain any secrets committed to
Git. It excludes local Git settings, agent sessions and uncommitted files.
Remove the current cache before replacing it. Dependencies require a pnpm
or npm lockfile and packages accessible without private registry credentials.
Lifecycle scripts are disabled. A changed manifest or lockfile bypasses
that dependency cache. Run any required build scripts after connecting.

Fresh launches prefer a compatible snapshot and use AgentBox to transfer
later commits. Otherwise they can clone in the VM if enabled. Both paths
require a clean, pushed GitHub checkout at the tracked default branch tip
(or a matching remote branch if origin/HEAD is unset), without submodules
or Git LFS. Other checkouts retain the host transfer path. Restoring a
workspace checkpoint takes precedence over these optimizations.

## Runtime and cost controls

**While this computer is on**, a client such as Orca reports activity every 30 seconds. User input or
an active chat keeps a VM running for another 15 minutes, even across the four-hour limit. A build in
the VM renews the idle time up to that limit. After 15 idle minutes the VM is paused, with a warning two
minutes before. Explicit extension adds four hours. A resume or reconnect by hand starts a new window.
An SSH connection alone does not renew it. This holds whether or not the local AgentBox hub answers.

With [phone access](access.md), terminals that a phone or `nodia agent` started count as well. Typing, and
Claude while it reports work, are worth 15 minutes each time, across the limit too. Claude in one step that
takes longer, and a command after `nodia agent --`, count like a build. Codex does not say when it works, so
without typing or a chat in Orca its VM is paused after 15 minutes.

**Once this computer is gone**, asleep or closed, nobody decides any more, and the provider pauses the VM
at its own deadline: 4 hours after the last check, or the time you choose.

```sh
nodia away          # the choice, and what it can cost
nodia away 2h       # 15m, 1h, 2h, 4h, 8h or 12h
```

An idle VM is billed for that time too: a medium one costs about $1.33 in 4 hours and $3.99 in 12. A VM
made from the command line without a client that reports activity runs for the chosen time as well. When
this computer comes back, each VM whose time ran out meanwhile gets two minutes, once, in which its chats
can reconnect. With [phone access](access.md) the VM is asked first, and an agent that reported work or
somebody who typed on a phone in the last 15 minutes keeps it running, across the limit too. A choice that cannot be read never counts as "no limit": creating and
resuming stop until you choose again, and running VMs keep the 15-minute rule.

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

## Typed client and workspace recovery

Build once, then import `@swaplabs/nodia/sdk` from the local package or load
`nodeClient` from the same `dist/nodia.cjs` you bundle. The SDK runs one RPC per
call. Use `createClient(transport)` for a custom subprocess runner. The transport
receives JSON for stdin and returns `{ stdout, code }`. A rejected RPC raises
`NodiaError` with a safe `detail` object. No IDE, server or global install is needed
to use the client. Provisioning requires the local AgentBox hub.

```ts
import { nodeClient } from '@swaplabs/nodia/sdk'
import { randomUUID } from 'node:crypto'

const call = nodeClient('/path/to/nodia.cjs', { cwd: '/path/to/project' })
const target = { name: 'demo' }
const { workspaceId } = await call({ method: 'workspace.identify', ...target })
const inventory = await call({ method: 'workspace.list' })
const current = inventory.machines.find(vm => vm.current && vm.workspaceId === workspaceId)
if (!current?.instanceId) throw new Error('Check workspace inventory')
const expected = current.instanceId
const review = await call({ method: 'workspace.review', target, expected })
```

**Before destruction**, stop edits and builds. Normal destroy and cancellation of
a completed create refuse dirty, untracked or stashed changes, commits outside
remote-tracking refs and inconclusive checks across linked Git worktrees.
Resume paused VMs for inspection. Git checks use the last fetched remote refs
and exclude ignored files. They cannot prevent writes after inspection or
recover a worktree an IDE deleted first. Save other files separately.
`fleet.discard` with the exact instance `id` and `confirmLossOfWork: true`
permanently bypasses inspection, including for a retained paused predecessor.
Only use it after reviewing backups and verifying the instance.

**Access.** `credentials.status` takes the same target and expected ID and
returns the host Git broker mode, guest Claude and Codex status, and suggested
login commands. A configured broker does not establish repository permissions.
Run interactive commands in the indicated terminal. Never pass Git tokens to
Nodia. For a trusted new workspace, `workspace.create` optionally accepts
`borrowing: { agents: ['codex'], acceptCredentialAccess: true }`. Select
`claude`, `codex` or both only with informed approval. AgentBox can copy a
reusable host login into the guest and sync it to configured credential storage.
Verify the guest status after creation. To refresh an already borrowed default
login after host sign-in, use `credentials.renew` with `target`, `expected`,
`agent` and `acceptCredentialAccess: true`. The request targets one running box
on the pinned hub version. Guest sign-in remains available if seeding fails.

**Selected accounts.** An IDE can install its selected Claude Code or Codex
subscription after creation and reconnect the same running VM later. Ask for
explicit approval per agent. For remembered choices, bind the project, its
origin, and the selected identities to the provider workspace. Compare
`setup.status.launch.accessScope` with the `workspace.create` result before
sharing. This value identifies the Luxor workspace without exposing its ID.

Send `credentials.install` using the SDK or RPC stdin with `target`, the exact
`expected` instance ID, `acceptCredentialAccess: true` and one `login` object.

- Claude requires `agent: 'claude'`, `email`, `accessToken` and `expiresAt` in
  milliseconds. Include `scopes`, `accountUuid`, `organizationUuid` and `subscriptionType`
  when available.
- Codex requires `agent: 'codex'`, `email`, `accountId`, `idToken` and
  `accessToken`.

The request does not accept refresh tokens, API keys or whole credential files.
The guest writes private login files in the VM user's home and checks local CLI
status before returning `{ verified: true }`. This does not prove that a
provider will accept an inference request. Code in the VM can use the shared
account until expiry. Private checkpoints can retain it. Images and repository
cache builders never receive these requests. Reconnect after expiry and reopen
any sessions still using an earlier login.

**Git relay.** Nodia installs its Git wrapper on creation, resume and fleet
reconnect. The managed AgentBox hub resolves the registered origin on the
host, including branch queries and same-name pushes from linked worktrees.
Other destinations and unsupported push options are rejected. A workspace
check runs `nodia-git-check` inside the checkout. It probes fetch and, when
available, GitHub repository write permission without publishing a branch.
Branch protection and hub approvals still apply.

When `setup.status.launch.relayUpdate` is true, ask before disconnecting hub
users. Send `setup.updateRelay` with the current launch `approval` and
`acceptDisconnect: true`. Resume or reconnect existing VMs to update their
guest wrapper. Nodia only restarts its own managed hub. External AgentBox
installations lack the managed worktree and reference extensions.

**Paid recovery.** A checkpoint can contain credentials, ignored files,
agent history and SSH keys. Keep it private. Allow space for a second checkout.

```sh
nodia checkpoint create --accept-snapshot        # of this project's running VM
nodia checkpoint list                            # --all shows every VM that has checkpoints
nodia pause
nodia checkpoint restore cp-… --accept-charges   # starts a new VM, the old one stays paused
nodia checkpoint delete cp-… --confirm
```

Pass `--name NAME` or `--workspace ws-…` for another workspace, such as one that Orca made. Without its
flag each command explains itself, contacts nothing and exits 2. The same `restore` always returns the VM
that it made. After a refusal you can simply run it again. After an unknown outcome Nodia waits a few
minutes and looks for the VM first. `--again` makes another VM from the same checkpoint.

Over the API, after approval, create a checkpoint on a running VM and inspect
`checkpoint.list` with the same target. Pause the source before restoring.

```ts
const { ref } = await call({ method: 'checkpoint.create', target, expected,
  acceptSnapshot: true })
await call({ method: 'workspace.pause', target, expected })
// Persist the operation ID before submitting. Confirm charges and snapshot trust first.
const operationId = randomUUID()
const next = await call({ method: 'workspace.restore', target, expected,
  ref, operationId, acceptCharges: true, acceptSnapshot: true })
```

Reopen SSH using the returned connection and store the new instance ID.
The workspace ID stays stable. AgentBox restores a snapshot on a new VM and
may overlay the host checkout. Nodia verifies and restores a private copy of
`/workspace` inside the VM and rotates SSH keys before switching the local
mapping. The previous VM stays paused and can still cost money. Validate work,
agent memory and access before retiring it. A failed or interrupted operation
can leave an unattached VM. Inspect inventory before retrying, and reuse the
same restore operation ID. A completed replay returns the same replacement.

The private catalog under `~/.nodia/continuity` and the original host project
must remain available. After deliberate destruction, use the saved checkpoint
and its exact source ID for recovery. To delete a checkpoint, call
`checkpoint.remove` with `target`, `ref` and `confirm: true`. Removing a VM
does not delete checkpoints. Only AgentBox manages cloud snapshots and
agent history. This flow does not restore live processes.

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
schemas](../src/contract.ts) for all required fields.

- `capabilities` reports the provider, login methods, pause and resume support,
  default size, size catalog with estimated USD per hour, and timing policy.
  For a signed-in account, `setup.status` can return `launch` with available VM
  sizes, observed network restrictions and an image choice. Present the plan
  before creation. Request consent for installation, a paid build or reuse of a
  discovered image, which can include personal settings. Pass the plan through
  `workspace.create` as `setup: { approval: launch.approval, acceptPlugin: true, acceptCharges: true }`.
  Refresh the plan after `plan_changed`. The Node SDK reports progress via
  `onProgress`. Only the final JSON result goes to stdout.

  `launch.approval` also covers `launch.awayMs`, how long the VM may run after
  this computer goes away. `launch.notes` are the sentences to show before
  creating, `launch.consent` the text to confirm (absent when there is nothing
  to confirm), and `launch.blocked` why it cannot start and which method helps.
  Sizes carry a ready `label` and `summary`.

  `setup.status` includes these capabilities, readiness, `nextAction`, and
  whether changing credentials requires disconnecting hub users. Without a
  plan, and unless a login is needed, `remediation` says what to do.
- `settings.list` returns what a person can choose, each with a label, details,
  value, revision and choices. `settings.set` takes `id`, `value`, the
  `revision` that was shown and `accept: true`, which accepts what `detail`
  says. An empty value means that the saved one is damaged. Choosing repairs it.
  `power.get` and `power.set` reach the running time alone.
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

Rows carry `label`, the name a person gave the workspace, `stateLabel` in words and,
for a VM that can be reached now, `sshCommand`.

### Orca recipe

`node nodia.cjs` without arguments and with `ORCA_VM_MODE` set to `create`, `suspend`,
`resume` or `destroy` speaks Orca's recipe protocol. The context comes in
`ORCA_VM_INSTANCE_ID`, `ORCA_WORKSPACE_NAME` and, for a create, `ORCA_NODIA_LAUNCH`:
JSON with the optional fields `size`, `approval`, `awayMs` and `trustedRepository`.
The lifecycle payload comes on stdin, one JSON result goes to stdout for create and
resume, and stderr has progress and fixed sentences only. A create makes its plan again
and stops with `plan_changed` before anything is charged when the approval is not that
plan's, or is missing and the plan needs consent. In the VM, `/usr/local/bin/nodia-doctor`
prints finished checks of Git access as one line of JSON.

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
