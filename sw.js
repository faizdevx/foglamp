// Network first, so updates arrive straight away; the cache is for offline use.
const CACHE = 'foglamp-1';
const FILES = ['./', 'style.css', 'js/app.js', 'js/pipeline.js', 'js/shaders.js', 'js/analyse.js',
  'fonts/overpass.woff2', 'samples/fog.jpg', 'manifest.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith('foglamp-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) {
      const copy = r.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
    }
    return r;
  }).catch(async () => (await caches.match(e.request)) ?? Response.error()));
});
