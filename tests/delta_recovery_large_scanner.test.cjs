'use strict';
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {IDBFactory,IDBDatabase,IDBObjectStore}=require('fake-indexeddb');
const {inspectRetainedWal,inspectRetainedWalSnapshot,inspectOriginalStore}=require('../tools/iphone-scope-recovery-wal.cjs');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {inspectRecoveryEvidence}=require('../tools/iphone-scope-recovery-disk.cjs');
const MiB=1024*1024,GiB=1024*MiB,old={ownerId:'owner',projectId:'project',deviceId:'old'},scope={...old,deviceId:'current'};
const DB='surveyFieldNoteDB',J='sentlog_delta_journal_v1',K='sentlog_delta_control_v1',F='files';
const WS='__sentlog_record__:surveyFieldNoteWorkspaceV1',localProjectId='local',baselineId='baseline';
const workspace={projects:[{id:localProjectId,drawings:[{id:'local-d'},{id:'duplicate'}]},
  {id:'foreign',drawings:[{id:'away'},{id:'removed'},{id:'duplicate'}]}]};
const options=f=>({indexedDB:f,oldScope:old,scope,localProjectId,baselineId,currentScope:()=>scope,relevantDrawingIds:['local-d']});
function open(f,name,version,stores){return new Promise((resolve,reject)=>{const q=f.open(name,version);
  q.onupgradeneeded=()=>{for(const store of stores)q.result.createObjectStore(store);};
  q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});}
async function put(f,name,version,stores,entries){const db=await open(f,name,version,stores);try{
  await new Promise((resolve,reject)=>{const tx=db.transaction(stores,'readwrite');
    for(const [store,key,value] of entries)tx.objectStore(store).put(value,key);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}finally{db.close();}}
async function setup(entries=[],rows=[],ws=workspace){const f=new IDBFactory();
  await put(f,DB,2,[J,K,F],[[K,'binding:'+localProjectId,{version:1,kind:'binding',id:'binding',scope:old,
    localProjectId,baselineId,phase:'active',ackedSeq:rows.length,cutoffSeq:0}],
    [K,'clock',rows.length],[F,WS,JSON.stringify(ws)],...rows.map((row,index)=>[J,index+1,row]),
    ...entries.map(([key,value])=>[F,key,value])]);return f;}
const intent=files=>({version:1,kind:'sentlog-app-intent',id:'intent',seq:1,projectIds:[localProjectId],drawingIds:[],changes:[],files});
async function readonlyRead(run,{onRead}={}){
  const transaction=IDBDatabase.prototype.transaction,read=Blob.prototype.arrayBuffer;
  const methods=['add','put','delete','clear'],saved=methods.map(key=>IDBObjectStore.prototype[key]);
  const stats={calls:0,bytes:0,max:0,inflight:0,maxInflight:0};
  IDBDatabase.prototype.transaction=function(stores,mode,...rest){assert.equal(mode,'readonly');return transaction.call(this,stores,mode,...rest);};
  for(const key of methods)IDBObjectStore.prototype[key]=function(){throw Error('Scanner attempted a source write: '+key);};
  Blob.prototype.arrayBuffer=async function(){
    assert.ok(this.size<=MiB,'No full-file arrayBuffer or read larger than 1 MiB');
    stats.calls++;stats.bytes+=this.size;stats.max=Math.max(stats.max,this.size);
    stats.maxInflight=Math.max(stats.maxInflight,++stats.inflight);
    try{const bytes=await read.call(this);return onRead?await onRead(bytes,stats):bytes;}finally{stats.inflight--;}
  };
  try{return {value:await run(),stats};}finally{
    IDBDatabase.prototype.transaction=transaction;Blob.prototype.arrayBuffer=read;
    methods.forEach((key,index)=>{IDBObjectStore.prototype[key]=saved[index];});
  }
}
(async()=>{
  // Blob composition shares its immutable backing bytes; the scanner still
  // reads and hashes every actual byte of this 1.0625 GiB local file.
  const block=new Blob([new Uint8Array(64*MiB)]),large=new Blob(Array(17).fill(block));
  const big=await setup([['background:local-d',large]]);
  const bounded=await readonlyRead(()=>inspectRetainedWalSnapshot(options(big)));
  assert.ok(large.size>GiB);assert.equal(bounded.value.blobBytes,large.size);
  assert.equal(bounded.stats.bytes,large.size);assert.equal(bounded.stats.max,MiB);assert.equal(bounded.stats.maxInflight,1);
  assert.equal(bounded.value.maxReadBytes,MiB);assert.equal(bounded.value.repeatedSnapshotCompared,false);
  const expected=createHash('sha256'),zero=new Uint8Array(MiB);
  for(let index=0;index<large.size/MiB;index++)expected.update(zero);
  assert.equal(bounded.value.drawingFileInventory[0].sha256,expected.digest('hex'));
  console.log('PASS actual >1 GiB local file hashed completely with sequential reads <=1 MiB and no source writes');

  // 257 real Blob entries represent >16 GiB of foreign files without needing
  // 16 GiB of physical test memory. Proven foreign bytes are never requested.
  const foreign=Array.from({length:257},(_,index)=>['photo:away:p'+index,block]);
  const scoped=await setup([['photo:local-d:p',new Blob(['COPY'])],...foreign]);
  const selected=await readonlyRead(()=>inspectRetainedWalSnapshot(options(scoped)));
  assert.ok(selected.value.excludedForeignBlobBytes>16*GiB);
  assert.equal(selected.value.excludedForeignFiles,257);assert.equal(selected.stats.bytes,4);
  assert.equal(selected.value.scanScope,'project-and-unclassified');assert.equal(selected.value.editorFileRowsReadVerified,false);
  const originalRows=foreign.flatMap(([,blob],index)=>{
    const key='away:p'+index;return [['photos',key,blob],['meta',key,{key,drawingId:'away',photoId:'p'+index,projectId:'foreign',size:blob.size}]];});
  originalRows.push(['photos','local-d:p',new Blob(['CAMERA'])],['meta','local-d:p',
    {key:'local-d:p',drawingId:'local-d',photoId:'p',projectId:localProjectId,size:6}]);
  await put(scoped,'sentlog-original-photos-v1',1,['photos','meta'],originalRows);
  const originals=await readonlyRead(()=>inspectOriginalStore({...options(scoped),fileSelection:selected.value.fileSelection}));
  assert.equal(originals.value.excludedForeignPhotos,257);assert.ok(originals.value.excludedForeignBlobBytes>16*GiB);
  assert.equal(originals.stats.bytes,6);assert.equal(originals.value.pairedRows,1);assert.equal(originals.value.unmatchedRows,0);
  console.log('PASS >16 GiB of provably foreign live files and paired originals skipped, while local bytes are hashed');

  const longPhoto='x'.repeat(512),longKey='photo:away:'+longPhoto;
  const safety=await setup([['background:removed',new Blob(['OLD'])],['photo:duplicate:p',new Blob(['DUP'])],
    ['unclassified',new Blob(['UNK'])],['background:away',new Blob(['OTHER'])],
    ['photo:away:p',new Blob(['WAL'])],[longKey,new Blob(['LONG'])]],
    [intent([{key:'photo:away:p',before:null,after:null},{key:longKey,before:null,after:null}])]);
  const evidence=await readonlyRead(()=>inspectRetainedWalSnapshot({...options(safety),relevantDrawingIds:['local-d','removed']}));
  assert.equal(evidence.value.excludedForeignFiles,1);assert.equal(evidence.value.blobBytes,16);
  assert.equal(evidence.value.sharedPhotoInventory.some(row=>row.key===longKey),true);
  assert.equal(evidence.value.drawingFileInventory.some(row=>row.key==='background:removed'),true);
  const all=await readonlyRead(()=>inspectRetainedWalSnapshot({...options(safety),relevantDrawingIds:null}));
  assert.equal(all.value.excludedForeignFiles,0);assert.equal(all.value.blobBytes,21);assert.equal(all.value.scanScope,'all-retained');
  const badWorkspace=await setup([['background:away',new Blob(['OTHER'])]],[],{projects:[]});
  assert.equal((await readonlyRead(()=>inspectRetainedWalSnapshot(options(badWorkspace)))).value.excludedForeignFiles,0);
  const badReference=await setup([['background:away',new Blob(['OTHER'])]],[intent([{}])]);
  assert.equal((await readonlyRead(()=>inspectRetainedWalSnapshot(options(badReference)))).value.excludedForeignFiles,0);
  console.log('PASS baseline-retained IDs, ambiguous ownership, unknown formats and WAL keys remain included; malformed scope falls back');

  await put(safety,'sentlog-original-photos-v1',1,['photos','meta'],[
    ['photos','away:good',new Blob(['YES'])],['meta','away:good',{key:'away:good',drawingId:'away',photoId:'good',projectId:'foreign',size:3}],
    ['photos','away:wrong-project',new Blob(['BAD'])],['meta','away:wrong-project',{key:'away:wrong-project',drawingId:'away',photoId:'wrong-project',projectId:localProjectId,size:3}],
    ['photos','away:orphan',new Blob(['ORPHAN'])],
    ['photos','duplicate:p',new Blob(['DUP'])],['meta','duplicate:p',{key:'duplicate:p',drawingId:'duplicate',photoId:'p',projectId:'foreign',size:3}],
    ['photos','away:p',new Blob(['WAL'])],['meta','away:p',{key:'away:p',drawingId:'away',photoId:'p',projectId:'foreign',size:3}]]);
  const uncertain=await readonlyRead(()=>inspectOriginalStore({...options(safety),fileSelection:evidence.value.fileSelection}));
  assert.equal(uncertain.value.excludedForeignPhotos,1);assert.equal(uncertain.value.blobBytes,15);
  assert.equal(uncertain.value.unmatchedRows,1);assert.equal(uncertain.value.pairedRows,3);
  console.log('PASS unpaired, mismatched-project, ambiguous and WAL-referenced camera originals remain hashed and reported');

  const mutable=await setup([['background:local-d',new Blob(['ABC'])]]);let opens=0;
  const raced={open:(...args)=>mutable.open(...args),async databases(){if(++opens===2)
    await put(mutable,DB,2,[J,K,F],[[F,'background:local-d',new Blob(['ABD'])]]);return mutable.databases();}};
  await assert.rejects(inspectRetainedWal(options(raced)),{code:'WAL_CHANGED'});
  const abort=new AbortController();
  await assert.rejects(readonlyRead(()=>inspectRetainedWalSnapshot({...options(mutable),signal:abort.signal}),
    {onRead(bytes){abort.abort();return bytes;}}),{code:'WAL_SCOPE_CHANGED'});
  await assert.rejects(readonlyRead(()=>inspectRetainedWalSnapshot(options(mutable)),
    {onRead(bytes){return bytes.slice(0,bytes.byteLength-1);}}),{code:'WAL_READ'});
  console.log('PASS equal-size byte replacement, cancellation and incomplete reads still stop evidence');

  // The enclosing evidence bracket now reads each relevant file twice, not
  // four times. Both observations still surround the authenticated history.
  const bracket=await setup([['background:local-d',new Blob(['PDF'])]]);
  const baseline={schema:1,state:'active',deltaEnabled:true,baselineId,ownerId:old.ownerId,projectId:old.projectId,
    clientProjectId:localProjectId,snapshotRevision:1,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),metadataManifestSha256:'c'.repeat(64)};
  const event=D.diffRecord(null,C.upgrade({id:'r',memo:'local',photos:[]}),{eventId:'e',projectId:old.projectId,deviceId:old.deviceId,drawingId:'local-d'});
  const state={version:2,scope:{...old},cursor:0,records:{[D.keyOf('local-d','r')]:event.record},outbox:[event]};
  const initialStateSha256=createHash('sha256').update(JSON.stringify(C.canonical(state))).digest('hex');
  await put(bracket,'sentlog-delta-v1',1,['replicas'],[['replicas',JSON.stringify([old.ownerId,old.projectId,old.deviceId]),
    {storageVersion:1,revision:1,scope:{...old},state,provenance:{version:1,scope:{...old},baseline,
      source:{localProjectId,fingerprint:'d'.repeat(64)},initialStateSha256}}]]);
  const transport={getScope:()=>scope,inspect:async()=>({...scope,enabled:true,headSeq:0,baseline}),list:async()=>{
    const page=[];Object.defineProperties(page,{headSeq:{value:0},hasMore:{value:false}});return page;}};
  const paired=await readonlyRead(()=>inspectRecoveryEvidence({...options(bracket),transport,authGeneration:()=>0}));
  assert.equal(paired.stats.bytes,6);assert.equal(paired.stats.calls,2);
  assert.equal(paired.value.crossStoreObservationsMatched,true);assert.equal(paired.value.retainedWal.repeatedSnapshotCompared,true);
  console.log('PASS cross-store evidence hashes relevant bytes exactly twice, preserving before/after comparison and readonly source stores');
})().catch(error=>{console.error(error);process.exitCode=1;});
