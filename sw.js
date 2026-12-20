// Goods Log Service Worker v128
// オフライン表示用のキャッシュと、FCMのバックグラウンド通知を受ける。
importScripts('https://www.gstatic.com/firebasejs/12.6.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.6.0/firebase-messaging-compat.js');

try {
  const config = JSON.parse(new URL(self.location.href).searchParams.get('config') || '{}');
  if (config.apiKey) {
    firebase.initializeApp(config);
    const messaging = firebase.messaging();
    messaging.onBackgroundMessage(payload => {
      const n = payload.notification || {};
      self.registration.showNotification(n.title || 'Goods Log', {
        body: n.body || '',
        icon: 'icons/icon-192.png',
        data: payload.data || {},
      });
    });
  }
} catch (e) { /* Firebase設定がない端末では通知なしで動く */ }

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return clients.openWindow('./');
  }));
});

const CACHE = 'goods-log-v128';
const ASSETS = [
  './',
  'index.html',
  'styles.css?v=128',
  'app.js?v=128',
  'manifest.webmanifest?v=128',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

// v110: 待機中の新版は、画面側が操作前と判断したときに即座に切り替える
self.addEventListener('message', e => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('install', e => {
  // v117: 1つの取得失敗で新版の入れ替え全体を止めない。
  // 取得できなかったものは表示時のネットワーク優先で取り直せる。
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.allSettled(ASSETS.map(u => fetch(u, { cache: 'no-store' }).then(r => {
        if (!r.ok) throw new Error(u);
        return c.put(u, r);
      }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// ネットワーク優先。オフラインのときだけキャッシュ（バージョン違いも拾う）へ落とす
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: 'no-store' })
      .then(r => {
        const copy = r.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })
        .then(r => r || caches.match('index.html'))),
  );
});
