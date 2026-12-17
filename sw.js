// Mohor service worker v3.
// - Pages: network first (with navigation preload), last copy when offline.
// - JS/CSS: network first, cached copy only when offline — a deploy can never
//   mix new pages with old scripts (v2 served stale code first).
// - Fonts, images and resized product photos: cache first (they never change in place).
// - Pages prefetched on hover/touch are kept for a minute so the click is instant.
// The API is never cached here: prices, stock and orders must always be live.
const VERSION = 'mohor-v3.0.0';
const PAGES = `${VERSION}-pages`;
const CODE = `${VERSION}-code`;
const MEDIA = `${VERSION}-media`;
const PREFETCH = `${VERSION}-prefetch`;
const SHELL = ['/', '/shop', '/cart', '/404', '/assets/css/mohor.css', '/assets/logo-ink.png', '/assets/image-placeholder.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(PAGES)
    .then(cache => Promise.allSettled(SHELL.map(url => cache.add(new Request(url, { cache: 'reload' })))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => !key.startsWith(VERSION)).map(key => caches.delete(key)));
    if (self.registration.navigationPreload) await self.registration.navigationPreload.enable().catch(() => {});
    await self.clients.claim();
  })());
});

async function trim(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - max)).map(key => cache.delete(key)));
}

// Query strings such as ?fbclid= do not change a page; product ids do.
const pageKey = url => (url.pathname === '/product' || url.pathname === '/order' || url.pathname === '/shop' ? url.pathname + url.search : url.pathname);
const isPage = url => !/\.[a-z0-9]{2,5}$/i.test(url.pathname) || url.pathname.endsWith('.html');

async function stamp(response) {
  const headers = new Headers(response.headers);
  headers.set('X-SW-Stored', String(Date.now()));
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers });
}

async function fromPrefetch(url) {
  const cache = await caches.open(PREFETCH);
  const hit = await cache.match(pageKey(url));
  if (!hit) return null;
  await cache.delete(pageKey(url));
  return Date.now() - Number(hit.headers.get('X-SW-Stored') || 0) < 60000 ? hit : null;
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === '/verify-invoice') return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin') || url.pathname === '/capi' || url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const prefetched = await fromPrefetch(url).catch(() => null);
      if (prefetched) return prefetched;
      try {
        const response = (await event.preloadResponse) || await fetch(request);
        if (response.ok && response.type === 'basic' && !response.redirected) {
          const copy = response.clone();
          event.waitUntil(caches.open(PAGES).then(cache => cache.put(pageKey(url), copy)).then(() => trim(PAGES, 40)).catch(() => {}));
        }
        return response;
      } catch {
        const cache = await caches.open(PAGES);
        return (await cache.match(pageKey(url))) || (await cache.match(url.pathname)) || (await cache.match('/404')) || (await cache.match('/'))
          || new Response('<h1>You are offline</h1><p>Please check your connection and try again.</p>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
    })());
    return;
  }

  // <link rel="prefetch"> from the page (hover / touch on a link).
  const purpose = request.headers.get('Sec-Purpose') || request.headers.get('Purpose') || '';
  if (purpose.includes('prefetch') && isPage(url)) {
    event.respondWith(fetch(request).then(response => {
      if (response.ok && response.type === 'basic' && !response.redirected) {
        const copy = response.clone();
        event.waitUntil(stamp(copy).then(stamped => caches.open(PREFETCH).then(cache => cache.put(pageKey(url), stamped))).catch(() => {}));
      }
      return response;
    }));
    return;
  }

  if (url.pathname.startsWith('/assets/js/') || url.pathname.startsWith('/assets/css/') || url.pathname === '/manifest.webmanifest') {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) { const copy = response.clone(); event.waitUntil(caches.open(CODE).then(cache => cache.put(request, copy)).catch(() => {})); }
      return response;
    }).catch(async () => (await caches.match(request, { cacheName: CODE })) || Response.error()));
    return;
  }

  if (url.pathname.startsWith('/assets/fonts/') || url.pathname === '/cdn-image' || /^\/assets\/[^/]+\.(?:webp|avif|png|jpe?g|svg)$/i.test(url.pathname)) {
    event.respondWith(caches.open(MEDIA).then(async cache => {
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') {
        const copy = response.clone();
        event.waitUntil(cache.put(request, copy).then(() => trim(MEDIA, 160)).catch(() => {}));
      }
      return response;
    }));
  }
});
