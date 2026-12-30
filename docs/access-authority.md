# Lifecycle authority

`nodia-authority` holds the lease of the VMs you name while your computer is off. It keeps one running
while real work is active, pauses it when the work ends, and can start one paused VM that you confirm on
your phone. It is optional and needs a [relay](access.md#relay). Without it your VMs keep the deadline that
Nodia sets, which pauses them [4 hours](luxor.md#runtime-and-cost-controls) after your computer goes away
unless you chose another time, even if an agent is still working then.

## Status

| Capability | State |
| --- | --- |
| Lease, idle, budget, wake and recovery logic | Proven against a simulated provider with real processes and crashes |
| Independent idle control for Luxor | Written, never run against the live service. Needs `--accept-unverified-luxor` |
| Starting a paused Luxor VM | Refused. SDK 1.15.0 has no way to bound a resume in the same request |

To lift the last row, show on a disposable VM that a session resumed after its deadline has passed is
stopped again without any further request. Record what `timeoutAt` says right after the resume, kill the
client, and wait. Until then a crash straight after a resume could leave a VM running with nobody to stop it.

## What it can do if it is taken over

A Luxor key works for a whole workspace. It can list, start, stop and delete every VM there, and run
commands in them. That is far more than this service needs. Give it a Luxor workspace of its own, with only
the VMs it manages. It never sends the key anywhere except Luxor, and no phone, relay or VM ever sees it.

A VM can claim to be busy when it is not, because its own programs report the work. The budget you approve
is what limits that. It is absolute, and nothing a VM reports extends it.

## Set it up

On the machine that will run it, with `owner` and `network` from `nodia access status --json`:

```sh
node nodia-authority.cjs init --directory /data --owner=OWNER --network NETWORK
```

It prints its public keys. On your computer:

```sh
nodia access authority set --key=KEY --seal=SEAL --budget-hours 12 --lease-hours 4 ws-…
nodia access authority snapshot > snapshot.json
```

Give it that file once, so it learns which relay to use, then start it:

```sh
node nodia-authority.cjs apply --directory /data < snapshot.json
LUXOR_AUTH_TOKEN_FILE=/run/secrets/luxor node nodia-authority.cjs serve --directory /data \
  --provider luxor --accept-unverified-luxor
nodia access sync        # on your computer: hands the leases over once it has answered
```

Add `--wake` to `set` to let phones with that permission ask for a start. Update every Nodia and Orca that
uses this Luxor account first. Older versions do not know that somebody else can hold a lease.

## Run it on demand

`/data` holds its identity and its ledger, so it must be a durable disk, and only one copy may run.

```dockerfile
FROM node:24-bookworm-slim
COPY nodia-authority.cjs /app/
USER node
CMD ["node", "/app/nodia-authority.cjs", "serve", "--directory", "/data", "--provider", "luxor", \
     "--accept-unverified-luxor", "--http", "0.0.0.0:8080"]
```

A process that stays up checks every 30 seconds by itself. On a host that stops idle containers, have a
scheduler send `POST /tick` every minute with `Authorization: Bearer …`, where the SHA-256 of that token is
in `NODIA_TICK_TOKEN_SHA256`. Schedulers such as Cloud Scheduler or Cloud Tasks may deliver a call late or
twice. Both are harmless, because every check starts from what is true at that moment. While it is asleep,
phones cannot reach it and VMs cannot report work, so an always-on instance is the better choice if you
rely on it to protect long tasks. Each VM's own deadline still applies in every case.

## When your computer is back

Nodia leaves a handed-over VM alone. If you pause, resume, restore or destroy one, Nodia first asks the
authority to let go, then has it to itself for ten minutes. If the authority cannot be reached the command is
refused and nothing changes. Work that Orca can see keeps protecting the VM through the authority.

`nodia access authority remove` takes every lease back. If the service is gone for good, stop it, then add
`--force`.
