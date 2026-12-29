/// <reference lib="webworker" />
declare const ASSETS: Record<string, string>
declare const RELEASE: string
const worker = self as unknown as ServiceWorkerGlobalScope
const cacheName = 'nodia-' + RELEASE

// Holds the app's own files and nothing else: no directory, no reply, no address with a secret in it.
async function install() {
  const cache = await caches.open(cacheName)
  await Promise.all(
    Object.entries(ASSETS).map(async ([path, digest]) => {
      const response = await fetch(path, { cache: 'reload', credentials: 'omit' })
      const bytes = await response.clone().arrayBuffer()
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
      // A half-finished deployment fails here, and the version that is already installed stays.
      if (!response.ok || hex !== digest) throw new Error('Incomplete release')
      await cache.put(path, response)
    })
  )
}
worker.addEventListener('install', (event) => event.waitUntil(install()))
worker.addEventListener('activate', (event) =>
  event.waitUntil(
    caches.keys().then(async (names) => {
      await Promise.all(
        names
          .filter((n) => n.startsWith('nodia-') && n !== cacheName && n !== 'nodia-config')
          .map((n) => caches.delete(n))
      )
      await worker.clients.claim()
    })
  )
)
// A new version waits for the next launch, or for the person to ask. It never replaces a live session.
worker.addEventListener('message', (event) => {
  if (event.data === 'activate') void worker.skipWaiting()
})
worker.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== worker.location.origin) return
  if (url.pathname === '/config.json')
    return event.respondWith(
      fetch(request)
        .then(async (response) => {
          if (response.ok)
            await (await caches.open('nodia-config')).put('/config.json', response.clone())
          return response
        })
        .catch(async () => (await caches.match('/config.json')) ?? Response.error())
    )
  const path = request.mode === 'navigate' ? '/' : url.pathname
  if (path in ASSETS)
    event.respondWith(
      caches.open(cacheName).then(async (cache) => (await cache.match(path)) ?? fetch(request))
    )
})
export {}
