// sw.js: offline support. Network first (so updates arrive), cache as fallback.
// 'no-cache' = always ask the server whether the file changed (cheap), so a new page never runs old code.
const CACHE = 'efcalc-v31';
const FILES = ['./', 'index.html', 'css/app.css', 'manifest.webmanifest', 'js/main.js', 'js/geometry.js', 'js/warp.js',
  'js/capture.js', 'js/mp4times.js', 'js/quality.js', 'js/synth.js', 'js/snap.js', 'js/drawSnap.js', 'js/snapLong.js', 'js/drawLong.js', 'js/track.js', 'js/autoEdEs.js', 'js/propose.js', 'js/zip.js', 'js/sample.js', 'js/accuracy.js', 'icons/efcalc-navy-180.png', 'icons/efcalc-navy-192.png', 'icons/efcalc-navy-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'no-cache' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => {
    const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))));
});
