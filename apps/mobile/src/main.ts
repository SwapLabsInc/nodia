import { readInvitation } from '../../../src/access/protocol/pairing'
import { AccessFault, type Invitation } from '../../../src/access/protocol/schema'

// Before anything else: take the one-time secret out of the address bar, history and any later error.
const { hash, origin } = location
if (hash) history.replaceState(null, '', '/')
let invited: Invitation | AccessFault | undefined
if (hash.length > 1)
  try {
    invited = readInvitation(origin + '/' + hash, origin)
  } catch (error) {
    invited = error as AccessFault
  }

const app = import('./app')
void app.then(({ start }) => start(invited))

if ('serviceWorker' in navigator)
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
      const controlled = navigator.serviceWorker.controller !== null
      navigator.serviceWorker.addEventListener(
        'controllerchange',
        () => controlled && location.reload()
      )
    },
    () => {}
  )
