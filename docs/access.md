# Phone access: protocol and trust

How a paired phone finds, opens and, where allowed, wakes Nodia workspaces while the computer that
created them is off. `src/access/protocol/` is the executable form of this document.

## Parties

| Party | Holds | Runs |
| --- | --- | --- |
| Owner | Owner key, routing key, inventory, membership | On the owner's computer, on demand |
| Runtime | Its own node key, one sealed copy of every envelope | In each enrolled, running workspace |
| Phone | A device key it cannot export, its last directory | Only while in use |
| Relay | Live routes, in memory | Where the operator hosts it |
| Lifecycle authority | Its own key, provider credential, leases, operations | Independently of the owner and phone |

The owner key signs membership and inventory. Nothing else can admit a device, bind a workspace to an
instance or change what a phone sees. A runtime speaks for its own current incarnation only.

## Encrypted channel

Noise XX (`Noise_XX_25519_ChaChaPoly_SHA256`) from `@libp2p/noise`, with libp2p's identity binding: an
Ed25519 key signs the Noise static key. Every session has fresh static and ephemeral keys, so a stolen
identity key does not open recorded traffic. The prologue fixes the protocol version.

Orca's v2 channel was audited and not reused. Its host key is a long-lived Diffie-Hellman key, so
recorded sessions depend on it staying secret. Its wire format names Orca roles, and it brings about
2,450 lines with it. libp2p's binding also needs only a signature from the identity key, which lets a
browser use a non-exportable WebCrypto key.

The opener pins the key it expects. Its first message, `hello`, names the surface and the audience, and
the network and target where the opener knows them: always the target when it opens a workspace, never
when it only compares directories. The responder checks whatever is named before it answers `welcome`. Requests
travel one way, from the opener. The responder checks the caller's permission again on every request.
Methods, callers, parameters and results are the tables in `schema.ts`. There is no generic exec, file,
proxy or RPC method.

## Directory

One **snapshot** is a signed manifest and one sealed envelope for each reader.

- The manifest holds network, epoch, revision, issue and expiry times, device keys with scopes, node
  keys, revoked keys, and the digest of every envelope. Replicas read this much.
- An envelope is HPKE (RFC 9180, X25519, HKDF-SHA256, AES-256-GCM), bound to its network, epoch,
  revision and reader. Devices get rows. Runtimes get their own target and routes. The authority gets
  provider bindings. A replica cannot read another party's envelope.
- `supersedes` decides convergence. A higher revision in the same epoch replaces a lower one. Two bodies
  for one revision are a conflict and neither replaces the other. Another epoch is a trust reset, and
  needs a new enrollment.
- A replica acknowledges only after an atomic write to disk.
- Rows carry **observed state** with source and time, **capabilities**, and the current target.
  Reachability is what the phone finds out by connecting. Authorization is the manifest. Freshness is
  the revision's age. The four are never merged into one status.

A **target** is `{workspace, incarnation, generation}`. The workspace ID is logical. The incarnation is
an opaque hash of the provider identity. Replacement raises the generation, retires the old node key and
leaves a tombstone. A recreated name is a new workspace.

## Access window

An approved device keeps access while the owner is offline until `until` in the manifest: 7 days by
default, 30 at most. Each owner publication renews it. Runtimes enforce it against a clock that never
runs backwards and re-check membership at least every 5 minutes on open attachments. Waking compute
always needs the authority to verify current membership at that moment.

Revocation removes the device, lists its key as revoked, and gives hosts a signed denial list for the
relay. A runtime ends live access on receipt. Until every runtime has acknowledged the revision, the
owner shows the revocation as pending. That includes a workspace you excluded and that has not heard so
yet. A sleeping runtime learns of it from the owner or a sibling after waking, usually at once and within
about 20 minutes, and the window above bounds the rest. A machine that a restore replaced is no longer
counted. Destroy it once you do not need it.

## Relay

`nodia-relay` forwards ciphertext between peers of one route. It has no storage and no accounts.

- A **route** is the hash of a routing key that only the owner holds. A **ticket** signed by that key
  names one peer, one role and an expiry. The peer signs a nonce from the relay together with the address it
  dialled. The relay knows its own addresses (`--url`) and refuses a proof made for any other.
- Hosts register by connecting. A device asks for live hosts, then opens a circuit to one of them. After
  a restart the relay knows nothing until hosts reconnect, which they do with full jitter.
- Transport is WSS on `/v1/connect`. Where upgrades fail, the same frames go through ordered POSTs and a
  cursor-based long poll. Bearer values travel in headers, never in a URL.
- A page may only register as a device, and only from a configured origin.
- A **direct** route is the same relay code embedded in one runtime, limited to that runtime. It never
  forwards for a sibling.

The relay operator can see IP addresses, timing, sizes, the opaque route, peer keys and roles, and which
peers talk. It can drop traffic. It cannot read content, add a member, impersonate a peer or wake
anything. Replicas see device and node keys, scopes and how many there are.

## Pairing

1. `nodia pair` starts a local broker that outlives the command and exits when the invitation ends. It
   registers a mailbox with the relay on a route of its own, which no phone or workspace can see.
2. The QR code links to the app with the invitation in the URL fragment: relay, mailbox, owner key and a
   one-time secret. The app scrubs the fragment immediately. The typed code derives the mailbox alone, so
   that path relies on the comparison in step 4.
3. The phone opens a channel to the owner key, commits to a nonce, receives the owner's nonce and then
   reveals its own.
4. Both screens show six digits derived from both nonces and both keys. Because the phone committed
   first, neither side can search for a match. The owner confirms on the computer that started pairing.
5. The first approved key consumes the invitation. The same key may ask again after a lost reply.

## Lifecycle

The authority owns one lease per generation, with an epoch that fences every writer. It records an
operation before it submits anything, submits once, and re-reads the provider before it reports an
outcome. Opening the app, listing, polling and attaching never start compute.

Unattended wake is off for Luxor. `ResumeSessionRequest` in SDK 1.15.0 carries no deadline, and the
documentation does not say how an elapsed one is treated on resume. Turning it on needs a live test that
proves a bound which survives a crash straight after resume.

Existing leases already set a provider deadline, `sticky: false` with a `maxDurationMs` of at most the
idle interval. Luxor documents that a used session is paused at that deadline and a never-used or
tailnet-attached one is terminated.

## What it costs to run

Measured on Linux x64 with Node 24. The first two numbers are proportional memory, which leaves out what
Node processes share.

| | |
| --- | --- |
| Runtime in an idle workspace | 32 MB, 0.3 % of one core, no relay traffic between heartbeats |
| Each open terminal | 32 MB, up to 1 MB of scrollback included |
| Program copied into a workspace | 1.1 MB |
| Directory copy with one phone | 6 KB for 1 workspace, 28 KB for 50 |
| A short command and its output | about 630 bytes through the relay |
| Reachable again after a relay restart | 65 to 440 ms in five tries |

## Limits worth knowing

- A clone of a machine is refused by comparing host name, machine ID and hardware ID. A clone that keeps
  all three cannot be told apart. Restore through Nodia, which retires the old identity.
- Programs in a workspace run as the same user as its runtime. They can read its keys and pretend to be that
  one workspace, including its reports of work. They cannot act for another workspace or a phone.
- A clock that was far ahead when a workspace started keeps access closed there until it is enrolled again.
- Restarting a container ends its programs. They are shown as cut off, and Nodia starts the runtime again
  the next time it syncs.
- Right after a machine is paused the relay may list it for up to a minute, and opening it then waits.
