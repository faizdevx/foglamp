// Network first, so updates arrive straight away; the cache is for offline use.
// V must match the ?v= in index.html and the imports; tests/nav.test.mjs checks that.
const V = 5;
const CACHE = 'foglamp-' + V;
const CODE = ['style.css', 'js/app.js', 'js/pipeline.js', 'js/shaders.js', 'js/analyse.js', 'js/stand.js', 'js/nav.js', 'js/vendor/tilt.js'];
const FILES = ['./', ...CODE.map((f) => `${f}?v=${V}`), 'fonts/overpass.woff2', 'samples/fog.jpg', 'manifest.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith('foglamp-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  const page = e.request.mode === 'navigate';
  // Always ask for the newest page. The files it names carry a version, so they can't be stale.
  e.respondWith(fetch(e.request, page ? { cache: 'no-cache' } : {}).then((r) => {
    if (r.ok && !(page && new URL(e.request.url).search)) { // never keep text shared from other apps
      const copy = r.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
    }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) ?? Response.error()));
});
