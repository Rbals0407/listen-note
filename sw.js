// 듣기 노트 서비스 워커: 홈 화면 앱으로 설치되게 하고, 인터넷이 끊겨도 화면은 뜨게 함
// 항상 새 버전을 먼저 가져오고(network-first), 실패할 때만 저장해 둔 걸 씀
const CACHE = 'ln-v7';
const SHELL = ['./', './index.html', './style.css', './app.js', './config.js', './manifest.webmanifest', './icon-180.png', './icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return; // 유튜브·Supabase는 건드리지 않음
  e.respondWith(
    fetch(req.url, { cache: 'no-cache' }) // 브라우저가 기억해 둔 옛날 파일 말고 늘 새 파일인지 확인
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
  );
});

// ───────── 표현 알림 ─────────
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data.json();
  } catch (err) {
    /* 내용이 없으면 기본 문구 */
  }
  e.waitUntil(
    self.registration.showNotification(d.title || 'Shadowing', {
      body: d.body || '오늘 외울 표현이 있어요.',
      icon: './icon-180.png',
      tag: 'ln-quiz', // 안 본 문제가 쌓이지 않게 새 것으로 바꿈
      renotify: true,
      data: { go: `q=${d.card || 'next'}` },
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const go = (e.notification.data && e.notification.data.go) || 'q=next';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      const w = list.find((c) => c.url.startsWith(self.registration.scope));
      if (!w) return self.clients.openWindow(`./#${go}`);
      w.postMessage({ go });
      return w.focus();
    })
  );
});
