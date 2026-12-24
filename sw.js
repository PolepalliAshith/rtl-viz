// Service worker: permanently caches Yosys WASM & resource tar for instant offline reloads.
const WASM_CACHE = 'rtlviz-wasm-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  if (ev.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Cache-first for heavy static Yosys WASM and resource tar files
  if (/\.(wasm|tar)$/i.test(url.pathname)) {
    ev.respondWith(
      caches.open(WASM_CACHE).then(async (cache) => {
        const hit = await cache.match(ev.request);
        if (hit) return hit;
        const res = await fetch(ev.request);
        if (res.ok) cache.put(ev.request, res.clone());
        return res;
      }),
    );
  }
});
