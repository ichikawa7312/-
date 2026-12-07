// Build: 20261207a5e17c01
importScripts('./assets.js');
const prefix='arukulog-field-', name=prefix+self.ArkShell.version+'-ledger-modal-v1';
const scope=self.registration.scope;
const base=new URL(scope).pathname;
const assets=new Set(self.ArkShell.files.map(f=>base+f));
self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(name);
  const list=[...assets];
  // Limit simultaneous requests on phones. Activate only after the complete editor is available offline.
  for(let i=0;i<list.length;i+=6) await Promise.all(list.slice(i,i+6).map(async path=>{
    const response=await fetch(path,{cache:'reload',redirect:'error'});
    if(!response.ok || (/\.js$/.test(path) && !/javascript/i.test(response.headers.get('content-type')||''))) throw Error('アプリの取得に失敗しました');
    await cache.put(path,response);
  }));
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  await self.clients.claim();
  for(const key of await caches.keys()) if((key.startsWith(prefix)||key.startsWith('sentlog-next-lab-shell-'))&&key!==name) await caches.delete(key);
})()));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  if(url.origin!==new URL(scope).origin) return;
  const path=url.pathname===base?base+'index.html':url.pathname;
  if(assets.has(path)) event.respondWith(caches.open(name).then(async c=>(await c.match(path))||fetch(event.request)));
});
