/* KAYAN PWA service worker.
 *
 * Deliberately conservative, because a stale POS shell once kept serving an
 * old UI after a deploy:
 * - Navigations are NETWORK-FIRST. The cached shell is only an offline
 *   fallback, so a new deploy is picked up on the next online load.
 * - /api/* is never cached and non-GET requests are never touched: money
 *   data always comes from the server (the app's own offline sale queue
 *   handles selling through a network cut).
 * - Hashed build assets (/assets/*) are cache-first; their filenames change
 *   every build, so they cannot go stale.
 * - Icons/manifest/splash are stale-while-revalidate.
 * Bump CACHE_VERSION whenever this file's strategy changes.
 */
// Replaced at build time with a hash of the emitted asset names, so
// every deploy is a new SW version with its own precache (vite.config.ts).
const CACHE_VERSION = 'kayan-pwa-__BUILD_VERSION__'
const SHELL_CACHE = `${CACHE_VERSION}-shell`
const ASSET_CACHE = `${CACHE_VERSION}-assets`
const SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/favicon.svg',
]

async function precache() {
  const shell = await caches.open(SHELL_CACHE)
  const assets = await caches.open(ASSET_CACHE)
  // Build assets (hashed JS/CSS chunks) are precached at install from the
  // build manifest, so the FIRST offline reopen renders the app instead
  // of a blank shell waiting for JS that was never cached.
  let assetUrls = []
  try {
    const res = await fetch('/precache-manifest.json', { cache: 'no-store' })
    if (res.ok) {
      const manifest = await res.json()
      if (Array.isArray(manifest.urls)) assetUrls = manifest.urls
    }
  } catch { /* shell-only fallback below */ }
  const put = async (cache, url) => {
    try {
      const res = await fetch(url, { cache: 'no-store' })
      if (res.ok) await cache.put(url, res)
    } catch { /* one missing file must not fail the whole precache */ }
  }
  await Promise.all([
    ...SHELL_URLS.map((url) => put(shell, url)),
    ...assetUrls.map((url) => put(url.startsWith('/assets/') ? assets : shell, url)),
  ])
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().catch(() => undefined))
  // No skipWaiting() here: an update waits until the seller accepts it from
  // the in-app "تحديث متاح" banner, so a deploy never swaps the UI mid-sale.
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      // Keep ONE previous build's asset cache: another tab may still be
      // running the old shell mid-sale and lazy-load its hashed chunks,
      // which no longer exist on the server after the deploy. Deleting
      // them at activate broke that tab; cacheFirstAsset falls back to
      // caches.match() across caches to serve them. Older generations
      // and old shells still go, so storage stays bounded.
      const previousAssets = keys.filter(
        (key) => key.endsWith('-assets') && !key.startsWith(CACHE_VERSION),
      )
      const keep = previousAssets[previousAssets.length - 1]
      await Promise.all(
        keys
          .filter((key) => !key.startsWith(CACHE_VERSION) && key !== keep)
          .map((key) => caches.delete(key)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') void self.skipWaiting()
})

// Only the POS shell itself may be cached as /index.html. A navigation
// to a file (/sw.js, /manifest.webmanifest, /precache-manifest.json) or
// to a shop storefront (/shop/<slug>, /store/<slug>) used to overwrite
// the cached shell with that response — the next offline reopen then
// served JSON/JS/shop HTML instead of the POS.
function isShellNavigation(url) {
  if (url.pathname.startsWith('/shop/') || url.pathname.startsWith('/store/')) return false
  if (url.pathname === '/' || url.pathname === '/index.html') return true
  // App routes have no file extension; files do.
  return !/\.[a-z0-9]+$/i.test(url.pathname)
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE)
  const url = new URL(request.url)
  try {
    const response = await fetch(request)
    const type = response.headers.get('content-type') || ''
    if (response && response.ok && isShellNavigation(url) && type.includes('text/html')) {
      void cache.put('/index.html', response.clone())
    }
    return response
  } catch {
    if (!isShellNavigation(url)) throw new Error('offline file navigation')
    const cached = (await cache.match('/index.html')) || (await cache.match('/'))
    if (cached) return cached
    throw new Error('offline and no cached shell')
  }
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(ASSET_CACHE)
  // Fall back across caches: a tab still on the previous build asks for
  // its own hashed chunks, kept in the previous asset cache (activate).
  const cached = (await cache.match(request)) || (await caches.match(request))
  if (cached) return cached
  const response = await fetch(request)
  if (response && response.ok) void cache.put(request, response.clone())
  return response
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE)
  const cached = await cache.match(request)
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok) void cache.put(request, response.clone())
      return response
    })
    .catch(() => cached)
  return cached || network
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return // money data: network only
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request))
    return
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirstAsset(request))
    return
  }
  if (url.pathname === '/manifest.webmanifest') {
    // Network-first: Chrome's installability check must always see the
    // CURRENT manifest, never a stale cached copy.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone()
            void caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy))
          }
          return response
        })
        .catch(async () => (await caches.match(request)) || Response.error()),
    )
    return
  }
  if (
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/splash/') ||
    url.pathname === '/favicon.svg'
  ) {
    event.respondWith(staleWhileRevalidate(request))
  }
})
