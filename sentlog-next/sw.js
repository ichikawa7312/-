const cacheName = 'sentlog-next-lab-shell-1';
const paths = ['index.html','app.js','storage.js','style.css'];
const urls = paths.map(path => new URL(path, self.registration.scope).href);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all(urls.map(async url => {
      const response = await fetch(url, {cache: 'reload', redirect: 'error'});
      if (!response.ok) throw new Error('アプリを取得できませんでした。');
      await cache.put(url, response);
    }));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const requestURL = new URL(event.request.url);
  const key = requestURL.href === self.registration.scope ? urls[0] : requestURL.href;
  if (!urls.includes(key)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(key)) || fetch(event.request)));
});
