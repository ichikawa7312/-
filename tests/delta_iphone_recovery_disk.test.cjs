'use strict';
const assert=require('node:assert/strict');
const {IDBFactory}=require('fake-indexeddb');
const {createHash}=require('node:crypto');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {inspectDiskPending,inspectRecoveryEvidence}=require('../tools/iphone-scope-recovery-disk.cjs');
const old={ownerId:'owner',projectId:'project',deviceId:'old'},now={...old,deviceId:'new'},localProjectId='local';
const key=JSON.stringify(Object.values(old)),dbName='sentlog-delta-v1',store='replicas';
const hash=v=>createHash('sha256').update(JSON.stringify(C.canonical(v))).digest('hex');
const baseline={schema:1,state:'active',deltaEnabled:true,baselineId:'base',ownerId:old.ownerId,projectId:old.projectId,
  clientProjectId:localProjectId,snapshotRevision:1,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),metadataManifestSha256:'c'.repeat(64)};
const event=D.diffRecord(null,C.upgrade({id:'r',memo:'pending',photos:[]}),{eventId:'e',projectId:old.projectId,deviceId:old.deviceId,drawingId:'d'});
const make=()=>{const state={version:2,scope:{...old},cursor:0,records:{[D.keyOf('d','r')]:event.record},outbox:[event]};
 return {storageVersion:1,revision:1,scope:{...old},state,provenance:{version:1,scope:{...old},baseline:{...baseline},
 source:{localProjectId,fingerprint:'d'.repeat(64)},initialStateSha256:hash(state)}};};
const open=(f,create=false)=>new Promise((resolve,reject)=>{const q=f.open(dbName,1);q.onupgradeneeded=()=>{if(create)q.result.createObjectStore(store);else q.transaction.abort();};q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
async function write(f,value,create=false){const db=await open(f,create);try{await new Promise((resolve,reject)=>{const t=db.transaction(store,'readwrite');t.objectStore(store).put(value,key);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}finally{db.close();}}
async function read(f){const db=await open(f);try{return await new Promise((resolve,reject)=>{const t=db.transaction(store,'readonly'),q=t.objectStore(store).get(key);t.oncomplete=()=>resolve(q.result);t.onabort=()=>reject(t.error);});}finally{db.close();}}
function fixture(f){let hook=null,current={...now},server={...baseline};
 const transport={getScope:()=>current,inspect:async()=>{await hook?.();return {...current,enabled:true,headSeq:0,baseline:server};},
 list(){throw Error('No events at head zero');},push(){throw Error('Never push');}};
 return {inspect:options=>inspectDiskPending({indexedDB:f,oldScope:old,scope:now,localProjectId,transport,currentScope:()=>current,...options}),
 evidence:options=>inspectRecoveryEvidence({indexedDB:f,oldScope:old,scope:now,localProjectId,baselineId:baseline.baselineId,transport,currentScope:()=>current,...options}),
 onInspect:fn=>{hook=fn;},changeBaseline:()=>{server={...server,manifestSha256:'e'.repeat(64)};},switchScope:()=>{current={...now,deviceId:'third'};}};
}
const WDB='surveyFieldNoteDB',WJ='sentlog_delta_journal_v1',WC='sentlog_delta_control_v1',WF='files';
async function writeWal(f,bytes,create=false){
 const db=await new Promise((resolve,reject)=>{const q=f.open(WDB,2);
   q.onupgradeneeded=()=>{if(create)for(const n of [WJ,WC,WF])q.result.createObjectStore(n);else q.transaction.abort();};
   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
 try{await new Promise((resolve,reject)=>{const t=db.transaction([WJ,WC,WF],'readwrite');
   if(create){t.objectStore(WC).put({version:1,kind:'binding',id:'binding',scope:old,localProjectId,
     baselineId:baseline.baselineId,phase:'active',ackedSeq:0,cutoffSeq:0},'binding:'+localProjectId);
     t.objectStore(WC).put(1,'clock');t.objectStore(WJ).put({version:1,kind:'sentlog-app-intent',
       id:'wal:1',seq:1,projectIds:[localProjectId],drawingIds:['d'],changes:[],files:[]},1);}
   t.objectStore(WF).put(new Blob([bytes]),'photo:d:p');t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}
 finally{db.close();}
}
(async()=>{
 const both=new IDBFactory(),stable=make();await write(both,stable,true);await writeWal(both,'ABC',true);
 const evidence=await fixture(both).evidence();
 assert.equal(evidence.crossStoreObservationsMatched,true);
 assert.equal(evidence.disk.oldReplicaSha256,hash(stable));
 assert.equal(evidence.retainedWal.originalBlobBytes,3);
 for(const flag of ['atomicCrossDatabaseSnapshot','walVerified','originalFilesVerified','deviceOwnershipVerified','readyForReplay'])assert.equal(evidence[flag],false);
 assert.deepEqual(await read(both),stable);
 // Same-sized replacement during server scan: each individual store can
 // appear stable, but the bracket must reject the combined evidence.
 const walRace=fixture(both);let replaced=false;
 walRace.onInspect(async()=>{if(!replaced){replaced=true;await writeWal(both,'ABD');}});
 await assert.rejects(walRace.evidence(),{code:'RECOVERY_EVIDENCE_CHANGED'});
 assert.notEqual((await fixture(both).evidence()).retainedWal.sha256,evidence.retainedWal.sha256);
 await writeWal(both,'ABC');
 let walOpens=0;
 const wrapper={databases:()=>both.databases(),open:(name,...args)=>{
   // Inject a durable replica update before the last replica read,
   // without mutating any WAL or file row.
   if(name===WDB)walOpens++;
   return both.open(name,...args);
 }};
 // A separate committed replica edit at the final scanner boundary.
 let scans=0;const boundary={open:(...args)=>wrapper.open(...args),async databases(){
   if(++scans===6)await write(both,{...stable,revision:2});return both.databases();
 }};
 await assert.rejects(fixture(both).evidence({indexedDB:boundary}),{code:'RECOVERY_EVIDENCE_CHANGED'});
 assert.equal((await read(both)).revision,2);
 console.log('PASS cross-store recovery evidence rejects same-size original replacement and late replica edits; never authorizes replay');
 const empty=new IDBFactory();await assert.rejects(fixture(empty).inspect(),{code:'RECOVERY_DISK_MISSING'});
 assert.equal((await empty.databases()).length,0);
 const f=new IDBFactory(),envelope=make();await write(f,envelope,true);
 const h=fixture(f),result=await h.inspect();
 assert.equal(result.oldReplicaReadVerified,true);assert.equal(result.oldReplicaSha256,hash(envelope));
 assert.equal(result.units[0].state,'not-in-project-head');assert.equal(result.readyForReplay,false);
 assert.deepEqual(await read(f),envelope);
 console.log('PASS absent database remains absent; stored replica and pending events are read without writes');
 h.changeBaseline();await assert.rejects(h.inspect(),{code:'RECOVERY_DISK_PROVENANCE'});
 await assert.rejects(fixture(f).inspect({localProjectId:'other'}),{code:'RECOVERY_DISK_PROVENANCE'});
 const invalid=make();invalid.state.cursor=1;await write(f,invalid);
 await assert.rejects(fixture(f).inspect(),{code:'RECOVERY_DISK_PROVENANCE'});
 await write(f,envelope);const changing=fixture(f);let once=false;
 changing.onInspect(async()=>{if(!once){once=true;await write(f,{...envelope,revision:2});}});
 await assert.rejects(changing.inspect(),{code:'RECOVERY_DISK_CHANGED'});
 assert.equal((await read(f)).revision,2);
 await write(f,envelope);const switched=fixture(f);switched.onInspect(()=>switched.switchScope());
 await assert.rejects(switched.inspect(),{code:'RECOVERY_SCOPE_CHANGED'});
 const absent=await open(f);await new Promise((resolve,reject)=>{const t=absent.transaction(store,'readwrite');t.objectStore(store).delete(key);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});absent.close();
 await assert.rejects(fixture(f).inspect(),{code:'RECOVERY_DISK_MISSING'});assert.equal(await read(f),undefined);
 console.log('PASS mismatched baseline/project, tampered initial state, concurrent revision, account switch and missing replica fail closed');
})().catch(e=>{console.error(e);process.exitCode=1;});
