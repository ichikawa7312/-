'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const photo=fs.readFileSync('sentlog/photo-recovery.js','utf8');
// Run against the assembled module, never a live account or real IndexedDB.
async function verifyPhotoReceiveLifecycle(){
 const {webcrypto,createHash}=require('node:crypto');
 const bytes=Buffer.from('verified synthetic photo'),sha=createHash('sha256').update(bytes).digest('hex');
 const blob=new Blob([bytes],{type:'image/jpeg'});
 const rows=['one','two'].map(id=>({id,project_id:'project',status:'uploaded',file_name:id+'.jpg',mime_type:'image/jpeg',byte_size:blob.size,sha256:sha,metadata:{drawing_id:'drawing',photo_id:id}}));
 const files=new Map(rows.map(a=>['photo:drawing:'+a.id,blob]));
 const listeners=new Map(),documentListeners=new Map(),reads=[],acks=[],writes=[],downloads=[];
 let connections=0;
 class ControlledReader{
  readAsArrayBuffer(value){
   assert.equal(connections,1,'keep the IDB connection open during local byte reading');
   this.value=value;this.readyState=1;reads.push(this);
  }
  abort(){this.aborted=true;this.readyState=2;this.onabort?.();}
  async succeed(){this.result=await this.value.arrayBuffer();this.readyState=2;this.onload?.();}
  fail(){this.error=Error('synthetic unreadable local Blob');this.readyState=2;this.onerror?.();}
 }
 const ctx={Blob,File,Response,AbortController,FileReader:ControlledReader,crypto:webcrypto,Uint8Array,Map,Set,Date,JSON,Promise,console,
  location:{pathname:'/sentlog/'},navigator:{onLine:true},localStorage:{getItem(key){
   if(key==='sentlogCloudSessionV1')return JSON.stringify({user:{id:'owner'},access_token:'synthetic',expires_at:9999999999});
   if(key==='sentlogCloudDeviceV1')return 'phone';return null;
  }},
  document:{hidden:false,getElementById:()=>null,querySelector:()=>null,createElement:()=>({style:{},setAttribute(){}}),addEventListener:(name,fn)=>documentListeners.set(name,fn)},
  addEventListener:(name,fn)=>listeners.set(name,fn),setTimeout(fn,ms){if(ms===0)queueMicrotask(fn);return 1;},clearTimeout(){},setInterval(){return 1;},
  sentlogAppReady:Promise.resolve(),sentlogManagementSession:async()=>{},sentlogCaptureAssetReceiveScope:()=>()=>{},
  SentlogRecords:{ready:true,failed:false,getItem(key){return key==='surveyFieldNoteWorkspaceV1'?JSON.stringify({projects:[{drawings:[{id:'drawing'}]}]}):JSON.stringify({shapes:[{photos:rows.map(a=>({id:a.id}))}]});},
   async openFilesDatabase(){connections++;return {transaction:()=>({objectStore:()=>({get(key){const r={};queueMicrotask(()=>{r.result=files.get(key);r.onsuccess();});return r;}})}),close(){connections--;}};},
   async writeFile(...args){writes.push(args);throw Error('unexpected write');}},
  SentlogSyncTraffic:{withFileLock:async(_,fn)=>fn(),async ack(kind,a,id,send){assert.equal(kind,'photo');await send({p_asset_id:a.id,p_device_id:id});}},
  async fetch(url,options){const u=new URL(url);if(u.pathname.endsWith('/sentlog_projects'))return new Response(JSON.stringify([{id:'project'}]));
   if(u.pathname.endsWith('/sentlog_assets'))return new Response(JSON.stringify(rows));
   if(u.pathname.endsWith('/rpc/sentlog_ack_photo')){acks.push(JSON.parse(options.body).p_asset_id);return new Response('{}');}
   downloads.push(u.pathname);throw Error('unexpected network request');}
 };
 ctx.window=ctx;vm.createContext(ctx);vm.runInContext(photo,ctx);
 // WebCrypto completes on a worker, not within a fixed number of event-loop
 // turns. Keep a real deadline and the exact reader-count assertion.
 const waitRead=async n=>{
  const deadline=Date.now()+5000;
  while(reads.length<n&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(reads.length,n,'expected one next reader');return reads[n-1];
 };
 for(const kind of ['offline','pagehide','hidden']){
  const start=reads.length,cycle=ctx.sentlogCheckPhotoRecovery();const reader=await waitRead(start+1);
  const late=reader.onload;
  if(kind==='offline'){ctx.navigator.onLine=false;listeners.get('offline')();}
  if(kind==='pagehide')listeners.get('pagehide')();
  if(kind==='hidden'){ctx.document.hidden=true;documentListeners.get('visibilitychange')();}
  assert.equal(reader.aborted,true,'interrupt active FileReader on '+kind);
  // A stale completion must not authorize ACK, overwrite or another read.
  late?.();await cycle;
  assert.equal(reads.length,start+1);assert.equal(acks.length,0);assert.equal(connections,0);
  assert.equal(writes.length,0);assert.equal(downloads.length,0);
  if(kind==='offline'){ctx.navigator.onLine=true;await listeners.get('online')();}
  if(kind==='pagehide')listeners.get('pageshow')();
  if(kind==='hidden'){ctx.document.hidden=false;await documentListeners.get('visibilitychange')();}
 }
 // An actual read error is not interpreted as a missing photo.
 let start=reads.length,cycle=ctx.sentlogCheckPhotoRecovery();
 (await waitRead(start+1)).fail();await (await waitRead(start+2)).succeed();await cycle;
 assert.deepEqual(acks,['two']);assert.equal(writes.length,0);assert.equal(downloads.length,0);assert.equal(connections,0);
 // A fresh cycle after foreground/network recovery verifies the same local data.
 start=reads.length;cycle=ctx.sentlogCheckPhotoRecovery();
 await (await waitRead(start+1)).succeed();await (await waitRead(start+2)).succeed();await cycle;
 assert.deepEqual(acks,['two','one','two']);assert.equal(connections,0);
 assert.equal(writes.length,0);assert.equal(downloads.length,0);
 for(const value of files.values())assert.equal(createHash('sha256').update(Buffer.from(await value.arrayBuffer())).digest('hex'),sha);
 console.log('PASS legacy photo lifecycle: offline/pagehide/hidden abort, stale completion rejected, unreadable local retained, verified retry, unchanged bytes');
}
verifyPhotoReceiveLifecycle().catch(error=>{console.error(error);process.exitCode=1;});
