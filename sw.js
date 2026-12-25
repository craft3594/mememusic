const CACHE = 'memeMusic-v15';
const SHELL = [
  './', 'index.html', 'style.css', 'app.js', 'help.html', 'help.css', 'manifest.webmanifest',
  'fonts/DelaGothicOne-Regular.ttf',
  ...Array.from({ length: 21 }, (_, i) => `images/toke${i}.png`),
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ネットワーク優先、失敗時はキャッシュ（更新が即反映され、オフラインでも動く）
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // ランキングAPIなど他オリジンへの通信は触らない（古い結果をキャッシュから返さないため）
  if (new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }) // 公開直後でも古いファイルをHTTPキャッシュから返さない
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
