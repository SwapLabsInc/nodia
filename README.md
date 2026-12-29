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
You may need to log in inside the VM. Claude memory synchronization is outside this trial.

## Standalone trial

From the Git project to provision, use the absolute path to the built executable:

```sh
NODIA=/absolute/path/to/nodia/dist/nodia.cjs
"$NODIA" create demo
"$NODIA" ssh demo
"$NODIA" pause demo
"$NODIA" resume demo
"$NODIA" destroy demo
```

Names are unique per local user and accept 1–128 letters, digits, underscores or hyphens.
Destroy removes the VM and local identity. Save work before destroying. There is no
automatic backup, replacement, migration or multi-device handoff.

## Client integration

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
