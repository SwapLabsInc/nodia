# Tether

A local bridge from Orca's Cloud VM recipes to AgentBox and Tenki (Luxor).
The first version handles one Git repository and one disposable Linux VM per workspace.
It builds a standalone Node executable. There is no Tether daemon or global Tether install.

## Build

Use macOS or Linux with Node 24, pnpm 12.18 and OpenSSH. From this checkout:

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/tether.cjs --help
```

From the **primary checkout** of the SwapLabs Orca fork containing the Tether recipe:

```sh
pnpm build:tether /absolute/path/to/tether
orca vm recipe doctor tether-tenki --repo-path "$PWD"
```

The second build writes a self-contained executable to Orca's ignored
`dist/tether/tether.cjs`. Keep that path and Node available for reconnects.
This is a repository recipe, not part of the packaged desktop app.
Repeat the build after pulling changes or cleaning dist.

## Before provisioning

Use a trusted test repository and a local [AgentBox hub](https://agent-box.sh/docs/api).
The adapter targets AgentBox 0.38.0, the [Luxor plugin](https://github.com/LuxorLabs/tenki-agentbox-provider)
0.3.1 and the Tenki SDK version in the lockfile. Register the plugin, set
`LUXOR_AUTH_TOKEN` in the owner's private `~/.agentbox/secrets.env`, and start the local hub.
Keep credentials outside both checkouts. Preparing the image and creating VMs incur provider charges.

```sh
agentbox plugin add @luxorai/agentbox-provider
agentbox prepare --provider tenki
agentbox hub start --local --no-open
node dist/tether/tether.cjs doctor
```

The last command runs from Orca. It checks for a provider token and a registered
provider on the local hub. It does not validate the token remotely or bake an image.
The hub token comes from `~/.agentbox/hub/token`. The loopback port defaults to 8787
and can be set via `AGENTBOX_RELAY_PORT` in the launching environment.

Enable Cloud VM in Orca, then pick **Tenki via Tether** in Run on. Orca invokes the
same executable for all four steps. AgentBox clones the project into `/workspace`.
Review the local tree before creating a box because AgentBox can include local edits.
Orca creates its own linked worktree and manages its own SSH runtime. The adapter
requests a plain box so AgentBox does not launch a second coding agent. Agent login
and Claude memory synchronization are outside this first trial.

## Standalone trial

From the Git project to provision, use the absolute path to the built executable:

```sh
TETHER=/absolute/path/to/tether/dist/tether.cjs
"$TETHER" create demo
"$TETHER" ssh demo
"$TETHER" pause demo
"$TETHER" resume demo
"$TETHER" destroy demo
```

Names are unique per local user. CLI handles and Orca instance IDs are separate.
Destroy removes the VM and local identity. Save work before destroying. There is no
automatic backup, replacement, migration or multi-device handoff.

## Transport and recovery

- Only AgentBox provisions and removes machines. Tether uses the authenticated Tenki
  process stream for guest setup and as an OpenSSH ProxyCommand. Each connection runs
  an inetd-mode sshd, with no public SSH listener. The guest needs the tenki account,
  passwordless sudo, Git and openssh-server. Use only a trusted guest image.
- Local keys and operation IDs live under `~/.tether/`. The guest's public host key
  is pinned in `~/.ssh/known_hosts` under a per-sandbox .invalid alias. Historical
  public key entries remain after destroy. No private keys or tokens go into recipe JSON.
- A create failure after the hub returns a job ID triggers cancellation or cleanup.
  If the hub becomes unreachable or the process is killed, inspect AgentBox jobs,
  boxes and the provider inventory before retrying. Keep the local state until the VM
  is confirmed gone. A lost HTTP response can mean a create succeeded remotely.
- Pause disconnects SSH. Resume targets the original sandbox and refuses a replacement.
  The provider's session and retention limits apply.
