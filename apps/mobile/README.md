# Nodia for phones

A static web app. It pairs with your computer once, lists your workspaces, opens their terminals and,
where a [lifecycle authority](../../docs/access-authority.md) allows it, starts a paused one.
There is no account and no server behind it other than the relay you choose.

## Host it

```sh
pnpm install --frozen-lockfile
pnpm build                       # writes dist/mobile
```

1. Serve `dist/mobile` from the root of its own HTTPS origin, such as `https://nodia.example.com`. Do not
   share that origin with anything else. Whoever controls it can read what the app can read.
2. Set `"relay"` in `config.json` to your relay, for example `{ "relay": "https://relay.example.com/" }`.
   It is only a default for typed codes. A scanned code names its own relay.
3. Send the headers in `_headers`. Cloudflare Pages and Netlify read that file themselves. The policy is
   also in the page, except for `frame-ancestors`, which only works as a header.
4. Start the relay with this exact origin: `node dist/nodia-relay.cjs
   --url https://relay.example.com/ --origin https://nodia.example.com`.

`connect-src` allows any `https:` and `wss:` address because each owner picks a relay. If you host the app
for one relay, replace both with its origin. xterm writes one `<style>` element, so inline style elements
are allowed. Inline scripts, `eval` and style attributes are not.

## What stays on the phone

Two WebCrypto keys that cannot be exported, the owner's public key, the relay address and the last
directory, still sealed. The service worker holds only the app's own files. "Forget this phone" erases
all of it. A page running from this origin could still *use* the keys, which is why the origin matters.

A new version installs in the background and takes over on the next launch or when you tap Update. If
part of a release is missing or altered, the old version stays.

## Before a release, on real devices

Automated checks run in headless Chromium at 390 × 844. These need a person and have not been done:

- [ ] iPhone, Safari 17 or newer: open the site, Add to Home Screen, open it from there, scan inside the
      app, compare the digits, approve, list, open a shell, type.
- [ ] iPhone: close the app fully, reopen it a day later. It is still paired.
- [ ] iPhone: pair in Safari first, then install. Note whether the installed app is paired. If it is not,
      the hint on the first screen is right.
- [ ] iPhone: refuse the camera. The typed code works.
- [ ] iPhone, on-screen keyboard: the prompt stays visible, nothing zooms, Ctrl and arrows work, and an
      IME such as Japanese or Chinese composes correctly.
- [ ] Android, Chrome 137 or newer: the same list.
- [ ] Either: start on Wi-Fi, switch to cellular with a terminal open. It reconnects with no lost or
      repeated output.
- [ ] Either: lock the phone for ten minutes with a terminal open, then return.
- [ ] VoiceOver or TalkBack: pair, list and open without looking.
