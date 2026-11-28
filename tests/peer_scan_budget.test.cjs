'use strict';
// The real post-build peer relay with disposable PostgREST/IndexedDB adapters.
// A backlog with 2,600 missing photos must neither flood the API nor starve
// the 2,601st deliverable photo. No live network, customer data or writes.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {webcrypto,createHash}=require('node:crypto');
const source=fs.readFileSync('sentlog/peer-photo-recovery.js','utf8');
assert(source.includes('let requestCursor=null')&&source.includes('setInterval(run,60000)'));
const original=new Blob(['fixed-native-shared-photo'],{type:'image/jpeg'});
const sha256=createHash('sha256').update('fixed-native-shared-photo').digest('hex');
const created=new Date().toISOString();
const photos=Array.from({length:2600},(_,i)=>({asset_id:'0'+String(i).padStart(5,'0'),device_id:'peer',expected_sha256:sha256,requested_at:created}));
photos.push({asset_id:'z-verified',device_id:'peer',expected_sha256:sha256,requested_at:created});
let session={access_token:'synthetic',user:{id:'owner'},expires_at:9999999999};
let device='donor';
let published=false,networkCalls=[],written=[],interval,intervalMs;
const storedOriginals=new Map([['photo:drawing:photo',original]]);
const ctx={
 Blob,File,Response,AbortController,Map,Set,Date,crypto:webcrypto,console,
 location:{pathname:'/sentlog/'},navigator:{onLine:true},
 document:{hidden:false,getElementById:()=>null,querySelector:()=>({append(){}}),createElement:()=>({style:{},setAttribute(){},set textContent(v){}}),addEventListener(){}},
 localStorage:{getItem:key=>key==='sentlogCloudDeviceV1'?device:key==='sentlogCloudSessionV1'?JSON.stringify(session):null},
 setTimeout(){},clearTimeout(){},setInterval(fn,ms){interval=fn;intervalMs=ms;},addEventListener(){},
 SentlogRecords:{ready:true},sentlogAppReady:Promise.resolve(),sentlogManagementSession:async()=>{},
 indexedDB:{open(){const q={};queueMicrotask(()=>{q.result={close(){},transaction(){return {objectStore(){return {get(key){const r={};queueMicrotask(()=>{r.result=storedOriginals.get(key);r.onsuccess()});return r;}}}}}};q.onsuccess()});return q;}},
 async fetch(url,options={}){
  const u=new URL(url),q=u.searchParams,body=options.body&&typeof options.body==='string'?JSON.parse(options.body):null;
  networkCalls.push({pathname:u.pathname,query:u.search,method:options.method||'GET'});
  let data=[];
  if(u.pathname.endsWith('/sentlog_devices'))data=q.has('id')?[]:[{id:'peer',device_type:'ipad',last_seen_at:created}];
  else if(u.pathname.endsWith('/sentlog_projects'))data=q.has('id')?[]:[{id:'project'}];
  else if(u.pathname.endsWith('/sentlog_pdf_requests')){
   data=photos.filter(row=>row.device_id==='peer');
   if(q.has('or')){
    const after=q.get('or').match(/asset_id.gt.([^,]+)/);
    assert(after,'required cursor');
    data=data.filter(row=>row.asset_id>after[1]);
   }
   data=data.slice(0,Number(q.get('limit')||400));
  }else if(u.pathname.endsWith('/sentlog_assets')){
   // The historical backlog has no locally available files. Only the final
   // entry has matching cloud metadata, forcing a fair sweep.
   data=!published&&q.get('id')?.includes('z-verified')?[{
    id:'z-verified',owner_id:session.user.id,project_id:'project',
    kind:'photo',status:'storage_deleted',mime_type:'image/jpeg',
    sha256,byte_size:original.size,metadata:{drawing_id:'drawing',photo_id:'photo'}}]:[];
  }else if(u.pathname.endsWith('/rpc/sentlog_device_photo_redelivery_v1')){
   if(body.p_action==='claim'){written.push('claim');data={claimed:true,token:'claim-1',storage_path:'owner/project/device-redelivery/z-verified/claim-1.jpg'};}
   else {assert.equal(body.p_action,'finish');written.push('finish');published=true;data={published:true};}
  }else if(u.pathname.startsWith('/storage/v1/object/')){
   assert.equal(options.headers['x-upsert'],'false');assert.equal(createHash('sha256').update(Buffer.from(await options.body.arrayBuffer())).digest('hex'),sha256);
   written.push('upload');data={};
  }else throw Error('Unexpected synthetic URL '+u.pathname);
  return new Response(JSON.stringify(data),{status:200});
 }
};
const anchor=' window.sentlogCheckPeerPhotos=()=>run(true);';
assert.equal(source.split(anchor).length-1,1,'test must instrument the exact production auto path');
const instrumented=source.replace(anchor,
  ' window.sentlogCheckPeerPhotosAutoForTest=()=>run(false);\n'+anchor);
ctx.window=ctx;vm.createContext(ctx);vm.runInContext(instrumented,ctx);
const counts=()=>({requests:networkCalls.filter(x=>x.pathname.endsWith('/sentlog_pdf_requests')).length,
 assets:networkCalls.filter(x=>x.pathname.endsWith('/sentlog_assets')).length});
(async()=>{
 assert(source.includes('setInterval(run,60000)'),'automatic polling must not run every 15 seconds');
 const prior=[...storedOriginals];
 await ctx.sentlogCheckPeerPhotos();
 assert.deepEqual(written,[]);assert.deepEqual([...storedOriginals],prior);
 assert.deepEqual(counts(),{requests:3,assets:15});
 await ctx.sentlogCheckPeerPhotosAutoForTest();
 assert.deepEqual(counts(),{requests:3,assets:15},'background polling must not bypass the cooldown');
 await ctx.sentlogCheckPeerPhotos();
 assert.deepEqual(counts(),{requests:6,assets:30});
 assert.deepEqual(written,[],'unavailable old photos must never be invented');
 await ctx.sentlogCheckPeerPhotos();
 assert.deepEqual(written,['claim','upload','finish'],'last deliverable photo must not starve behind missing earlier IDs');
 assert(published);assert.deepEqual([...storedOriginals],prior,'local source never overwritten/deleted');
 const end=counts();assert(end.requests<=9&&end.assets<=33,end);
 assert(source.includes("if(!Array.isArray(rows))throw")&&source.includes("requestCursor=exhausted?null:last"),
  'invalid cursor pages must fail closed');
 assert(source.includes("deliveryGuard.take(a)")&&source.includes("await digest(blob)"),
  'sender must retain exact SHA and issuance fences');
 console.log('PASS bounded peer scans: 1200 requests and 15 asset GET max per 60s, no starvation after 2600 missing, no original overwrite');
})().catch(e=>{console.error(e);process.exitCode=1;});
