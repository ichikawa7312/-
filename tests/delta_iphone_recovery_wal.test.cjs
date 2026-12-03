'use strict';
const assert=require('node:assert/strict');
const {IDBFactory}=require('fake-indexeddb');
const {inspectRetainedWal}=require('../tools/iphone-scope-recovery-wal.cjs');
const old={ownerId:'owner',projectId:'project',deviceId:'old'},now={...old,deviceId:'new'};
const DB='surveyFieldNoteDB',J='sentlog_delta_journal_v1',C='sentlog_delta_control_v1',F='files';
const localProjectId='local',baselineId='base';
const binding={version:1,kind:'binding',id:'binding-id',scope:old,localProjectId,baselineId,phase:'active',ackedSeq:0,cutoffSeq:0};
const row={version:1,kind:'sentlog-app-intent',id:'wal:1',seq:1,projectIds:[localProjectId],drawingIds:['d'],changes:[],
 files:[{key:'photo:d:p',before:null,after:new Blob(['ABC'])}]};
const open=(f,create=false)=>new Promise((resolve,reject)=>{const q=f.open(DB,2);q.onupgradeneeded=()=>{if(create)for(const n of [J,C,F])q.result.createObjectStore(n);else q.transaction.abort();};q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
async function write(f,entries,create=false){const db=await open(f,create);try{await new Promise((resolve,reject)=>{const t=db.transaction([J,C,F],'readwrite');for(const [s,k,v] of entries)t.objectStore(s).put(v,k);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}finally{db.close();}}
async function read(f,s,k){const db=await open(f);try{return await new Promise((resolve,reject)=>{const t=db.transaction(s,'readonly'),q=t.objectStore(s).get(k);t.oncomplete=()=>resolve(q.result);t.onabort=()=>reject(t.error);});}finally{db.close();}}
const inspect=(f,more={})=>inspectRetainedWal({indexedDB:f,oldScope:old,scope:now,localProjectId,baselineId,currentScope:()=>now,...more});
(async()=>{
 const empty=new IDBFactory();await assert.rejects(inspect(empty),{code:'WAL_MISSING'});assert.equal((await empty.databases()).length,0);
 const f=new IDBFactory();await write(f,[[C,'binding:local',binding],[C,'clock',1],[J,1,row]],true);
 const a=await inspect(f);assert.equal(a.walRows,1);assert.equal(a.blobBytes,3);assert.equal(a.blobCount,1);
 assert.equal(a.pendingProjectIntents,1);assert.equal(a.ambiguousPendingIntents,0);
 assert.equal(a.retainedRowsReadVerified,true);assert.equal(a.readyForReplay,false);assert.equal(a.walVerified,false);
 assert.equal(a.sha256,(await inspect(f)).sha256);
 assert.equal(await (await read(f,J,1)).files[0].after.text(),'ABC');assert.deepEqual(await read(f,C,'binding:local'),binding);
 const changed={...row,files:[{...row.files[0],after:new Blob(['ABD'])}]};await write(f,[[J,1,changed]]);
 assert.notEqual(a.sha256,(await inspect(f)).sha256);
 // Inject an intervening committed edit just before the second database open.
 let opens=0;const wrapper={open:(...args)=>f.open(...args),async databases(){if(++opens===2)await write(f,[[J,1,row]]);return f.databases();}};
 await assert.rejects(inspect(wrapper),{code:'WAL_CHANGED'});
 assert.equal(await (await read(f,J,1)).files[0].after.text(),'ABC');
 await assert.rejects(inspect(f,{baselineId:'other'}),{code:'WAL_SCOPE'});
 await assert.rejects(inspect(f,{currentScope:()=>({...now,deviceId:'third'})}),{code:'WAL_SCOPE_CHANGED'});
 // Real retention rows are not pending app-intent rows and must not be
 // discarded or rejected merely because they no longer contain changes.
 const retained={version:1,kind:'sentlog-file-retention',id:'retained:2',seq:2,projectIds:[],drawingIds:['d'],
   resolvedProjectIds:[localProjectId],proofs:[],files:[{key:'photo:d:old',before:new Blob(['RET']),after:null}]};
 await write(f,[[C,'clock',2],[J,2,retained],[F,'background:d',new Blob(['PDF'],{type:'application/pdf'})],
   [F,'photo:d:p',new Blob(['ORIGINAL'],{type:'image/jpeg'})],[F,'__sentlog_record__:workspace',{projects:[]}],
   [F,'photo:unrelated:x',new Blob(['OTHER'])],[F,'dxf:d','legacy data']]);
 const originals=await inspect(f);
 assert.equal(originals.walRows,1);assert.equal(originals.retentionRows,1);assert.equal(originals.fileRows,5);
 assert.equal(originals.originalBlobRows,3);assert.equal(originals.originalOtherRows,1);assert.equal(originals.originalBlobBytes,16);
 assert.equal(originals.editorFileRowsReadVerified,true);assert.equal(originals.originalFilesVerified,false);assert.equal(originals.readyForReplay,false);
 assert.equal(await (await read(f,F,'photo:d:p')).text(),'ORIGINAL');
 assert.equal(await (await read(f,J,2)).files[0].before.text(),'RET');
 // Equal-sized replacement of original photo must change the fingerprint.
 await write(f,[[F,'photo:d:p',new Blob(['ORIGINA!'],{type:'image/jpeg'})]]);
 assert.notEqual((await inspect(f)).sha256,originals.sha256);
 let fileOpens=0;const fileRace={open:(...args)=>f.open(...args),async databases(){
   if(++fileOpens===2)await write(f,[[F,'photo:d:p',new Blob(['ORIGINAL'],{type:'image/jpeg'})]]);return f.databases();}};
 await assert.rejects(inspect(fileRace),{code:'WAL_CHANGED'});
 assert.equal((await inspect(f)).sha256,originals.sha256);
 assert.equal(await (await read(f,F,'photo:d:p')).text(),'ORIGINAL');
 const abort=new AbortController();abort.abort();await assert.rejects(inspect(f,{signal:abort.signal}),{code:'WAL_SCOPE_CHANGED'});
 await write(f,[[C,'clock',2],[J,2,{...row,seq:2}]]);
 await assert.rejects(inspect(f),{code:'WAL_FORMAT'});
 console.log('PASS readonly WAL, retained-file rows and live editor-file fingerprint, same-size replacement, concurrent change, scope and duplicate ID rejection; no replay permission');
})().catch(e=>{console.error(e);process.exitCode=1;});
