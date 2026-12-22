const CACHE = 'kalam-v3';
const ASSETS = ['./', './index.html', './styles.css', './app.js', './audio-engine.js', './manifest.json', './icon.svg', './icon-180.png', './icon-512.png', './fonts/Cairo-200-arabic.woff2', './fonts/Cairo-400-arabic.woff2', './fonts/Cairo-700-arabic.woff2', './fonts/Amiri-700-arabic.woff2', './fonts/Reem_Kufi-600-arabic.woff2'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit) return hit;
      return fetch(e.request).then((resp) => {
        const copy = resp.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        return resp;
      }).catch(() => caches.match('./index.html'));
    })
  );
});
