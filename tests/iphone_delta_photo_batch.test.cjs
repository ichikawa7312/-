'use strict';
// Genuine shared-photo runtime + IndexedDB; synthetic bytes and identities.
// This test runs only on disposable stores. No remote Supabase requests.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {webcrypto,createHash}=require('node:crypto');
const fake=require('fake-indexeddb');
const A=require('../sentlog/delta-sync-assets.js'),T=require('../sentlog/delta-sync-asset-transport.js');
const D=require('../sentlog/delta-sync-core.js'),C=require('../sentlog/record-collaboration.js');
const source=fs.readFileSync('sentlog/delta-sync-asset-runtime.js','utf8');

const scope={ownerId:'10000000-0000-4000-8000-000000000001',
 projectId:'10000000-0000-4000-8000-000000000002',deviceId:'10000000-0000-4000-8000-000000000003'};
const photoCount=29,uuid=n=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const bytes=new Blob(['test-owned-photo-byte-sequence'],{type:'image/jpeg'});
const sha=createHash('sha256').update('test-owned-photo-byte-sequence').digest('hex');
const photoId=n=>'photo-'+String(n).padStart(3,'0');
const rows=Array.from({length:photoCount},(_,i)=>({
 id:uuid(i+1),owner_id:scope.ownerId,project_id:scope.projectId,
 kind:'photo',status:'uploaded',file_name:'shared.jpg',client_key:'photo:drawing:'+photoId(i),
 source_device_id:scope.deviceId,storage_path:scope.ownerId+'/'+scope.projectId+'/photos/'+photoId(i)+'.jpg',
 mime_type:'image/jpeg',sha256:sha,byte_size:bytes.size,
 metadata:{drawing_id:'drawing',photo_id:photoId(i),local_project_key:'local-project'}
}));
const record=C.upgrade({id:'record',type:'point',photos:rows.map(r=>({
 id:r.metadata.photo_id,sha256:r.sha256,size:r.byte_size,type:r.mime_type,name:r.file_name
}))});
const snapshot={version:2,scope:structuredClone(scope),cursor:0,records:{
 [D.keyOf('drawing','record')]:record},outbox:[]};
async function scenario(userAgent,limit,finishPages=false){
 const databaseName='sentlog-delta-assets-test-memory-'+userAgent.replace(/\W/g,'').slice(0,18);
 const store=A.createIndexedDBStore({...scope,indexedDB:new fake.IDBFactory(),databaseName});
 const files=new Map(),local=new Map();const photoChecks=[],received=[];
 let sessionEpoch=1,token=Object.freeze({}),fullClones=0;
 const root={navigator:{userAgent},Blob,crypto:webcrypto,console,Map,Set,Date,AbortController,setTimeout,
  structuredClone(input){if(input?.version===2&&input?.records)fullClones++;return structuredClone(input);},
  localStorage:{getItem:key=>local.get(key)||null,setItem:(key,value)=>local.set(key,String(value))},
  SentlogDeltaAssets:A,SentlogDeltaAssetTransport:T,SentlogDeltaSyncCore:D};
 root.window=root;vm.createContext(root);vm.runInContext(source,root);
 const transport={getScope:()=>scope,online:()=>true,listPhotos:async({clientKeys}={})=>{
   if(clientKeys){assert(clientKeys.length<=limit);return structuredClone(rows.filter(r=>clientKeys.includes(r.client_key)));}
   return structuredClone(rows);
  },
  download:async(ref)=>bytes,uploadPhoto:async()=>{throw Error('unexpected upload')},
  acknowledge:async ref=>({...structuredClone(ref),deviceId:scope.deviceId,durable:true})
 };
 const localFiles={getCapabilities:()=>({guarded:true,onlyIfMissing:true}),
  assertExclusive:()=>true,async withLock(_,fn){return fn();},
  async read(key){photoChecks.push(key);return files.get(key);},
  async write(key,blob,options){options.validate();assert.equal(options.onlyIfMissing,true);
   assert(!files.has(key),'never replace original or existing shared file');
   files.set(key,blob);return {written:true,value:blob};}
 };
 const create=()=>root.SentlogDeltaAssetRuntime.createRuntime({scope,store,transport,localFiles,
   currentScope:()=>scope,currentSnapshotToken:()=>token,authGeneration:()=>sessionEpoch,
   subscribeAuth:()=>()=>{},onPhotoReceived:x=>received.push(x)});
 let runtime=create(),status,rounds=0,everComplete=false;
 try{
  for(;rounds<10;rounds++){
   const before=photoChecks.length;
   status=await runtime.sync({snapshot,snapshotToken:token,finishPages});
   const checked=new Set(photoChecks.slice(before));
   if(!finishPages&&Number.isFinite(limit))assert(checked.size<=limit,
    'iPhone photo file IO must be bounded by '+limit+', got '+checked.size);
   assert.equal(status.total,photoCount,'must not hide unvisited references');
   if(status.complete){everComplete=true;break;}
   assert(status.pending>0,'partial round cannot claim zero pending');
   const cover=A.combinedStatus({scope,snapshotToken:token,level:'ok',pending:0,blocked:0,conflicts:0},
     status.photoStatus,{scope,recordSnapshotToken:token,references:status.references});
   assert.equal(cover.complete,false,'partial round cannot certify an archive');
  }
  assert(everComplete,'all '+photoCount+' eventually receive exact verified receipts');
  assert.equal(status.pending,0);
  assert.equal(files.size,photoCount);
  assert.equal(received.length,photoCount);
  assert.deepEqual([...files.values()],Array(photoCount).fill(bytes),'every saved byte is original shared Blob');
  const cover=A.combinedStatus({scope,snapshotToken:token,level:'ok',pending:0,blocked:0,conflicts:0},
    status.photoStatus,{scope,recordSnapshotToken:token,references:status.references});
  assert.equal(cover.complete,true,'full proof must remain compatible with existing archive validation');
  assert.equal(fullClones,rounds+1,
    'only one owned full-history snapshot per photo round; collectPhotos must never clone it again');
  if(finishPages)assert.equal(rounds,0);
  else if(Number.isFinite(limit))assert(rounds+1>=Math.ceil(photoCount/limit));
  console.log('PASS '+userAgent+': '+photoCount+' exact photo receipts in '+(rounds+1)+
   ' bounded rounds, original bytes intact, archive proof safe, '+fullClones+' snapshots');
 }finally{runtime.close();store.close();}
}
(async()=>{
 await scenario('Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)',12);
 await scenario('Mozilla/5.0 (iPad; CPU OS 26_6 like Mac OS X)',24);
 await scenario('Mozilla/5.0 (Windows NT 10.0; Win64; x64)',Infinity);
 await scenario('Mozilla/5.0 (iPhone; bounded full delivery)',12,true);
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
