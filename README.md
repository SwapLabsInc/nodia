# Nodia

Run a Git project in a disposable development workspace from a terminal, an IDE, or an agent.
Start locally with Docker, bring a machine you already have over SSH, or provision a managed
Luxor VM through AgentBox. The same CLI and TypeScript client work across providers.
Nodia keeps its registry on your machine. Docker and SSH work without an account or a Nodia server.
You can also [keep working from your phone](#keep-working-from-your-phone).

| Provider | Where the project runs | Pause and resume | Requirements |
| --- | --- | --- | --- |
| `docker` (default) | A new local Linux container | Freeze, unfreeze or start a stopped container | Docker CLI and a local Unix socket |
| `ssh` | A private directory on an existing machine | Unavailable on a shared host | Trusted OpenSSH alias or `user@host`, Git, tar and a POSIX shell |
| `luxor` | A paid Linux VM with AgentBox | Provider pause and resume | [Login and one-time setup](docs/luxor.md#connect-tenki), approved charges |

## Try it locally

On macOS or Linux, use Node 24, pnpm 12.18, Git and tar. Build from this checkout.
The shell function below makes the CLI available for the rest of the terminal session.

```sh
pnpm install --frozen-lockfile
pnpm build
NODIA="$PWD/dist/nodia.cjs"
nodia() { node "$NODIA" "$@"; }
nodia providers
```

Switch to the root of a Git project with at least one commit. With Docker running, try the following.

```sh
nodia init                 # optional, creates nodia.yaml without replacing an existing file
nodia up
nodia run git log -1 --oneline
nodia shell                # exit to return to the host
nodia pause
nodia ls
nodia resume
nodia destroy --confirm    # deletes the workspace and changes stored only there
```

`nodia run "npm ci && npm test"` runs a shell script. Multiple arguments are passed as literal
words, so `nodia run npm test -- --watch` preserves the command's flags. The CLI returns the
guest exit code. `nodia ssh` is an alias for `nodia shell`. Docker uses `docker exec` directly.

**Your source stays separate.** Docker and SSH get a shallow copy of committed HEAD with up to
100 levels of history, on branch `nodia-base`. This works for a private repository you have already
cloned. Nodia sends no origin URL, local Git configuration, uncommitted edits, untracked files
or SSH agent. Review committed history before sending it to another machine. Submodule contents
and Git LFS objects are not transferred separately. There is no live sync. Save or push your
changes from inside the workspace before destroying it. Configure a remote and login there if needed.

## Choose a provider

Each example uses a different name so the workspaces can coexist.

```sh
nodia up --name laptop --provider docker
nodia up --name build --provider ssh --host devbox
nodia run --name build uname -a
nodia shell --name build
nodia destroy --name build --confirm
```

For SSH, first verify the host key and configure noninteractive authentication in OpenSSH.
Use an alias for custom ports or usernames. Nodia checks the recorded host key and disables
agent, X11 and port forwarding. Files live under `$HOME/.nodia-<workspaceId>/repo`.
**SSH uses the remote account's permissions.** Choose an isolated account for untrusted work.
Destroy verifies the ownership marker and deletes the workspace directory. It never shuts down
the host or reverts changes made elsewhere on it.

For Luxor, [set up the provider](docs/luxor.md#connect-tenki) before creating a workspace.
Image preparation, compute and storage can incur charges.

```sh
nodia login tenki --browser
nodia setup
nodia status --json
# If a base is missing, review the paid setup step in the guide first.
nodia up --name cloud --provider luxor --size small --accept-charges
nodia run --name cloud git status
nodia pause --name cloud
nodia resume --name cloud --accept-charges
nodia destroy --name cloud --confirm
```

Sizes are `small`, `medium` (default) and `large`. Luxor retains its own Git checkout,
credential, lease and unsaved-work protections. A standalone shell does not report chat
activity to the VM lease. See [runtime and cost controls](docs/luxor.md#runtime-and-cost-controls).

## Project configuration

`nodia.yaml` is optional. Nodia reads it from the checkout root on first creation.
This example runs two commands on any provider.

```yaml
version: 1
setup:
  - corepack enable
  - pnpm install --frozen-lockfile
```

For Docker you can add the following top-level fields. The example uses the default
image and limits, and publishes port 3000 on the host's loopback interface.

```yaml
workspace:
  image: node:24-bookworm
  cpu: 2
  memory: 4GB
ports: [3000]
```

Review the file and the code it calls, then run `nodia up --trust`. Image, resource,
port and setup settings require that explicit approval. Use `nodia up --ignore-config`
to skip the entire file. Unknown fields are rejected. A repository cannot choose a
provider, SSH destination, credential grant, host mount, or paid VM size.

- Setup runs in order, once on creation, with a separate shell per command. A failed
  setup stays available for inspection with `nodia run`. Nodia never retries setup automatically.
- Docker images need `/bin/sh`, `sleep`, Git, tar and a writable `/workspace`. Nodia overrides
  the entrypoint. CPU accepts 1–32, memory accepts 1GB–64GB, and up to 32 TCP ports can be
  mapped to the same local port. Bind services to `0.0.0.0` inside the container.
- SSH and Luxor reject Docker settings. For a file shared across providers, use only `version`
  and `setup`. Provider-specific lifecycle policies remain outside the repository.

## Names, recovery and deletion

`nodia ls --json` reads the last recorded state without contacting any provider.
Names default to the Git directory name with unsupported characters replaced by underscores.
Implicit selections also check the project's absolute path. Use `--name NAME` to select a
registered workspace explicitly from another directory. Names are unique per local user.

Repeated `up` returns the existing record. It never recreates, resizes, resumes or synchronizes
a workspace. Use `resume` for a paused workspace and a new name for a fresh copy. Pass
`--expect ws-…` from `ls` to guard a command against a replacement with the same name.
The older positional form `nodia ssh NAME` and related lifecycle commands still target legacy
Luxor workspaces. Use `--name` with the portable CLI.

Nodia reserves a record under `~/.nodia/workspaces/` before creating compute. A process
interruption can leave a record in `creating` or `setting-up`. Inspect the provider before
cleanup. Compare the ID with the Docker label `io.swaplabs.nodia.workspace`, the SSH directory
marker, or the Luxor inventory. After saving work, use `destroy --name NAME --confirm`.
If ownership cannot be verified, resolve the mismatch first. Deleting a registry file by
hand can leave resources running. The registry is local metadata, not a backup of guest files.

## Keep working from your phone

Pair a phone once and it can open your workspaces while this computer is off. Each running workspace keeps
an encrypted copy of your list and connects outward by itself, so no tunnel from this computer is involved.

```sh
nodia pair --relay https://relay.example.com/ --app https://nodia.example.com/
nodia agent claude          # start something both this computer and your phone can rejoin
nodia devices               # see phones, revoke one, or change what it may do
nodia access status
```

Nodia runs no service for this. Host [the app](apps/mobile/README.md) and `dist/nodia-relay.cjs` yourself.
The relay forwards encrypted traffic, needs no storage, and can see addresses, timing and sizes only.

| | Docker | SSH | Luxor |
| --- | --- | --- | --- |
| Open from a phone with this computer off | No, it runs here | Yes, while that machine is on | Yes, while the VM runs |
| Pauses by itself | No | No | At its deadline, 15 minutes after the last activity seen here |
| Stays up for an agent with this computer off | – | Always on | With a [lifecycle authority](docs/access-authority.md), not yet verified live |
| Start a paused one from a phone | No | No | Not yet, see the same page |

- **Opening a workspace gives the phone its shell.** It can run commands and use every login inside.
- Workspaces need Linux on x64 or arm64 with Node.js 22.15 or newer and util-linux.
- Only programs started with `nodia agent` or on the phone can be rejoined, not an existing terminal.
  Claude and `nodia agent -- COMMAND` report when they are working. Codex and plain shells do not.
- A phone keeps its access for 7 days after this computer last published. Using Nodia here renews it.
- `nodia access disable --confirm` revokes every phone and removes what Nodia added to your workspaces.

[How it works and whom it trusts](docs/access.md).

## Embed in an IDE or agent

Run `node build.mjs /path/to/output` from the Nodia checkout and ship the single
`nodia.cjs` file alongside Node. Clients such as Orca can build it directly.
Keep the executable available for Luxor SSH reconnects.

```js
import { nodeClient } from '@swaplabs/nodia/sdk'

const nodia = nodeClient('/absolute/path/to/nodia.cjs', { cwd: '/path/to/project' })
const providers = await nodia({ method: 'providers.list' })
const workspace = await nodia({ method: 'portable.up', provider: 'docker', name: 'demo' })
await nodia({ method: 'portable.pause', name: workspace.name, expected: workspace.workspaceId })
```

The SDK is available as a local package dependency. The standalone bundle also exports
`nodeClient` and `createClient` via CommonJS. Any other client can send one JSON v1
request to `nodia rpc` on stdin and read one response on stdout.

```sh
echo '{"version":1,"method":"portable.list"}' | nodia rpc
```

See the [portable request and result schemas](src/workspaces/schema.ts) for `providers.list`,
`portable.list`, `portable.up`, `portable.pause`, `portable.resume` and `portable.destroy`.
Lifecycle mutations require the expected workspace ID. Destroy also requires
`confirmLossOfWork: true`. Use the CLI for interactive streams.

Existing `workspace.*` and `fleet.*` methods continue to use the [Luxor integration](docs/luxor.md).
That guide covers release images, credential access, private repository acceleration,
checkpoints and recovery. The portable registry tracks workspaces created through `up`.
It does not import existing provider inventories, migrate workspaces or sync agent memory.
