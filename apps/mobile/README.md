# Nodia for phones

A static web app. It pairs with your computer once, lists your workspaces, opens their terminals and,
where a [lifecycle authority](../../docs/access-authority.md) allows it, starts a paused one.
There is no account and no server behind it. It talks to each workspace at that workspace's own
address, and to a relay only when you run one.

## What is on the screen

- **The list.** Workspaces stand in groups: Needs input, Working, Idle and Not available, with
  Pinned above them. A workspace moves out of Idle only on what it said itself: an agent that
  reports work is Working, and an agent that reports having stopped is waiting for you. A shell
  reports nothing, so nothing is claimed for it. Not available holds those that cannot be used now,
  and each row says why: "Not reachable" when nothing answered, "Refused" when something answered
  and turned the phone away, "Paused" when nothing answered and the provider last read it as
  paused. None of that says whether a machine costs money now.
- **A row** is the mark of where it runs (a cloud for Luxor, a server for SSH, a box for Docker)
  with a dot for whether it answers, its name, and one line: where it runs and how many sessions
  it has. A count is shown only when the workspace gave it. The whole row opens. Its menu holds
  everything else: why it cannot be reached, pin, connection details, and starting something new.
- **Opening.** A workspace with exactly one running session opens straight into it, and back leads to
  the list. With none or several there is a screen to choose or start one.
- **The round button** starts a shell, Claude or Codex in a workspace that answers. The one opened
  last is chosen to begin with. After that only you change the choice: answers arriving in another
  order do not, and the rows stay where they are while they arrive. When the chosen workspace
  stops answering, the sheet says so and chooses nothing.
- **Sheets.** For a quarter of a second after a sheet opens, the spot where the finger was takes
  no tap, so a double tap never reaches what the sheet put there. The rest of the sheet answers
  at once, with one exception: Disconnect, which cannot be taken back without the computer, is
  shown as not ready and takes no tap for the first 400 ms, wherever it lies and wherever the tap
  lands. Disconnect and the buttons that start something are also kept away from where the
  button that opened the sheet is: at the far end of their row, or at the top of the sheet.
- **A terminal** has two rows of keys. Ctrl, Shift and Alt stay down for the next key. Arrows repeat
  while held. Holding the keyboard key, or More keys in the menu, shows the rest: Home, End, PgUp,
  PgDn, ^C, ^D, ^Z, ^L and a few characters. Resting a finger on the output selects the word under
  it, moving it selects further, and Copy appears. Two fingers change the text size.
- **A chat** is a second view of a Claude session, with two buttons in the header to change between
  them. It opens first, and after that whichever view you chose last on this phone. It never attaches
  to the terminal, so it neither takes the keyboard from the computer nor changes the terminal's size.
  You can send plain text of up to 8,000 characters, take back a message that still waits, stop the
  current turn, and answer a permission, a plan or a question once. What only the terminal can answer
  says so and has a button to it. A session without a chat opens its terminal, and the chat view says
  why there is none.
  - A permission can be allowed only when it is shown whole and its end has been on the screen. Its
    buttons take no tap for 400 ms after it appears or changes.
  - A message whose reply was lost says so and is never sent again by itself.
  - A link is shown as its words and its address. Nothing in a message is fetched or opened.
  - Nothing of a conversation is stored on the phone. A draft lives as long as the app is open.
- **Settings.** Light, dark or the phone's choice; a terminal that matches or is always dark; text
  size; keeping the screen on while a terminal is open, where the browser can; which keys stand
  above the keyboard; the order of the list; what this phone is called and may do; disconnecting it; the
  version and a check for a newer one. They are kept on the phone only. A value that this version
  does not understand counts as its default, and the others stay.

## Where it has to live

The app keeps its keys in the browser, and a browser ties them to the origin. Whatever else is served
from that origin can use them. So the app needs an origin that serves nothing else: its own host name,
at the root. A folder of a shared site will not do, and neither will any `github.io` address, because
every project of an account shares that origin.

## Host it on GitHub Pages

`.github/workflows/pages.yml` builds, checks and publishes `dist/mobile`. It runs only when somebody
starts it by hand on `main`.

1. Choose a subdomain that will serve only this app, such as `nodia.example.com`.
2. At your DNS provider add a `CNAME` record from that name to `<account>.github.io`. Verify the domain
   for the account or organisation first (Settings, Pages, Add a domain), so that nobody else can claim
   the name while it points at GitHub.
3. The origin stands in `apps/mobile/site.json`. This repository publishes at
   `https://nodia-dev.swaplabs.xyz`. To publish a copy elsewhere, put your own there, for example
   `{ "origin": "https://nodia.example.com" }`, and merge that to `main`. The publishing build
   fails for `null` and for an origin with a path, a port, plain `http` or a `github.io` name.
4. In the repository, Settings, Pages: set Source to GitHub Actions, enter the same host name as the
   custom domain, wait for the certificate and turn on Enforce HTTPS. A workflow deployment takes the
   host name from this setting. The `CNAME` file in the build only records the name, so keep the two
   the same.
5. Protect the path to a release. In Settings, Environments, `github-pages`: allow deployments from
   `main` only and add required reviewers. In Settings, Branches or Rules: require pull requests and
   reviews on `main`. The workflow refuses any other branch, but only these settings stop a changed
   copy of it on another branch.
6. Actions, Publish the phone app, Run workflow, on `main`. It installs with the frozen lockfile, runs
   `pnpm check:changed` with a headless browser, builds with `node apps/mobile/pages.mjs dist/mobile`
   and deploys. Only the deploy job may publish, and it runs no code from the repository.
7. Nodia reads the same `site.json` for the address it puts into pairing links. Another address can
   still be given with `--app` or `NODIA_APP_URL`.

What Pages cannot do, and what the app does about it:

- **It sends none of the headers in `_headers`.** The policy is in the page as well, which covers
  everything except framing. The app therefore refuses to run inside a frame, before it reads a key or
  anything stored, and shows one sentence instead.
- **It may serve a mixture of two releases for some minutes.** File names carry a hash of their content
  and the service worker installs a release only when every file matches the digest it was built with.
  Otherwise the installed version goes on working, and the new one is fetched again later. Somebody
  opening the app for the very first time during those minutes may see a blank page. Reloading a few
  minutes later fixes it.
- **`config.json` names no relay.** The typed code needs a relay, so a copy published this way offers
  the camera inside the app and the link from the phone's own camera app, and no code form.

## Host it elsewhere

```sh
pnpm install --frozen-lockfile
pnpm build                       # writes dist/mobile
```

1. Serve `dist/mobile` from the root of its own HTTPS origin and nothing else from that origin.
2. Send the headers in `_headers`. Cloudflare Pages and Netlify read that file themselves. Where you
   cannot, the app still refuses to be framed by itself.
3. Answer unknown paths with `index.html`, or copy it to whatever your host serves for a missing page.
4. Only if you run a relay: set `"relay"` in `config.json`, for example
   `{ "relay": "https://relay.example.com/" }`, and start it with this exact origin:
   `node dist/nodia-relay.cjs --url https://relay.example.com/ --origin https://nodia.example.com`.
   The app then also offers the typed code. A scanned code or link names where to meet by itself.

`connect-src` allows any `https:` and `wss:` address, because every workspace has an address of its own
and each owner may pick a relay. xterm writes one `<style>` element, so inline style elements are
allowed. It paints 24-bit colours by style attributes, so those are allowed too: the app never makes
elements out of text, so no text can bring one. Inline scripts and `eval` are not allowed.

## How it connects

- A workspace is asked at its own address first and by a relay second. Losing one never affects
  another, and one way that fails or refuses never ends another that still works.
- After a phone has been removed, the owner's list names a newer route first and keeps the older ones
  for a while. A workspace that has not stored that list yet refuses the newest ticket, so the app
  tries the phone's older ones at the same address, newest first.
- Opening the app asks at most four places for a newer list, side by side, for at most six seconds, and
  shows the first good answer at once. A paused machine that refuses and a sleeping one that says
  nothing delay nobody.
- "Online" is said per workspace and only of the rows on screen, or of a folded group whose heading
  is. Each is asked once, a few at a time, and the connection is closed again. One that answers
  and that this phone may open is then asked what runs in it, two at a time, which is where the
  number of sessions and the groups Working and Needs input come from. While the list is in front
  of you all of it is asked again every 30 seconds, and at once when you come back to the list.
  Hiding the app or leaving the list ends every check at once: those still waiting are dropped and
  connections under way are closed. Opening a workspace that is being asked at that moment takes
  over the answer already on its way and makes no second connection. None of it starts anything or
  keeps a workspace awake.
- For two minutes after a phone was connected, a workspace that refuses it has most likely not
  stored the list that names it yet. Its row says "Getting ready", nothing is said about removal,
  and it is asked again every three seconds.
- Only a workspace that the signed list names, and that has proven its key, can say that this phone
  was removed. Then the app says "This phone was removed" and stops asking. Whatever an address or a
  relay says before that is a hint, because anybody who answers there could say it: the row says
  "Refused", its menu says "This workspace refused this phone. It may have been removed on your
  computer." with Connect again, and the app keeps what it has stored and goes on asking. Once every address that answers refuses and none
  accepts, it says so once at the top as well. A proven removal stays on screen, also after the app
  is opened again, until a workspace accepts the phone or it is connected again.
- The same goes for the list itself. An answer counts when it comes from a workspace that the signed
  list names. Anything else that answers, at the owner's well-known address for instance, counts only
  if it brings a list that the owner signed and that is newer than the one on the phone.
- A row with several addresses is usable as soon as one of them works.
- A workspace that let the phone in counts as online until the next look, and no longer. One that
  is reached only through a relay and has stopped is "Not reachable" after the look that no longer
  finds it there.
- An address ending in `.ts.net` answers only while Tailscale is connected on the phone. When such a
  workspace does not answer, its menu says "Check that Tailscale is on". The app cannot know whether
  it is.
- Connection details, in a row's menu, say how a workspace is reached (its own address, Tailscale, a
  relay), when it last answered while the app was open, and how old the list is. They show no
  address and no key.
- Starting a paused workspace from the phone needs a relay, because the service that does it has no
  address of its own. Without one, the app says to resume it from your computer.

## What stays on the phone

Two WebCrypto keys that cannot be exported, the owner's public key and the last directory, still
sealed. Beside them, in the clear: the options, and the identifiers of the workspaces that were
pinned or opened last, at most 32 and 16 of them. Their names stay in the sealed directory. The
service worker holds only the app's own files. "Disconnect this phone" in Settings erases all of
it, and says what is left to do on the computer: remove the phone there too, with `nodia devices`. A page
running from this origin could still *use* the keys, which is why the origin matters. A phone that
paired with an earlier version stays paired. If what it stored cannot be read, it says so and asks you
to connect it again.

Connecting a phone that has been connected before makes new keys, because the owner goes on refusing
the keys of a removed phone for weeks. The new keys, list and record replace the old ones in one step
and only after the owner has approved. Until then, and if you cancel, the old connection is untouched.
If the app is open in another tab at that moment, that tab goes on with the old keys until it next
has something to store. It then finds the new connection stored, writes nothing and loads it.

A new version installs in the background and takes over on the next launch or when you tap Update.
The app looks for one when it loads, and at most once a day when you return to it. "Check for an
update" in Settings asks the host at once.

An invitation link that is opened while the app is still starting is asked about as soon as it has
started, like one that it was opened with.

## Before a release, on real devices

Automated checks run in headless Chromium at 390 × 844, with the list and a terminal also at 320 wide,
in landscape, with text at twice its size, with more contrast and with forced colours. On every
screen they ask the browser's accessibility tree for the name of each control, measure each
control for a finger (44 px) and each text against its background (4.5:1, in both themes), and look
at where the focus is. Touch is a synthetic finger. These need a person and have not been done:

- [ ] iPhone, Safari 17 or newer: open the site, Add to Home Screen, open it from there, scan inside the
      app, compare the digits, approve, list, open a shell, type.
- [ ] iPhone: close the app fully, reopen it a day later. It is still paired.
- [ ] iPhone: pair in Safari first, then install. Note whether the installed app is paired. If it is not,
      the hint on the first screen is right.
- [ ] iPhone and Android: scan the code with the phone's own camera app and open the link. Note where it
      opens: the browser or the installed app. Pair there, compare the digits, list, open a shell.
- [ ] iPhone: refuse the camera. Without a relay the app points to the camera app. With one, the typed
      code works.
- [ ] A workspace on a Tailscale address (`*.ts.net`), with Tailscale connected on the phone: it shows
      Online, opens, and a shell works. Disconnect Tailscale and refresh: it says "Check that Tailscale
      is on", and the other workspaces are no slower. Connect again and refresh: Online.
- [ ] A workspace at a public address that is paused: its row says it cannot be reached within a few
      seconds, nothing starts, and the other rows are no slower.
- [ ] Remove the phone on the computer while a terminal is open on it, with and without a relay: the
      terminal and the list say that the phone may have been removed and offer Connect again.
      Reopening the app shows the same list and the same sentence, not the first screen. Connect
      again, approve on the computer, and open a terminal.
- [ ] The published site inside a frame on another page: only the sentence about opening it by itself.
- [ ] Right after publishing a release: the installed app still opens. Close it and open it again:
      Settings shows the new version.
- [ ] iPhone, on-screen keyboard: the prompt stays visible, nothing zooms, Ctrl and arrows work, and an
      IME such as Japanese or Chinese composes correctly.
- [ ] iPhone and Android, in a terminal: rest a finger on a word, move it, tap Copy and paste
      elsewhere. Two fingers change the text size and the page itself does not zoom. Hold an arrow: it
      repeats. Hold the keyboard key: the second grid appears. One finger still scrolls.
- [ ] iPhone and Android: the keys and the round button clear the home indicator, and in landscape
      nothing is under the notch.
- [ ] iPhone and Android: with "Keep the screen on" set, the screen stays on in a terminal and dims
      again after leaving it.
- [ ] Either: set the phone's text size to its largest. Names wrap to two lines and nothing is cut off.
- [ ] Either: choose Dark in Settings on a phone set to light, close the app and open it again. Note
      whether a light screen flashes first. The choice is read from storage, which takes a moment.
- [ ] Android, Chrome 137 or newer: the same list.
- [ ] Either: start on Wi-Fi, switch to cellular with a terminal open. It reconnects with no lost or
      repeated output.
- [ ] Either: lock the phone for ten minutes with a terminal open, then return.
- [ ] VoiceOver or TalkBack: pair, list and open without looking.
