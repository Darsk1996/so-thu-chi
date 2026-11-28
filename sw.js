// Service worker: lưu app để chạy offline. Không bao giờ chứa dữ liệu khách hàng.
const CACHE = 'sotc-1.0.0-202611281502';
const FILES = ['./', './index.html', './xlsx.mini.min.js', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png', './favicon.png', './huong-dan.html'];
// Tải thẳng từ máy chủ (bỏ qua bộ nhớ đệm của trình duyệt/CDN) để bản mới không bị lẫn file cũ
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f + '?v=' + CACHE, { cache: 'reload' })))).then(() => self.skipWaiting())); }); // tải xong là dùng ngay, không chờ người dùng bấm
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return; // đồng bộ Apps Script đi thẳng ra mạng, không lưu cache
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(hit => hit || fetch(req).catch(() => req.mode === 'navigate' ? caches.match('./index.html') : Response.error())));
});
