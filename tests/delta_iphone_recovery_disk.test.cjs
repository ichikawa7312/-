'use strict';
const assert=require('node:assert/strict');
const {IDBFactory,IDBDatabase,IDBObjectStore}=require('fake-indexeddb');
const {createHash}=require('node:crypto');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {inspectDiskPending,inspectRecoveryEvidence,inspectRecoveryBatchEvidence}=require('../tools/iphone-scope-recovery-disk.cjs');
const {retainFrozenRequest,readFrozenRequest,inspectFrozenReadback,inspectFrozenTransportReadback,inspectFrozenReceiptLookup}=require('../tools/iphone-scope-recovery-retry.cjs');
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
async function write(f,value,create=false,rowKey=key){const db=await open(f,create);try{await new Promise((resolve,reject)=>{const t=db.transaction(store,'readwrite');t.objectStore(store).put(value,rowKey);t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}finally{db.close();}}
async function read(f,rowKey=key){const db=await open(f);try{return await new Promise((resolve,reject)=>{const t=db.transaction(store,'readonly'),q=t.objectStore(store).get(rowKey);t.oncomplete=()=>resolve(q.result);t.onabort=()=>reject(t.error);});}finally{db.close();}}
function fixture(f){let hook=null,current={...now},server={...baseline},head=0,inspections=0,history=[],generation=0;
 const transport={getScope:()=>current,inspect:async()=>{await hook?.(++inspections);return {...current,enabled:true,headSeq:head,baseline:server};},
 list:async(project,after)=>{assert.equal(project,old.projectId);const page=history.filter(r=>r.seq>after);
   Object.defineProperties(page,{headSeq:{value:head},hasMore:{value:false}});return page;},push(){throw Error('Never push');}};
 return {inspect:options=>inspectDiskPending({indexedDB:f,oldScope:old,scope:now,localProjectId,transport,currentScope:()=>current,...options}),
 evidence:options=>inspectRecoveryEvidence({indexedDB:f,oldScope:old,scope:now,localProjectId,baselineId:baseline.baselineId,transport,currentScope:()=>current,authGeneration:()=>generation,...options}),
 batch:options=>inspectRecoveryBatchEvidence({indexedDB:f,oldScope:old,scope:now,localProjectId,baselineId:baseline.baselineId,transport,currentScope:()=>current,authGeneration:()=>generation,...options}),
 onInspect:fn=>{hook=fn;},advanceAuth:()=>{generation++;},setHistory:rows=>{history=rows;head=rows.at(-1)?.endSeq??rows.at(-1)?.seq??0;},changeHead:()=>{head++;},changeBaseline:()=>{server={...server,manifestSha256:'e'.repeat(64)};},switchScope:()=>{current={...now,deviceId:'third'};}};
}
const WDB='surveyFieldNoteDB',WJ='sentlog_delta_journal_v1',WC='sentlog_delta_control_v1',WF='files';
async function writeWal(f,bytes,create=false,{ackedSeq=1,projectIds=[localProjectId],drawingIds=['d'],claim=false,drawingMode='blank',foreignDrawing=false}={}){
 const db=await new Promise((resolve,reject)=>{const q=f.open(WDB,2);
   q.onupgradeneeded=()=>{if(create)for(const n of [WJ,WC,WF])q.result.createObjectStore(n);else q.transaction.abort();};
   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
 try{await new Promise((resolve,reject)=>{const t=db.transaction([WJ,WC,WF],'readwrite');
   if(create){t.objectStore(WC).put({version:1,kind:'binding',id:'binding',scope:old,localProjectId,
     baselineId:baseline.baselineId,phase:'active',ackedSeq,cutoffSeq:0},'binding:'+localProjectId);
     if(claim)t.objectStore(WC).put({version:1,kind:'claim',id:'claim:1',scope:old,localProjectId,rowIds:['wal:1']},'claim:'+localProjectId);
     t.objectStore(WC).put(1,'clock');t.objectStore(WJ).put({version:1,kind:'sentlog-app-intent',
       id:'wal:1',seq:1,projectIds,drawingIds,changes:[],files:[]},1);}
   if(create){
     const backed=drawingMode!=='blank'&&drawingMode!=='missing association';
     const meta={id:'d',sourceType:backed?'pdf':'',fileName:backed?'drawing.pdf':''};
     const state={...meta,shapes:[]};
     if(drawingMode==='wrong revision')state.pageReplacements={1:{updatedAt:1,pdfHash:'f'.repeat(64),pdfSize:3}};
     if(drawingMode==='matching revision')state.pageReplacements={1:{updatedAt:1,pdfHash:createHash('sha256').update('PDF').digest('hex'),pdfSize:3}};
     const projects=[{id:localProjectId,drawings:drawingMode==='missing association'?[]:[meta]}];
     if(drawingMode==='duplicate association')projects.push({id:'another',drawings:[meta]});
     if(foreignDrawing)projects.push({id:'unrelated',drawings:[{id:'foreign-drawing'}]});
     t.objectStore(WF).put(JSON.stringify({projects}),'__sentlog_record__:surveyFieldNoteWorkspaceV1');
     t.objectStore(WF).put(JSON.stringify(state),'__sentlog_record__:surveyFieldNoteDrawingV1:d');
     if(backed&&drawingMode!=='missing file')t.objectStore(WF).put(new Blob(['PDF']),'background:d');
   }
   t.objectStore(WF).put(new Blob([bytes]),'photo:d:p');t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}
 finally{db.close();}
}
const ODB='sentlog-original-photos-v1';
async function writeOriginal(f,bytes,create=false,key='d:p',withMeta=true){
 const db=await new Promise((resolve,reject)=>{const q=f.open(ODB,1);
   q.onupgradeneeded=()=>{if(create){q.result.createObjectStore('photos');q.result.createObjectStore('meta',{keyPath:'key'});}else q.transaction.abort();};
   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
 try{await new Promise((resolve,reject)=>{const t=db.transaction(['photos','meta'],'readwrite');
   const blob=new Blob([bytes],{type:'image/jpeg'});t.objectStore('photos').put(blob,key);
   if(withMeta)t.objectStore('meta').put({key,drawingId:'d',photoId:key.slice(2),size:blob.size,projectId:localProjectId,originalRevision:'original-v1'});
   t.oncomplete=resolve;t.onabort=()=>reject(t.error);});}finally{db.close();}
}
(async()=>{
 const both=new IDBFactory(),stable=make();await write(both,stable,true);await writeWal(both,'ABC',true);
 const evidence=await fixture(both).evidence();
 assert.equal(evidence.crossStoreObservationsMatched,true);
 assert.equal(evidence.serverHeadRechecked,true);
 assert.equal(evidence.replicaComparison,null);
 assert.deepEqual(evidence.cameraOriginalStore,{present:false,sha256:null,originalFilesVerified:false});
 assert.equal((await both.databases()).some(d=>d.name===ODB),false);
 await writeOriginal(both,'CAMERA',true);
 const camera=await fixture(both).evidence();
 assert.equal(camera.cameraOriginalStore.present,true);
 assert.equal(camera.cameraOriginalStore.pairedRows,1);
 assert.equal(camera.cameraOriginalStore.blobBytes,6);
 assert.equal(camera.cameraOriginalStore.originalFilesVerified,false);
 assert.equal(camera.retainedWal.sha256,evidence.retainedWal.sha256);
 const batch=await fixture(both).batch();
 assert.equal(batch.batchEvidence.authorized,false);
 assert.equal(batch.batchEvidence.draft.authorized,false);
 assert.equal(batch.batchEvidence.draft.request.plan_units.length,1);
 assert.deepEqual(batch.batchEvidence.draft.request.plan_units[0].source,event);
 assert.equal(batch.batchEvidence.draft.request.plan_units[0].target.deviceId,now.deviceId);
 assert.equal(batch.disk.batchDraft,undefined);
 assert.equal(batch.readyForReplay,false);
 assert.deepEqual(await read(both),stable);
 assert.equal((await fixture(both).batch()).batchEvidence.observationSha256,batch.batchEvidence.observationSha256);
 // A stable WAL hash does not establish that the legacy editor intents have
 // reached the replica. Refuse a draft even when the outbox itself is valid.
 for(const options of [{ackedSeq:0},{ackedSeq:0,projectIds:[]},{claim:true}]){
   const incomplete=new IDBFactory();await write(incomplete,stable,true);await writeWal(incomplete,'ABC',true,options);
   const blocked=await fixture(incomplete).batch();
   assert.equal(blocked.batchEvidence.draft.reason,'wal-projection-unverified');
   assert.equal(blocked.batchEvidence.draft.request,null);
   assert.equal(blocked.readyForReplay,false);
   assert.deepEqual(await read(incomplete),stable);
   assert.equal((await fixture(incomplete).evidence()).retainedWal.sha256,blocked.retainedWal.sha256);
   await assert.rejects(retainFrozenRequest({indexedDB:incomplete,currentScope:now,evidence:blocked}),{code:'RETRY_EVIDENCE'});
   assert.equal((await incomplete.databases()).some(x=>x.name==='sentlog-isolated-recovery-retry-v1'),false);
 }
 const otherProject=new IDBFactory();await write(otherProject,stable,true);
 await writeWal(otherProject,'ABC',true,{ackedSeq:0,projectIds:['unrelated'],drawingIds:['foreign-drawing'],foreignDrawing:true});
 const unrelated=await fixture(otherProject).batch();
 assert.equal(unrelated.batchEvidence.draft.reason,null);
 assert.equal(unrelated.retainedWal.ambiguousPendingIntents,0);
 for(const drawingIds of [['d'],['missing'],[],['foreign-drawing','d']]){
   const conflicting=new IDBFactory();await write(conflicting,stable,true);
   await writeWal(conflicting,'ABC',true,{ackedSeq:0,projectIds:['unrelated'],drawingIds,foreignDrawing:true});
   const blocked=await fixture(conflicting).batch();
   assert.equal(blocked.batchEvidence.draft.reason,'wal-projection-unverified');
   assert.equal(blocked.batchEvidence.draft.request,null);
   assert.equal(blocked.retainedWal.ambiguousPendingIntents,1);
   assert.equal(blocked.readyForReplay,false);
   assert.equal((await fixture(conflicting).batch()).retainedWal.sha256,blocked.retainedWal.sha256);
 }
 console.log('PASS unresolved project/ambiguous WAL and outstanding claim withhold entire draft; independently identified unrelated intent retained');
 // An unrelated camera original does not cover a proposed photo revision.
 const photoEvent=(photoId,sha256)=>D.diffRecord(null,C.upgrade({id:'r',memo:'pending photo',
   photos:[{id:photoId,name:'photo.jpg',size:3,sha256}]}),{eventId:'photo-e',projectId:old.projectId,deviceId:old.deviceId,drawingId:'d'});
 const abc=createHash('sha256').update('ABC').digest('hex');
 for(const [mode,id,sha,originalId,expected] of [
   ['missing shared','different',abc,'different','photo-reference-unverified'],
   ['missing original','p',abc,null,'photo-reference-unverified'],
   ['unrelated original','p',abc,'different','photo-reference-unverified'],
   ['wrong bytes','p','f'.repeat(64),'p','photo-reference-unverified'],
   ['matching bytes and association','p',abc,'p',null],
 ]){
   const f=new IDBFactory(),e=photoEvent(id,sha),state={...stable.state,records:{[D.keyOf('d','r')]:e.record},outbox:[e]};
   const envelope={...stable,state,provenance:{...stable.provenance,initialStateSha256:hash(state)}};
   await write(f,envelope,true);await writeWal(f,'ABC',true);
   if(originalId)await writeOriginal(f,'CAMERA',true,'d:'+originalId);
   const report=await fixture(f).batch();
   assert.equal(report.batchEvidence.draft.reason,expected,mode);
   assert.equal(report.photoReferences.requiredRevisions,1,mode);
   assert.equal(report.photoReferences.missingShared,mode==='missing shared'?1:0,mode);
   assert.equal(report.photoReferences.missingOriginal,mode==='missing original'||mode==='unrelated original'?1:0,mode);
   assert.equal(report.photoReferences.metadataMismatch,mode==='wrong bytes'?1:0,mode);
   assert.equal(report.photoReferences.coverageVerified,false);
   assert.equal(report.readyForReplay,false);
   if(expected){
     assert.equal(report.batchEvidence.draft.request,null);
     await assert.rejects(retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report}),{code:'RETRY_EVIDENCE'});
     assert.equal((await f.databases()).some(x=>x.name==='sentlog-isolated-recovery-retry-v1'),false);
   }else{
     const retained=await retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report});
     assert.equal(retained.authorized,false);
   }
   assert.deepEqual(await read(f),envelope);
   assert.equal((await fixture(f).evidence()).retainedWal.sha256,report.retainedWal.sha256);
   assert.equal((await fixture(f).evidence()).cameraOriginalStore.sha256,report.cameraOriginalStore.sha256);
 }
 console.log('PASS proposed photo revisions require matching shared bytes and paired project camera original; no send authorization');
 // Pending records must refer to a drawing in the durable editor project.
 for(const [mode,association,file,mismatch] of [
   ['missing association',1,0,0],['duplicate association',1,0,0],
   ['missing file',0,1,0],['wrong revision',0,0,1],['matching revision',0,0,0]
 ]){
   const f=new IDBFactory();await write(f,stable,true);await writeWal(f,'ABC',true,{drawingMode:mode});
   const report=await fixture(f).batch(),blocked=!!(association||file||mismatch);
   assert.equal(report.drawingReferences.requiredDrawings,1,mode);
   assert.equal(report.drawingReferences.missingAssociation,association,mode);
   assert.equal(report.drawingReferences.missingFile,file,mode);
   assert.equal(report.drawingReferences.metadataMismatch,mismatch,mode);
   assert.equal(report.drawingReferences.coverageVerified,false);
   assert.equal(report.batchEvidence.draft.reason,blocked?'drawing-reference-unverified':null,mode);
   if(blocked){
     await assert.rejects(retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report}),{code:'RETRY_EVIDENCE'});
     assert.equal((await f.databases()).some(x=>x.name==='sentlog-isolated-recovery-retry-v1'),false);
   }else assert.equal((await retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report})).authorized,false);
   assert.deepEqual(await read(f),stable);
   assert.equal((await fixture(f).evidence()).retainedWal.sha256,report.retainedWal.sha256);
 }
 console.log('PASS drawing ownership, retained PDF and latest replacement digest checked before freezing; no send authorization');
 // Simulate a complete receive/replay against an idle existing target without
 // advancing its cursor, modifying either replica or acknowledging a request.
 const projectionKey=JSON.stringify(Object.values(now));
 const emptyTargetState={version:2,scope:{...now},cursor:0,records:{},outbox:[]};
 const emptyTarget={...stable,scope:{...now},state:emptyTargetState,
   provenance:{...stable.provenance,scope:{...now},initialStateSha256:hash(emptyTargetState)}};
 for(const mode of ['matching','source record missing','cursor missing receipt']){
   const f=new IDBFactory();let source=stable,target=emptyTarget;
   if(mode==='source record missing'){
     const extra=C.upgrade({id:'uncovered',memo:'old retained record',photos:[]});
     const state={...stable.state,records:{...stable.state.records,[D.keyOf('d','uncovered')]:extra}};
     source={...stable,state,provenance:{...stable.provenance,initialStateSha256:hash(state)}};
   }
   const remote=D.diffRecord(null,C.upgrade({id:'remote',memo:'other device',photos:[]}),
     {eventId:'remote-e',projectId:old.projectId,deviceId:'third',drawingId:'d'});
   if(mode==='cursor missing receipt')target={...emptyTarget,revision:2,state:{...emptyTargetState,cursor:1}};
   await write(f,source,true);await write(f,target,false,projectionKey);await writeWal(f,'ABC',true);
   const h=fixture(f);h.setHistory([{seq:1,event:remote}]);
   const report=await h.batch(),p=report.disk.targetProjection;
   assert.equal(p.state,mode==='matching'?'matched':'review-required',mode);
   assert.equal(p.reason,mode==='matching'?null:mode==='source record missing'?'source-record-missing':'cursor-record-mismatch',mode);
   assert.equal(p.writeAuthorized,false);assert.equal(report.readyForReplay,false);
   assert.equal(report.batchEvidence.draft.reason,mode==='matching'?null:'target-projection-unverified',mode);
   if(mode==='matching'){
     assert.equal(p.sourceRecordsChecked,1);assert.equal(p.eventsExamined,2);
     assert.equal((await retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report})).authorized,false);
   }else{
     await assert.rejects(retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report}),{code:'RETRY_EVIDENCE'});
     assert.equal((await f.databases()).some(x=>x.name==='sentlog-isolated-recovery-retry-v1'),false);
   }
   assert.deepEqual(await read(f),source);assert.deepEqual(await read(f,projectionKey),target);
   assert.equal((await h.evidence()).retainedWal.sha256,report.retainedWal.sha256);
 }
 console.log('PASS idle target receive/replay projection detects missing source history and unsupported target cursor without writes');
 // A third device's concurrent geometry revision is not present in either
 // saved replica. Even complete revision coverage must not freeze a batch
 // whose projected result requires a human conflict decision.
 for(const conflict of [false,true]){
   const f=new IDBFactory(),base=C.upgrade({id:'r',point:{x:1,y:2},photos:[]});
   // The collaboration model stores point/shape coordinates as one geometry
   // field, not independent point revisions. Exercise the real field contract.
   const expectedHeads=C.view(base).fields.geometry.headIds;
   const localRecord=C.setField(base,'geometry',{point:{x:3,y:2}},{expectedHeads,revisionId:'local-point',at:1,actor:{deviceId:old.deviceId}});
   const remoteRecord=C.setField(base,'geometry',{point:{x:conflict?5:3,y:2}},{expectedHeads,revisionId:'remote-point',at:2,actor:{deviceId:'third'}});
   assert.deepEqual(localRecord.point,{x:3,y:2});
   assert.deepEqual(remoteRecord.point,{x:conflict?5:3,y:2});
   const joined=C.mergeRecords(localRecord,remoteRecord);
   assert.equal(joined.ok,true);
   assert.equal(joined.conflicts.length,conflict?1:0);
   assert.deepEqual(C.view(joined.record).fields.geometry.headIds,['local-point','remote-point']);
   const env=(eventId,deviceId)=>({eventId,deviceId,projectId:old.projectId,drawingId:'d'});
   const received=D.diffRecord(null,base,env('base-create','third'));
   const pending=D.diffRecord(base,localRecord,env('local-change',old.deviceId));
   const remote=D.diffRecord(base,remoteRecord,env('remote-change','third'));
   const state={...stable.state,cursor:1,records:{[D.keyOf('d','r')]:localRecord},outbox:[pending]};
   // Installation starts at cursor zero. The received base and subsequent
   // local edit are later durable revisions; do not forge initial provenance
   // to describe an already advanced replica.
   const initialState={version:2,scope:{...old},cursor:0,records:{},outbox:[]};
   const source={...stable,revision:3,state,provenance:{...stable.provenance,initialStateSha256:hash(initialState)}};
   await write(f,source,true);await write(f,emptyTarget,false,projectionKey);await writeWal(f,'ABC',true);
   const h=fixture(f);h.setHistory([{seq:1,event:received},{seq:2,event:remote}]);
   // The same advanced cursor must still be rejected as an initial install,
   // even when a hash of its current state is supplied. Preserve both rows.
   const invalidInitial={...source,revision:1,provenance:{...source.provenance,initialStateSha256:hash(state)}};
   await write(f,invalidInitial);
   await assert.rejects(h.batch(),{code:'RECOVERY_DISK_PROVENANCE'});
   assert.deepEqual(await read(f),invalidInitial);
   assert.deepEqual(await read(f,projectionKey),emptyTarget);
   await write(f,source);
   const report=await h.batch();
   assert.equal(report.replicaComparison.reviewRequired,false);
   assert.equal(report.disk.targetProjection.state,conflict?'review-required':'matched');
   assert.equal(report.disk.targetProjection.reason,conflict?'source-projected-conflict':null);
   assert.equal(report.batchEvidence.draft.reason,conflict?'target-projection-unverified':null);
   if(conflict){
     assert.equal(report.batchEvidence.draft.request,null);
     await assert.rejects(retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report}),{code:'RETRY_EVIDENCE'});
     assert.equal((await f.databases()).some(x=>x.name==='sentlog-isolated-recovery-retry-v1'),false);
   }else assert.equal((await retainFrozenRequest({indexedDB:f,currentScope:now,evidence:report})).authorized,false);
   assert.deepEqual(await read(f),source);assert.deepEqual(await read(f,projectionKey),emptyTarget);
   assert.equal((await h.evidence()).retainedWal.sha256,report.retainedWal.sha256);
 }
 console.log('PASS projected concurrent geometry conflicts withhold frozen batch; agreeing concurrent revisions retain history');
 // A logout/login may restore identical account/device/project strings.
 // Reject that ABA across the receipt scan or final server recheck.
 assert.equal(batch.observedAuthGeneration,0);
 await assert.rejects(fixture(both).batch({authGeneration:undefined}),{code:'RECOVERY_AUTH_GENERATION'});
 await assert.rejects(fixture(both).batch({authGeneration:()=>-1}),{code:'RECOVERY_AUTH_GENERATION'});
 for(const phase of [1,2,3]){
   const restarted=fixture(both);
   restarted.onInspect(n=>{if(n===phase)restarted.advanceAuth();});
   await assert.rejects(restarted.batch(),{code:'RECOVERY_AUTH_CHANGED'});
   assert.deepEqual(await read(both),stable);
 }
 const newSession=fixture(both);newSession.advanceAuth();
 const newEvidence=await newSession.batch();
 assert.equal(newEvidence.observedAuthGeneration,1);
 assert.notEqual(newEvidence.batchEvidence.observationSha256,batch.batchEvidence.observationSha256);
 assert.equal(newEvidence.retainedWal.sha256,batch.retainedWal.sha256);
 assert.equal(newEvidence.cameraOriginalStore.sha256,batch.cameraOriginalStore.sha256);
 assert.equal(newEvidence.readyForReplay,false);
 assert.equal((await both.databases()).some(d=>d.name==='sentlog-isolated-recovery-retry-v1'),false);
 console.log('PASS same-scope authentication restart rejected across recovery evidence; WAL, original and replica unchanged');
 // A separate experimental journal never creates a DB on inspection and
 // persists exactly one unauthorized request, even after competing scans.
 const retryDB='sentlog-isolated-recovery-retry-v1';
 const retryOptions={indexedDB:both,currentScope:now};
 // A well-formed envelope with a self-consistent batch key can still be
 // an invalid migration. Reject it before an immutable journal is created.
 const badFactory=new IDBFactory();
 for(const mode of ['alternate-id','duplicate-unit']){
   const altered=structuredClone(batch),request=altered.batchEvidence.draft.request;
   if(mode==='alternate-id')request.plan_units[0].target.eventId='forged-alternate';
   else request.plan_units.push(structuredClone(request.plan_units[0]));
   request.batch_key='recovery-batch-v1:'+hash(['sentlog-recovery-batch-v1',old,now,request.bid,request.plan_units]);
   await assert.rejects(retainFrozenRequest({indexedDB:badFactory,currentScope:now,evidence:altered}),
     {code:'RECOVERY_READBACK_REQUEST'});
   assert.equal((await badFactory.databases()).length,0);
 }
 console.log('PASS invalid deterministic alternate and repeated unit rejected before creating retry journal');
 for(const change of [
   e=>{e.observedAuthGeneration++;},
   e=>{e.retainedWal.sha256='f'.repeat(64);},
   e=>{e.retainedWal.pendingProjectIntents=1;},
   e=>{e.retainedWal.ambiguousPendingIntents=1;},
   e=>{e.retainedWal.claimId='claim:1';},
   e=>{e.cameraOriginalStore.sha256='f'.repeat(64);},
   e=>{e.photoReferences.sha256='f'.repeat(64);},
   e=>{e.drawingReferences.sha256='f'.repeat(64);},
   e=>{e.drawingReferences.missingFile=1;},
   e=>{e.disk.historySha256='f'.repeat(64);},
   e=>{e.disk.oldReplicaSha256='f'.repeat(64);},
   e=>{e.targetReplica={present:true,sha256:'f'.repeat(64),pendingUnits:0,blockedUnits:0};},
   e=>{e.batchEvidence.observationSha256='f'.repeat(64);},
   e=>{e.disk.headSeq++;e.batchEvidence.draft.request.pinned_head++;},
 ]){
   const altered=structuredClone(batch);change(altered);
   await assert.rejects(retainFrozenRequest({indexedDB:badFactory,currentScope:now,evidence:altered}),{code:'RETRY_OBSERVATION'});
   assert.equal((await badFactory.databases()).length,0);
 }
 assert.deepEqual(await read(both),stable);
 assert.equal((await fixture(both).evidence()).retainedWal.sha256,batch.retainedWal.sha256);
 assert.equal((await fixture(both).evidence()).cameraOriginalStore.sha256,batch.cameraOriginalStore.sha256);
 console.log('PASS changed observation fields rejected before journal creation; source WAL and originals unchanged');
 assert.equal(await readFrozenRequest(retryOptions),null);
 assert.equal((await both.databases()).some(d=>d.name===retryDB),false);
 // Reject engines that ignore the requested durability option. Only the
 // isolated journal may be created; no request row may be committed.
 const durabilityFactory=new IDBFactory(),durabilityOptions={indexedDB:durabilityFactory,currentScope:now};
 const nativeTransaction=IDBDatabase.prototype.transaction;
 let strictRequested=false;
 try{
   IDBDatabase.prototype.transaction=function(stores,mode,options){
     if(this.name===retryDB&&mode==='readwrite'){
       strictRequested=options?.durability==='strict';
       return nativeTransaction.call(this,stores,mode,{durability:'relaxed'});
     }
     return nativeTransaction.call(this,stores,mode,options);
   };
   await assert.rejects(retainFrozenRequest({...durabilityOptions,evidence:batch}),{code:'RETRY_DURABILITY'});
   assert.equal(strictRequested,true);
 }finally{IDBDatabase.prototype.transaction=nativeTransaction;}
 assert.equal(await readFrozenRequest(durabilityOptions),null);
 // Simulate a failure after the add request succeeds but before the
 // containing transaction commits. A successful add is not a durable ACK.
 const nativeAdd=IDBObjectStore.prototype.add;
 let addReached=false;
 try{
   IDBObjectStore.prototype.add=function(...args){
     const req=nativeAdd.apply(this,args);
     if(this.transaction.db.name===retryDB){
       const tx=this.transaction;
       req.addEventListener('success',()=>{addReached=true;tx.abort();});
     }
     return req;
   };
   await assert.rejects(retainFrozenRequest({...durabilityOptions,evidence:batch}));
   assert.equal(addReached,true);
 }finally{IDBObjectStore.prototype.add=nativeAdd;}
 assert.equal(await readFrozenRequest(durabilityOptions),null);
 const recovered=await retainFrozenRequest({...durabilityOptions,evidence:batch});
 assert.deepEqual(await readFrozenRequest(durabilityOptions),recovered);
 console.log('PASS strict retry transaction required; abort after add leaves no request and permits exact preparation again');
 const [frozen,duplicate]=await Promise.all([retainFrozenRequest({...retryOptions,evidence:batch}),
   retainFrozenRequest({...retryOptions,evidence:batch})]);
 assert.deepEqual(frozen,duplicate);
 assert.deepEqual(frozen.request,batch.batchEvidence.draft.request);
 assert.equal(frozen.authorized,false);
 const reopened=await readFrozenRequest(retryOptions);
 assert.deepEqual(reopened,frozen);
 reopened.request.pinned_head++;
 assert.deepEqual(await readFrozenRequest(retryOptions),frozen);
 await assert.rejects(readFrozenRequest({...retryOptions,currentScope:{...now,deviceId:'third'}}),{code:'RETRY_SCOPE'});
 await assert.rejects(retainFrozenRequest({...retryOptions,evidence:{...batch,readyForReplay:true}}),{code:'RETRY_EVIDENCE'});
 assert.deepEqual(await read(both),stable);
 // Reopen the durable request and verify a synthetic server receipt against
 // that exact request. A new plan or a forged alternate cannot replace it.
 const frozenTarget=frozen.request.plan_units[0].target;
 const reply={status:'exact-retry',ack:{startSeq:1,endSeq:1,receipts:[{seq:1,duplicate:false}]}};
 const page={...now,headSeq:1,hasMore:false,events:[{seq:1,event:frozenTarget}]};
 const checked=await inspectFrozenReadback({...retryOptions,reply,page});
 assert.equal(checked.requestSha256,frozen.requestSha256);
 assert.equal(checked.envelopeSha256,frozen.envelopeSha256);
 assert.equal(checked.frozenRequestObserved,true);
 for(const flag of ['authenticatedTransportVerified','readyForReplay','ackAuthorized'])assert.equal(checked[flag],false);
 const blank=new IDBFactory();
 await assert.rejects(inspectFrozenReadback({indexedDB:blank,currentScope:now,reply,page}),{code:'RETRY_MISSING'});
 assert.equal((await blank.databases()).length,0);
 await assert.rejects(inspectFrozenReadback({...retryOptions,reply,page:{...page,events:[]}}),{code:'RECOVERY_READBACK_HISTORY'});
 await assert.rejects(inspectFrozenReadback({...retryOptions,reply,page:{...page,events:[{seq:1,event:{...frozenTarget,eventId:'different'}}]}}),{code:'RECOVERY_READBACK_MISMATCH'});
 await assert.rejects(inspectFrozenReadback({...retryOptions,currentScope:{...now,deviceId:'third'},reply,page}),{code:'RETRY_SCOPE'});
 assert.deepEqual(await readFrozenRequest(retryOptions),frozen);
 assert.deepEqual(await read(both),stable);
 assert.equal((await fixture(both).evidence()).retainedWal.sha256,batch.retainedWal.sha256);
 assert.equal((await fixture(both).evidence()).cameraOriginalStore.sha256,batch.cameraOriginalStore.sha256);
 console.log('PASS frozen request readback after reopen; incomplete/foreign evidence rejected; replica, WAL, originals and retry row retained');
 // Use the application transport's read contract (mocked here), with one
 // immutable unit per page and another device's later sequence after the batch.
 const multi=new IDBFactory(),second=D.diffRecord(null,C.upgrade({id:'r2',memo:'second pending',photos:[]}),
   {eventId:'e2',projectId:old.projectId,deviceId:old.deviceId,drawingId:'d'});
 const multiState={...stable.state,records:{...stable.state.records,[D.keyOf('d','r2')]:second.record},outbox:[event,second]};
 const multiEnvelope={...stable,state:multiState,provenance:{...stable.provenance,initialStateSha256:hash(multiState)}};
 await write(multi,multiEnvelope,true);await writeWal(multi,'ABC',true);
 const multiEvidence=await fixture(multi).batch(),multiOptions={indexedDB:multi,currentScope:now};
 // A truncated batch with a valid deterministic key must not retain the
 // original full plan's observation fingerprint.
 const truncated=structuredClone(multiEvidence),truncatedRequest=truncated.batchEvidence.draft.request;
 truncatedRequest.plan_units.pop();
 truncatedRequest.batch_key='recovery-batch-v1:'+hash(['sentlog-recovery-batch-v1',old,now,truncatedRequest.bid,truncatedRequest.plan_units]);
 await assert.rejects(retainFrozenRequest({...multiOptions,evidence:truncated}),{code:'RETRY_OBSERVATION'});
 assert.equal((await multi.databases()).some(d=>d.name===retryDB),false);
 const multiFrozen=await retainFrozenRequest({...multiOptions,evidence:multiEvidence});
 const multiReply={status:'exact-retry',ack:{startSeq:1,endSeq:2,receipts:[{seq:1,duplicate:false},{seq:2,duplicate:false}]}};
 const remoteRows=multiFrozen.request.plan_units.map((u,i)=>({seq:i+1,event:u.target}));
 let gen=0,reads=0,inspections=0,changed=false,modeHook=null,listHook=null;
 const mockRead={getScope:()=>now,inspect:async()=>{await modeHook?.(++inspections);return {...now,enabled:true,headSeq:changed?4:3,baseline};},
   list:async(pid,after,limit)=>{assert.equal(pid,now.projectId);assert.ok(limit>=1);
     reads++;await listHook?.();const rows=remoteRows.filter(r=>r.seq>after).slice(0,1);
     Object.defineProperties(rows,{headSeq:{value:3},hasMore:{value:true}});return rows;},
   push(){throw Error('Never send');},pushGroup(){throw Error('Never send');}};
 const readOptions={indexedDB:multi,scope:now,currentScope:()=>now,authGeneration:()=>gen,transport:mockRead,reply:multiReply};
 const observed=await inspectFrozenTransportReadback(readOptions);
 assert.equal(reads,2);assert.equal(observed.matchedUnits,2);assert.equal(observed.observedHead,3);
 assert.equal(observed.baselineSha256,multiEvidence.disk.baselineSha256);
 for(const flag of ['authenticatedTransportVerified','readyForReplay','ackAuthorized'])assert.equal(observed[flag],false);
 listHook=()=>{gen++;};
 await assert.rejects(inspectFrozenTransportReadback(readOptions),{code:'RETRY_READBACK_SCOPE_CHANGED'});
 listHook=null;inspections=0;modeHook=n=>{if(n===2)changed=true;};
 await assert.rejects(inspectFrozenTransportReadback(readOptions),{code:'RETRY_READBACK_HEAD_CHANGED'});
 modeHook=null;changed=false;
 await assert.rejects(inspectFrozenTransportReadback({...readOptions,transport:{...mockRead,inspect:async()=>({...now,enabled:true,headSeq:3,baseline:{...baseline,manifestSha256:'e'.repeat(64)}})}}),{code:'RETRY_READBACK_BASELINE'});
 await assert.rejects(inspectFrozenTransportReadback({...readOptions,signal:{aborted:true}}),{code:'RETRY_READBACK_SCOPE_CHANGED'});
 assert.deepEqual(await readFrozenRequest(multiOptions),multiFrozen);
 assert.deepEqual(await read(multi),multiEnvelope);
 assert.equal((await fixture(multi).evidence()).retainedWal.sha256,multiEvidence.retainedWal.sha256);
 console.log('PASS scoped read transport pages frozen batch; auth generation, cancellation, changed head and baseline rejected; source and journal retained');
 // Lost-response lookup is not an append. An unknown receipt must preserve
 // the frozen request even when the server has not reached its expected end.
 const {reply:ignoredReply,...lookupOptions}=readOptions;
 let lookupCalls=0,lookupHook=null,lookupResult={status:'unknown'},lookupHead=0;
 const lookupTransport={...mockRead,
   inspect:async()=>({...now,enabled:true,headSeq:lookupHead,baseline}),
   lookupRecoveryReceipt:async(request)=>{lookupCalls++;assert.deepEqual(request,multiFrozen.request);
     await lookupHook?.();return structuredClone(lookupResult);}};
 const lookup=()=>inspectFrozenReceiptLookup({...lookupOptions,transport:lookupTransport});
 const beforeLookupReads=reads,unknown=await lookup();
 assert.equal(unknown.receiptState,'unknown');assert.equal(unknown.exactReadbackObserved,false);
 assert.equal(unknown.requestSha256,multiFrozen.requestSha256);
 assert.equal(reads,beforeLookupReads);assert.equal(lookupCalls,1);
 for(const flag of ['authenticatedTransportVerified','readyForReplay','ackAuthorized'])assert.equal(unknown[flag],false);
 lookupResult={status:'unknown',ack:multiReply.ack};
 await assert.rejects(lookup(),{code:'RETRY_LOOKUP_RESPONSE'});
 lookupResult=multiReply;
 await assert.rejects(lookup(),{code:'RETRY_READBACK_BASELINE'});
 lookupHead=3;
 const matched=await lookup();
 assert.equal(matched.receiptState,'matched-exact');assert.equal(matched.matchedUnits,2);
 assert.equal(matched.requestSha256,unknown.requestSha256);
 for(const flag of ['authenticatedTransportVerified','readyForReplay','ackAuthorized'])assert.equal(matched[flag],false);
 lookupHook=()=>{gen++;};
 await assert.rejects(lookup(),{code:'RETRY_READBACK_SCOPE_CHANGED'});
 lookupHook=()=>{throw Error('offline');};
 await assert.rejects(lookup(),/offline/);
 lookupHook=null;lookupResult={status:'unknown'};lookupHead=3;
 lookupHook=()=>{lookupHead=4;};
 await assert.rejects(lookup(),{code:'RETRY_READBACK_HEAD_CHANGED'});
 lookupHook=null;
 await assert.rejects(inspectFrozenReceiptLookup({...lookupOptions,transport:lookupTransport,reply:multiReply}),{code:'RETRY_READBACK_CONFIG'});
 assert.deepEqual(await readFrozenRequest(multiOptions),multiFrozen);
 assert.deepEqual(await read(multi),multiEnvelope);
 const afterLookup=await fixture(multi).evidence();
 assert.equal(afterLookup.retainedWal.sha256,multiEvidence.retainedWal.sha256);
 assert.equal(afterLookup.cameraOriginalStore.sha256,multiEvidence.cameraOriginalStore.sha256);
 console.log('PASS frozen read-only lookup: unknown, exact match, offline, scope/head changes; no send, ACK or source mutation');
 const accepted=fixture(both);accepted.setHistory([{seq:1,event}]);
 const acceptedBatch=await accepted.batch();
 assert.equal(acceptedBatch.batchEvidence.draft.reason,'nothing-to-replay');
 assert.equal(acceptedBatch.batchEvidence.draft.request,null);
 assert.deepEqual(await read(both),stable);
 const originalRace=fixture(both);let originalReplaced=false;
 originalRace.onInspect(async()=>{if(!originalReplaced){originalReplaced=true;await writeOriginal(both,'CAMER!');}});
 await assert.rejects(originalRace.evidence(),{code:'RECOVERY_EVIDENCE_ORIGINAL_CHANGED'});
 const replacedCamera=await fixture(both).evidence();
 assert.notEqual(replacedCamera.cameraOriginalStore.sha256,camera.cameraOriginalStore.sha256);
 assert.equal(replacedCamera.retainedWal.sha256,evidence.retainedWal.sha256);
 const changedBatch=await fixture(both).batch();
 assert.notEqual(changedBatch.batchEvidence.observationSha256,batch.batchEvidence.observationSha256);
 assert.equal(changedBatch.batchEvidence.draft.request.batch_key,batch.batchEvidence.draft.request.batch_key);
 await assert.rejects(retainFrozenRequest({...retryOptions,evidence:changedBatch}),{code:'RETRY_ALREADY_FROZEN'});
 assert.deepEqual(await readFrozenRequest(retryOptions),frozen);
 assert.deepEqual(await read(both),stable);
 console.log('PASS isolated retry request survives reopen, duplicate preparation, changed evidence and destination without replacing source');
 await writeOriginal(both,'ORPHAN',false,'d:orphan',false);
 const orphan=await fixture(both).evidence();
 assert.equal(orphan.cameraOriginalStore.photoRows,2);
 assert.equal(orphan.cameraOriginalStore.metadataRows,1);
 assert.equal(orphan.cameraOriginalStore.unmatchedRows,1);
 assert.equal(orphan.readyForReplay,false);
 const orphanBatch=await fixture(both).batch();
 assert.equal(orphanBatch.batchEvidence.draft.reason,'original-association-unverified');
 assert.equal(orphanBatch.batchEvidence.draft.request,null);
 console.log('PASS separate camera originals and associations are fingerprinted, missing store not created, same-size replacement detected, unpaired originals retained');
 assert.deepEqual(evidence.targetReplica,{present:false});
 const targetKey=JSON.stringify(Object.values(now));
 const targetEvent=D.diffRecord(null,C.upgrade({id:'target-record',memo:'new registration pending',photos:[]}),
   {eventId:'target-event',projectId:now.projectId,deviceId:now.deviceId,drawingId:'d'});
 const targetState={version:2,scope:{...now},cursor:0,
   records:{[D.keyOf('d','target-record')]:targetEvent.record},outbox:[targetEvent]};
 const target={...make(),scope:{...now},state:targetState,
   provenance:{...make().provenance,scope:{...now},initialStateSha256:hash(targetState)}};
 const targetRace=fixture(both);
 targetRace.onInspect(async n=>{if(n===3)await write(both,target,false,targetKey);});
 await assert.rejects(targetRace.evidence(),{code:'RECOVERY_EVIDENCE_TARGET_CHANGED'});
 assert.deepEqual(await read(both,targetKey),target);
 const withTarget=await fixture(both).evidence();
 const targetBatch=await fixture(both).batch();
 assert.equal(targetBatch.batchEvidence.draft.reason,'target-pending-order-unverified');
 assert.equal(targetBatch.batchEvidence.draft.request,null);
 assert.equal(targetBatch.disk.batchDraft,undefined);
 assert.deepEqual(withTarget.targetReplica,{present:true,revision:1,sha256:hash(target),pendingUnits:1,blockedUnits:0});
 assert.deepEqual(withTarget.replicaComparison,{eventIdOverlaps:0,groupIdOverlaps:0,pendingRecordOverlaps:0,sharedRecords:0,conflictingRecords:0,invalidMerges:0,reviewRequired:false,mergeAuthorized:false});
 const conflictingEvent={...event,deviceId:now.deviceId};
 const conflictingState={...targetState,records:{[D.keyOf('d','r')]:event.record},outbox:[conflictingEvent]};
 const conflictingTarget={...target,state:conflictingState,provenance:{...target.provenance,initialStateSha256:hash(conflictingState)}};
 await write(both,conflictingTarget,false,targetKey);
 const overlap=await fixture(both).evidence();
 assert.equal(overlap.replicaComparison.eventIdOverlaps,1);
 assert.equal(overlap.replicaComparison.pendingRecordOverlaps,1);
 assert.equal(overlap.replicaComparison.sharedRecords,1);
 assert.equal(overlap.replicaComparison.reviewRequired,true);
 assert.equal(overlap.replicaComparison.mergeAuthorized,false);
 const overlapBatch=await fixture(both).batch();
 assert.equal(overlapBatch.batchEvidence.draft.reason,'target-review-required');
 assert.equal(overlapBatch.batchEvidence.draft.request,null);
 assert.deepEqual(await read(both,targetKey),conflictingTarget);
 const differentBaseline={...target,provenance:{...target.provenance,baseline:{...baseline,manifestSha256:'e'.repeat(64)}}};
 await write(both,differentBaseline,false,targetKey);
 await assert.rejects(fixture(both).evidence(),{code:'RECOVERY_EVIDENCE_TARGET_BASELINE'});
 assert.deepEqual(await read(both,targetKey),differentBaseline);
 const aheadState={...targetState,cursor:1};
 const ahead={...target,revision:2,state:aheadState};
 await write(both,ahead,false,targetKey);
 await assert.rejects(fixture(both).evidence(),{code:'RECOVERY_EVIDENCE_TARGET_HEAD'});
 const atomic={schema:1,kind:'atomic-group',groupId:'remote-group',projectId:old.projectId,deviceId:old.deviceId,
   events:[event,{...event,eventId:'e2'}]};
 const split=fixture(both);split.setHistory([{seq:1,endSeq:2,group:atomic}]);
 await assert.rejects(split.evidence(),{code:'RECOVERY_EVIDENCE_TARGET_CURSOR_PARTIAL'});
 assert.deepEqual(await read(both,targetKey),ahead);
 await write(both,{...ahead,state:{...aheadState,cursor:2}},false,targetKey);
 assert.equal((await split.evidence()).readyForReplay,false);
 await write(both,target,false,targetKey);
 console.log('PASS target pending-ID overlap, conflicting baseline and ahead-of-head cursor cannot authorize a merge; both replicas retained');
 const targetEdit=fixture(both);
 targetEdit.onInspect(async n=>{if(n===3)await write(both,{...target,revision:2},false,targetKey);});
 await assert.rejects(targetEdit.evidence(),{code:'RECOVERY_EVIDENCE_TARGET_CHANGED'});
 assert.equal((await read(both,targetKey)).revision,2);
 const headRace=fixture(both);headRace.onInspect(n=>{if(n===3)headRace.changeHead();});
 await assert.rejects(headRace.evidence(),{code:'RECOVERY_EVIDENCE_HEAD_CHANGED'});
 const lateBaseline=fixture(both);lateBaseline.onInspect(n=>{if(n===3)lateBaseline.changeBaseline();});
 await assert.rejects(lateBaseline.evidence(),{code:'RECOVERY_EVIDENCE_HEAD_CHANGED'});
 assert.deepEqual(await read(both),stable);
 console.log('PASS current replica appearance and edit, late server head and baseline changes block recovery evidence; both replicas untouched by inspector');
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
   if(++scans===7)await write(both,{...stable,revision:2});return both.databases();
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
 // Even a well-shaped revision-2 envelope can have lost materialized edits.
 const missingRecord={...envelope,revision:2,state:{...envelope.state,records:{}}};
 await write(f,missingRecord);
 await assert.rejects(fixture(f).inspect(),{code:'RECOVERY_DISK_PENDING_COVERAGE'});
 assert.deepEqual(await read(f),missingRecord);
 const otherEvent=D.diffRecord(null,C.upgrade({id:'r2',memo:'second member',photos:[]}),
   {eventId:'e2',projectId:old.projectId,deviceId:old.deviceId,drawingId:'d'});
 const partial={...envelope,revision:2,state:{...envelope.state,outbox:[],
   blockedOutbox:[{event:{schema:1,kind:'atomic-group',groupId:'partial',projectId:old.projectId,
      deviceId:old.deviceId,events:[event,otherEvent]},reason:{message:'review'}}]}};
 await write(f,partial);
 await assert.rejects(fixture(f).inspect(),{code:'RECOVERY_DISK_PENDING_COVERAGE'});
 assert.deepEqual(await read(f),partial);
 const different=C.upgrade({id:'r',memo:'different pending history',photos:[]});
 const divergent={...envelope,revision:2,state:{...envelope.state,records:{[D.keyOf('d','r')]:different}}};
 await write(f,divergent);
 await assert.rejects(fixture(f).inspect(),{code:'RECOVERY_DISK_PENDING_COVERAGE'});
 assert.deepEqual(await read(f),divergent);
 await write(f,envelope);
 console.log('PASS durable pending-record coverage rejects missing records, incomplete blocked groups and divergent revisions without reconstructing or writing records');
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
