// 홈 화면 앱으로 설치되도록 하는 최소한의 서비스 워커.
// 항상 인터넷에서 최신 파일을 먼저 받아 오고, 안 될 때만 저장해 둔 화면을 보여 줘요.
const CACHE = 'ai-team-room-v1';

self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      })
      .catch(() => caches.match(req)),
  );
});
