/* Standalone synthetic trial only. No network fallback. */
const CACHE='sentlog-physical-receipt-trial-__BUILD_SHA__';
const ASSETS=['./index.html','./trial.webmanifest','./trial.css','./trial.js','./record-collaboration.js','./delta-sync-core.js','./delta-sync-transport.js','./delta-sync-recovery-session.js'];
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(u.origin!==self.location.origin||e.request.method!=='GET'){e.respondWith(Response.error());return;}
 const target=u.pathname==='/'?new URL('./index.html',self.location):u;
 e.respondWith(caches.open(CACHE).then(c=>c.match(target.href)).then(r=>r||Response.error()));});
