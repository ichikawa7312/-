'use strict';
/* The final assembled app, including its dynamically written loader, must share the fence. */
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=path.resolve(process.argv[2]||path.join(__dirname,'..'));
const read=name=>fs.readFileSync(path.join(root,'sentlog',name),'utf8');
const marker='sentlog-device-project-purge-fence-v1',tag='20261210-device-project-purge-throughput';
const html=read('index.html'),worker=read('sw.js');
assert(html.indexOf('device-project-purge-fence.js')<html.indexOf('record-store.js'));
assert(html.indexOf('SentlogDeviceProjectPurgeFence.assertReady();')<html.indexOf('await window.SentlogRecords.init();'));
assert(html.includes('SentlogRecords?.projectPurgeFenceVersion!==1'));
assert(html.includes('SentlogDeviceProjectPurgeFence.stateVersion!==2'));
assert(html.includes("purgeLink.href='./device-project-purge.html'"));
assert(html.includes("window.SentlogDeviceProjectPurgeFence.installEntry();"));
assert(read('record-store.js').includes('projectPurgeStartupGuard();'));
assert(read('record-store.js').includes('projectPurgeFenceVersion:1'));
for(const name of ['record-store.js','archive.js','cloud-sync.js','delta-sync-app-runtime.js','pc-intake-records.js','pc-intake-round.js','pc-intake-batch.js','original-photo-store.js','sync-view.js','pc-intake-entry.js','phone-runtime.js']){
 assert(read(name).includes(marker),name+' missing marker');
 assert(html.includes("['"+name+'?v='+tag+"','"+marker+"']"),name+' unverified loader resource');
 assert(!new RegExp(name.replaceAll('.','\\.')+'\\?v=(?!'+tag+')').test(html),name+' has stale loader resource');
}
assert(read('archive.js').includes('SentlogDeviceProjectPurgeFence.makeButton(p)'));
assert(read('archive.js').includes('SentlogDeviceProjectPurgeFence.isBlocked(p.id)'));
assert(read('cloud-sync.js').includes('SentlogDeviceProjectPurgeFence.assertProjectAllowed(cp)'));
assert(read('pc-intake-round.js').includes('page.filter(t=>!root.SentlogDeviceProjectPurgeFence?.isBlocked(t))'));
assert(read('pc-intake-batch.js').includes('isBlocked(e.project_key)'));
assert(read('pc-intake-entry.js').includes("await import('./cloud-sync.js?v="+tag+"');"));
assert(read('storage-maintenance.html').includes('device-project-purge-fence.js?v='+tag));
for(const name of ['device-project-purge.html','device-project-purge-page.js','device-project-purge-store.js','device-project-purge-fence.js'])assert(worker.includes("'"+name+"'"),name+' not cached offline');
assert(worker.includes("'sentlog-pwa-v289'"));
assert.equal((read('phone-runtime.js').match(/v2\.45/g)||[]).length,4);
assert(!read('phone-runtime.js').includes('v2.43'));
assert(read('device-project-purge.html').includes('v2.45'));
for(const resource of ['device-project-purge-store.js','device-project-purge-page.js'])assert(read('device-project-purge.html').includes(resource+'?v=20261210-device-purge-2'),resource+' needs matching recovery-page version');
for(const text of [html,...Array.from({length:1},()=>Array.from({length:9},(_,i)=>read('part0'+(i+1)+'.txt')).join(''))]){
 for(const match of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
  if(/\bsrc\s*=/.test(match[1])||/type\s*=\s*['"]module/.test(match[1]))continue;
  new vm.Script(match[2],{filename:'assembled-inline-script.js'});
 }
}
console.log('PASS assembled purge release: earliest startup gate, receive guards, cache versions and loader script syntax');
