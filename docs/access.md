# Phone access: protocol and trust

How a paired phone finds, opens and, where allowed, wakes Nodia workspaces while the computer that
created them is off. `src/access/protocol/` is the executable form of this document.

## Parties

| Party | Holds | Runs |
| --- | --- | --- |
| Owner | Owner key, routing key, inventory, membership | On the owner's computer, on demand |
| Runtime | Its own node key, one sealed copy of every envelope | In each enrolled, running workspace |
| Phone | A device key it cannot export, its last directory | Only while in use |
| Relay, optional | Live routes, in memory | Where the operator hosts it |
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

Revocation removes the device, lists its key as revoked, gives hosts a signed denial list, and moves the
network to a new route. It goes out before anything else, over what is already known, and waits for no
machine that has nothing to do with it. Older routes stay valid for a while, each with its denials, so
that a phone that was closed at the time still gets in and the revoked one does not. A runtime ends live
access on receipt. Until every runtime has acknowledged the revision, the
owner shows the revocation as pending. That includes a workspace you excluded and that has not heard so
yet. A sleeping runtime learns of it from the owner or a sibling after waking, usually at once and within
about 20 minutes, and the window above bounds the rest. A machine that a restore replaced is no longer
counted. Destroy it once you do not need it.

## Addresses

Every runtime runs a small server of its own: the relay code below, limited to that runtime. A phone
dials it directly. It admits devices and the owner on any route its envelope still lists, siblings that
come to compare directories (never listed, never forwarded to), and pairing mailboxes with a pass.

| Workspace | Address | Made by |
| --- | --- | --- |
| Luxor VM | A public preview URL with a random name | Luxor `exposePort`. While the VM is paused it answers 404 |
| SSH machine | `https://MACHINE.NETWORK.ts.net:PORT`, reachable in that Tailscale network only | Tailscale Serve on the machine, forwarding to the container's reserved port. An older workspace without a container gets a free port there |
| Local container | The same, on this computer and only while it is on | Tailscale Serve here |
| Anything else | Your own | `nodia access direct ID --url URL --listen HOST:PORT` |

- Addresses exist only while a phone is paired or being paired. What Nodia is about to make is written
  down first, so that a crash cannot leave one behind unnoticed. They go when the last phone is revoked,
  when a workspace is excluded, replaced or destroyed, and on `disable` and `reset`. One that cannot be
  taken away now is tried again at every sync, and `nodia access status` counts them.
- `reset` first revokes every phone, as `revoke` does, ends every invitation, and waits for a pairing that
  is making something. That can take several minutes. It tries each address once, says how many stayed, and
  forgets them. A workspace that could not be reached may let a phone in for up to its access window. When
  a pairing does not end, reset stops and says so. The phones are revoked by then, and the records stay.
  While a lifecycle authority still holds leases, reset refuses and asks you to remove it first, unless
  the records cannot be read. Then it forgets the authority, which you have to stop where it runs.
- Nodia changes only what it made. A port that already serves something else is refused.
- All Luxor VMs also share one **home** address, at the newest running one that paired phones see, so that
  a phone that knows only paused VMs still finds the list. It is announced only while Luxor keeps its name the same.
- Every new container, here or over SSH, reserves one port from 20000 to 29999 on `127.0.0.1` for this.
  Nothing listens there until phone access is on. A container made before that has to be created again.
- With a relay configured, no new addresses are made, except at the workspace that `--via` names. That one
  and earlier ones stay for as long as a phone is paired.
- After signing in to another Luxor account, addresses in the old one can no longer be found or removed.
  Run `nodia access disable --confirm` first.

**What a public address exposes.** Anybody who finds it can open connections, and nothing more. Up to 64
connections that have proven nothing are held for three seconds each, the oldest makes room, and a paired
phone is never dropped for them. Whoever runs the proxy in front (Luxor, or Tailscale on your machine) sees
what a relay operator sees. TLS ends there, the encrypted channel does not. A hostile address can make
the computer that dials it hold one message of about 120 MB before it gives up.

Runtimes compare directories when they start, after storing a newer one and about every 15 minutes: over a
relay if there is one, else with three siblings at a time at their addresses, and never stay connected.

## Relay

A relay is optional and off by default. It helps where workspaces cannot have an address, and brings the
typed pairing code and the [lifecycle authority](access-authority.md). Host `dist/nodia-relay.cjs` yourself and pass
`nodia pair --relay https://…` once.

`nodia-relay` forwards ciphertext between peers of one route. It has no storage and no accounts.

- A **route** is the hash of a routing key that only the owner holds. A **ticket** signed by that key
  names one peer, one role and an expiry. The peer signs a nonce from the relay together with the address it
  dialled. The relay knows its own addresses (`--url`) and refuses a proof made for any other.
- Hosts register by connecting. A device asks for live hosts, then opens a circuit to one of them. After
  a restart the relay knows nothing until hosts reconnect, which they do with full jitter.
- Transport is WSS on `/v1/connect`. Where upgrades fail, the same frames go through ordered POSTs and a
  cursor-based long poll. Bearer values travel in headers, never in a URL.
- A page may only register as a device, and only from a configured origin.

The relay operator can see IP addresses, timing, sizes, the opaque route, peer keys and roles, and which
peers talk. It can drop traffic. It cannot read content, add a member, impersonate a peer or wake
anything. Replicas see device and node keys, scopes and how many there are.

## Pairing

1. `nodia pair` chooses where to meet: a relay if one is configured, else the newest running Luxor VM, an
   SSH machine whose Tailscale is ready, or this computer if its own Tailscale is. `--via NAME` decides
   otherwise. Only workspaces that the new phone will see count, and for an SSH machine this computer has to
   be in the same Tailscale network. The workspace is set up and given its address for this, and both are
   undone if nobody pairs and no phone sees that workspace. Paired phones learn nothing of it, unless they
   see that workspace already: then they learn its address.
2. A local broker, which outlives the command and ends soon after the invitation, registers a mailbox there
   on a route of its own that no phone or workspace can see. A workspace accepts it only with a pass signed
   by the owner key for exactly that route, peer and mailbox. Host and candidates reach each other and
   nothing else.
3. The QR code links to the app with the invitation in the URL fragment: where to meet, mailbox, owner key
   and a one-time secret. The app scrubs the fragment immediately. The typed code exists only with a relay.
   It derives the mailbox alone, so that path relies on the comparison in step 5.
4. The phone opens a channel to the owner key, commits to a nonce, receives the owner's nonce and then
   reveals its own.
5. Both screens show six digits derived from both nonces and both keys. Because the phone committed
   first, neither side can search for a match. The owner confirms on the computer that started pairing.
6. The first approved key consumes the invitation. The same key may ask again after a lost reply. An
   approval that fails or is cut off leaves no member: whoever asked, the next approval or the next sync
   takes back whatever it wrote. One moment is left. If this computer stops after the phone was let in and
   before the phone was told, the phone is a member. `nodia devices` and `nodia access status` say so until
   it is paired again or revoked.

A workspace holds two open invitations, a computer four (one that just ended counts for two more minutes),
and one phone is let in at a time. A phone that
is revoked while it is being let in is not paired, and both sides are told.

Before the comparison Nodia says what the phone will be able to do. When phone and computer meet at this
computer through the Tailscale account it is signed in to, it also shows that account. That is a hint, the
digits are the check. A phone that was removed pairs again with new keys.

Only a workspace that has proven a key from the signed list can tell a phone that it was removed. Any
other refusal is shown as a hint, so that a stranger at an address cannot lock a phone out.

## Chat

A phone can show a running Claude session as a conversation. It is the session that the terminal shows,
not a second one: nothing is typed into the terminal and no transcript is read.

- `nodia agent claude` and a start from the phone load a small extension into Claude Code for that
  session, with `--plugin-dir`. It reports what is said and done to the process that holds the terminal,
  and passes on messages and answers from a phone. Nothing is installed or written into Claude's settings.
- It needs Claude Code 2.1.339 or newer, extensions switched on and a trusted folder. Otherwise the
  terminal works as before and the phone says why there is no chat. A session that began before this
  version has none until it is started again. Codex has none yet.
- **Kept in memory only,** by the process that holds the terminal: the last 400 entries, about 1 MB of
  text and 1 MB of what tools were given and said. It is gone an hour after the program ended. Nothing of
  it is written to a disk, here or on the phone. Clearing, resuming, branching or rewinding in the
  terminal begins another conversation.
- **Permission.** Reading, sending and answering need the permission to open the workspace, and every
  call is judged again. A phone that may only look sees no conversation.
- **Requests.** A phone may answer a permission, a plan or a question once, with what was shown. It
  allows once and never adds a rule. The computer shows the same request and the first answer counts. A
  request that is too long to show whole, one of a helper agent, and one that nobody answered within ten
  minutes are left to the computer. Characters that could hide or reorder text are written out, as
  `⟨U+202E⟩`.
- **Messages** are plain text and may not begin with `/` or `!`. One waits in the workspace while the
  agent works. It is withdrawn when its phone is revoked or stops the agent. One that the agent did not
  confirm within ten seconds may have arrived, and is never repeated by itself. After somebody stops the
  agent at the computer it takes nothing from a phone until somebody types there.
- **The agent view.** When Claude's own list of agents puts another session on the screen, the chat stops
  following and can only be read, until somebody types into the first session again.
- Not shown: thinking, slash commands, and the conversation of a helper agent.
- It takes about 80 MB of memory for each Claude session.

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
- Restarting a container ends its programs. They are shown as cut off. The container starts its runtime
  again by itself, so a phone can come back without this computer.
- After a start that failed on a taken port, Docker 29 takes a container off its network, and its ports
  stay closed. `nodia resume` puts it back, or names the command that does.
- Nothing here has run against live Luxor, a real Tailscale network, iOS, Android or macOS yet. In particular
  it has to be shown that dialling a paused VM's address does not wake it.
- Right after a machine is paused the relay may list it for up to a minute, and opening it then waits.
