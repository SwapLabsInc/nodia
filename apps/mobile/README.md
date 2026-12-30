# Nodia for phones

A static web app. It pairs with your computer once, lists your workspaces, opens their terminals and,
where a [lifecycle authority](../../docs/access-authority.md) allows it, starts a paused one.
There is no account and no server behind it. It talks to each workspace at that workspace's own
address, and to a relay only when you run one.

## Where it has to live

The app keeps its keys in the browser, and a browser ties them to the origin. Whatever else is served
from that origin can use them. So the app needs an origin that serves nothing else: its own host name,
at the root. A folder of a shared site will not do, and neither will any `github.io` address, because
every project of an account shares that origin.

## Host it on GitHub Pages

`.github/workflows/pages.yml` builds, checks and publishes `dist/mobile`. It runs only when somebody
starts it by hand on `main`. Nothing here has been run against GitHub yet.

1. Choose a subdomain that will serve only this app, such as `nodia.example.com`.
2. At your DNS provider add a `CNAME` record from that name to `<account>.github.io`. Verify the domain
   for the account or organisation first (Settings, Pages, Add a domain), so that nobody else can claim
   the name while it points at GitHub.
3. Put the origin in `apps/mobile/site.json`, for example `{ "origin": "https://nodia.example.com" }`,
   and merge that to `main`. Until then the publishing build fails, and it also fails for an origin
   with a path, a port, plain `http` or a `github.io` name.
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
allowed. Inline scripts, `eval` and style attributes are not.

## How it connects

- A workspace is asked at its own address first and by a relay second. Losing one never affects
  another, and one way that fails or refuses never ends another that still works.
- After a phone has been removed, the owner's list names a newer route first and keeps the older ones
  for a while. A workspace that has not stored that list yet refuses the newest ticket, so the app
  tries the phone's older ones at the same address, newest first.
- Opening the app asks at most four places for a newer list, side by side, for at most six seconds, and
  shows the first good answer at once. A paused machine that refuses and a sleeping one that says
  nothing delay nobody.
- "Online" is said per workspace and only of the rows on screen. Each is asked once, a few at a time,
  and the connection is closed again. While the list is in front of you it is asked again every 30
  seconds. Hiding the app or leaving the list ends every check at once, also those still waiting.
- Only a workspace that the signed list names, and that has proven its key, can say that this phone
  was removed. Then the app says "This phone was removed" and stops asking. Whatever an address or a
  relay says before that is a hint, because anybody who answers there could say it: the app shows
  "This workspace refused this phone. It may have been removed on your computer." with Connect again,
  keeps what it has stored and goes on asking. Once every address that answers refuses and none
  accepts, it says so once at the top as well. A proven removal stays on screen, also after the app
  is opened again, until a workspace accepts the phone or it is connected again.
- The same goes for the list itself. An answer counts when it comes from a workspace that the signed
  list names. Anything else that answers, at the owner's well-known address for instance, counts only
  if it brings a list that the owner signed and that is newer than the one on the phone.
- A row with several addresses is usable as soon as one of them works.
- An address ending in `.ts.net` answers only while Tailscale is connected on the phone. When such a
  workspace does not answer, the app says "Check that Tailscale is on". It cannot know whether it is.
- Starting a paused workspace from the phone needs a relay, because the service that does it has no
  address of its own. Without one, the app says to resume it from your computer.

## What stays on the phone

Two WebCrypto keys that cannot be exported, the owner's public key and the last directory, still
sealed. The service worker holds only the app's own files. "Forget this phone" erases all of it. A page
running from this origin could still *use* the keys, which is why the origin matters. A phone that
paired with an earlier version stays paired. If what it stored cannot be read, it says so and asks you
to connect it again.

Connecting a phone that has been connected before makes new keys, because the owner goes on refusing
the keys of a removed phone for weeks. The new keys, list and record replace the old ones in one step
and only after the owner has approved. Until then, and if you cancel, the old connection is untouched.
If the app is open in another tab at that moment, that tab goes on with the old keys until it next
has something to store. It then finds the new connection stored, writes nothing and loads it.

A new version installs in the background and takes over on the next launch or when you tap Update.

## Before a release, on real devices

Automated checks run in headless Chromium at 390 × 844. These need a person and have not been done:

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
- [ ] Android, Chrome 137 or newer: the same list.
- [ ] Either: start on Wi-Fi, switch to cellular with a terminal open. It reconnects with no lost or
      repeated output.
- [ ] Either: lock the phone for ten minutes with a terminal open, then return.
- [ ] VoiceOver or TalkBack: pair, list and open without looking.
