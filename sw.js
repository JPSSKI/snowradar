// JPS 스노우레이더 서비스 워커
// 페이지(HTML)는 항상 인터넷에서 먼저 받고(새 예보 바로 반영), 안 되면 마지막으로 본 화면을 보여 줌.
// 아이콘 같은 파일은 저장해 둔 것을 먼저 쓰고 뒤에서 새로 받아 둠.
// 다른 사이트(날씨 API, 방문자 수, 글꼴 등)는 건드리지 않음.
const CACHE = 'snowradar-v1';
const BASE = '/snowradar/';
const PRECACHE = [
  BASE, BASE + 'index.html', BASE + 'bns.html', BASE + 'privacy.html',
  BASE + 'app.webmanifest', BASE + 'app_icon_192.png?v=2', BASE + 'app_icon_512.png?v=2'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(PRECACHE.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('snowradar-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

const OFFLINE = `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#0b1433"><title>스노우레이더 · 오프라인</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1433;color:#eef2ff;font:16px/1.6 system-ui,sans-serif;text-align:center;padding:24px}button{margin-top:16px;padding:10px 20px;border-radius:10px;border:1px solid #4fc1c6;background:#121d45;color:#eef2ff;font-size:16px}</style></head><body><div><h1>인터넷에 연결되어 있지 않아요</h1><p>연결된 뒤 다시 열어 주세요.</p><button onclick="location.reload()">다시 시도</button></div></body></html>`;

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  if (url.pathname.startsWith(BASE + 'live/')) return; // 자동 수집 결과는 늘 새로 받음(저장하지 않음)

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => caches.match(req, { ignoreSearch: true })
        .then(r => r || caches.match(url.pathname.endsWith('bns.html') ? BASE + 'bns.html' : BASE))
        .then(r => r || new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(hit => {
      const net = fetch(req).then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
