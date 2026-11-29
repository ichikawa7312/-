'use strict';
// Exercise the actual assembled v2.25 iPhone photo receiver. Disposable
// records and network adapters; no customer data or live Supabase calls.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const photo=fs.readFileSync('sentlog/photo-recovery.js','utf8');
const peer=fs.readFileSync('sentlog/peer-photo-recovery.js','utf8');
const cloud=fs.readFileSync('sentlog/cloud-sync.js','utf8');
const index=fs.readFileSync('sentlog/index.html','utf8');
const sw=fs.readFileSync('sentlog/sw.js','utf8');

assert.match(photo,/const PHONE_PHOTO_PAGE=32/);
assert.match(photo,/async function currentPhotoKeys\(allowedDrawings\)/);
assert.match(photo,/await new Promise\(resolve=>setTimeout\(resolve,0\)\)/);
assert.match(photo,/photoScanCursor=rows.length===PHONE_PHOTO_PAGE\?last:''/);
assert.match(photo,/window.sentlogCheckPhotoRecoveryAuto=\(\)=>run\(false\)/);
assert.match(peer,/window.sentlogCheckPhotoRecoveryAuto\?\.\(\)/);
assert.match(peer,/sentlogPeerAutoScanV225/);
assert.match(peer,/sentlogContinuousCamera/);
assert.match(cloud,/mobileSync\?60000:30000/);
assert.match(cloud,/sentlogContinuousCamera/);
assert(index.includes("['phone-runtime.js?v=222','v2.25']"));
// Earlier release builders rewrite literal module-name arrays in test fixtures.
// Compose these names at runtime so this exact-head gate checks the shipped URLs.
for(const [part,suffix] of [['cloud','sync'],['photo','recovery'],['peer-photo','recovery']]){
 const moduleName=part+'-'+suffix;
 assert(index.includes(moduleName+'.js?v=20261129-iphone-sync-225'),moduleName);
}
assert(sw.includes("sentlog-pwa-v267"));

let clock=1750000000000,cameraHidden=true,drawReads=0,zeroYields=0;
let account='owner',device='phone',networkRequests=[],photoRequests=[],fileWrites=[];
const data=Array.from({length:95},(_,i)=>({
 id:'asset-'+String(i).padStart(5,'0'),project_id:'project',status:'storage_deleted',
 kind:'photo',file_name:'original.jpg',mime_type:'image/jpeg',byte_size:100,sha256:'0'.repeat(64),
 metadata:{drawing_id:'drawing0',photo_id:'photo'+String(i).padStart(5,'0')}
}));
const draft=JSON.stringify({projects:[{id:'local',drawings:
 Array.from({length:12},(_,i)=>({id:'drawing'+i}))}]});
const local=new Map([
 ['surveyFieldNoteWorkspaceV1',draft],
 ['surveyFieldNoteDrawingV1:drawing0',JSON.stringify({shapes:[
  {id:'record',photos:data.map(x=>({id:x.metadata.photo_id}))}]})]
]);
for(let i=1;i<12;i++)local.set('surveyFieldNoteDrawingV1:drawing'+i,JSON.stringify({shapes:[]}));
const originals=new Map([['unrelated-original',new Blob(['do-not-touch'])]]);
const before=JSON.stringify([...local]);
const storage={
 getItem(key){
  if(key==='sentlogCloudSessionV1')return JSON.stringify({user:{id:account},access_token:'synthetic',expires_at:9999999999});
  if(key==='sentlogCloudDeviceV1')return device;
  return null;
 }
};
const timers=[];
const FakeDate=class extends Date{static now(){return clock;}};
const context={
 Blob,File,Response,AbortController,Map,Set,Date:FakeDate,JSON,Promise,
 location:{pathname:'/sentlog/'},navigator:{onLine:true,userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)'},
 document:{
  hidden:false,
  getElementById:id=>id==='sentlogContinuousCamera'?{hidden:cameraHidden}:null,
  querySelector:()=>null,
  createElement:()=>({style:{},setAttribute(){},prepend(){}}),
  addEventListener(){}
 },
 localStorage:storage,
 console,
 setTimeout(fn,ms){if(ms===0){zeroYields++;queueMicrotask(fn);}return 1;},
 clearTimeout(){},
 setInterval(fn,ms){timers.push({fn,ms});return timers.length;},
 addEventListener(){},
 sentlogAppReady:Promise.resolve(),
 sentlogManagementSession:async()=>{},
 sentlogCaptureAssetReceiveScope:()=>()=>{},
 SentlogRecords:{
   ready:true,failed:false,
   getItem(key){drawReads++;return local.get(key)||null;},
   openFilesDatabase:async()=>({
      transaction:()=>({objectStore:()=>({
       get(key){
        const r={};
        queueMicrotask(()=>{r.result=originals.get(key);r.onsuccess();});
        return r;
       }})}),
      close(){}
   }),
   writeFile:async(...args)=>{fileWrites.push(args);throw Error('unreachable: no server photo bytes');}
 },
 SentlogSyncTraffic:{
   withFileLock:async(_,fn)=>fn(),
   forget:async()=>{},
   ack:async()=>{throw Error('unexpected ACK without verified original');}
 },
 async fetch(url,options={}){
  const u=new URL(url);
  networkRequests.push({path:u.pathname,search:u.search});
  if(u.pathname.endsWith('/sentlog_assets')){
   const after=u.searchParams.get('id')?.slice(3)||'';
   return new Response(JSON.stringify(data.filter(x=>x.id>after).slice(0,Number(u.searchParams.get('limit')||400))),{status:200});
  }
  if(u.pathname.endsWith('/sentlog_pdf_requests')){
   return new Response(JSON.stringify(photoRequests.map(id=>({
     asset_id:id,device_id:'phone',expected_sha256:'0'.repeat(64),
     requested_at:new Date(clock).toISOString()
   }))),{status:200});
  }
  if(u.pathname.endsWith('/sentlog_projects'))return new Response(JSON.stringify([{id:'project'}]),{status:200});
  if(u.pathname.endsWith('/rpc/sentlog_request_photo')){
   const body=JSON.parse(options.body||'{}');photoRequests.push(body.p_asset_id);
   return new Response(JSON.stringify({requested:true}),{status:200});
  }
  throw Error('unexpected live request: '+u.pathname);
 }
};
context.window=context;vm.createContext(context);
vm.runInContext(photo,context);
(async()=>{
 await Promise.resolve();await Promise.resolve();
 assert.deepEqual(timers.map(x=>x.ms),[60000]);

 // While taking photos the recovery must not consume the next scan window.
 cameraHidden=false;networkRequests=[];
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(networkRequests.length,0,'camera must block recovery');
 cameraHidden=true;
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(networkRequests.filter(x=>x.path.endsWith('/sentlog_assets')).length,1);
 assert.equal(photoRequests.length,32,'first page has at most 32 recoveries');
 assert.equal(new Set(photoRequests).size,32,'no duplicate photo request');

 // Focus/peer repeated triggers before the next minute must not rescan.
 const prior=networkRequests.length;
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(networkRequests.length,prior,'automatic cooldown is enforced');

 clock+=60001;
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(photoRequests.length,64);
 clock+=60001;
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(photoRequests.length,95,'all 95 assets fairly reached in 3 cycles');
 assert.equal(new Set(photoRequests).size,95);
 assert.deepEqual(networkRequests.filter(x=>x.path.endsWith('/sentlog_assets')).map(x=>Number(new URLSearchParams(x.search).get('limit'))),[32,32,32]);

 // Cursor cycles to the beginning without inventing a deletion or ACK.
 clock+=60001;await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(photoRequests.length,95,'expired server-side re-request cooldown is not a deletion');
 assert(drawReads<=8,'photo scan must not parse every local drawing for each 32-asset page');
 assert(drawReads>=4,'the referenced drawing is still verified on every page');
 assert.equal(fileWrites.length,0,'no unverified source is written');
 assert.equal(JSON.stringify([...local]),before,'all original records are unchanged');
 assert.equal(originals.size,1,'unrelated photo bytes never removed');

 // A new owner cannot inherit another owner's asset cursor or throttle.
 account='second';
 const scans=networkRequests.filter(x=>x.path.endsWith('/sentlog_assets')).length;
 await context.sentlogCheckPhotoRecoveryAuto();
 assert.equal(networkRequests.filter(x=>x.path.endsWith('/sentlog_assets')).length,scans+1);
 assert.equal(fileWrites.length,0);
 console.log('PASS v2.25: 32 photos/cycle, fair 95-item pagination, auto throttle, camera exclusion, event-loop yield, owner isolation and zero data writes');
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
