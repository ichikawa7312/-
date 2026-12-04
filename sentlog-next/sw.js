const cacheName = 'sentlog-next-lab-shell-3';
const paths = ['index.html','app.js','account.js','sync.js','storage.js','config.js','supabase-client.js','style.css'];
const urls = paths.map(path => new URL(path,self.registration.scope).href);
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all(urls.map(async url => {
      const response = await fetch(url,{cache:'reload',redirect:'error'});
      if (!response.ok || (url.endsWith('.js') && !/javascript/.test(response.headers.get('content-type') || ''))) {
        throw new Error('アプリを取得できませんでした。');
      }
      await cache.put(url,response);
    }));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await Promise.all(['sentlog-next-lab-shell-1','sentlog-next-lab-shell-2'].map(key => caches.delete(key)));
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const key = url.href === self.registration.scope ? urls[0] : url.href;
  if (urls.includes(key)) event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(key)) || fetch(event.request)));
});
