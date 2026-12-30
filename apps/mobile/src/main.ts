import { readInvitation } from '../../../src/access/protocol/pairing'
import { AccessFault, type Invitation } from '../../../src/access/protocol/schema'
import { h } from './dom'

// Before anything else: take the one-time secret out of the address bar, history and any later error.
const { hash, origin, pathname } = location
if (hash || pathname !== '/') history.replaceState(null, '', '/')

// Not every host can send the header that forbids framing, and a page cannot forbid it for itself.
// Inside a frame another site could draw over this one, so nothing is read, stored or sent there.
const framed = self !== top
if (framed)
  document
    .getElementById('app')!
    .replaceChildren(
      h(
        'main',
        { class: 'page center' },
        h('h1', {}, 'Open Nodia by itself'),
        h('p', {}, 'Nodia does not work inside another page. Open it in its own tab.')
      )
    )

function read(fragment: string): Invitation | AccessFault {
  try {
    return readInvitation(origin + '/' + fragment, origin)
  } catch (error) {
    return error as AccessFault
  }
}
const app = framed ? undefined : import('./app')
void app?.then(({ start }) => start(hash.length > 1 ? read(hash) : undefined))
// A link opened while the app is already showing changes only the fragment and loads nothing.
if (app)
  addEventListener('hashchange', () => {
    const fragment = location.hash
    if (fragment.length < 2) return
    history.replaceState(null, '', '/')
    void app.then(({ invite }) => invite(read(fragment)))
  })

if (app && 'serviceWorker' in navigator)
  void navigator.serviceWorker.register('/sw.js', { type: 'module' }).then(
    async (registration) => {
      const { offer } = await app
      const ready = (worker: ServiceWorker | null) => {
        // Only a second version is an update. The first one just makes the app work offline.
        if (worker && navigator.serviceWorker.controller) offer(worker)
      }
      ready(registration.waiting)
      registration.addEventListener('updatefound', () => {
        const { installing } = registration
        installing?.addEventListener('statechange', () => {
          if (installing.state === 'installed') ready(installing)
        })
      })
      // The first worker of a first visit takes over the version that is running. Every later one
      // brings another version, and has removed the files of this one.
      let controlled = navigator.serviceWorker.controller !== null
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (controlled) location.reload()
        controlled = true
      })
    },
    () => {}
  )
