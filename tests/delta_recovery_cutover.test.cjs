'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {webcrypto,createHash}=require('node:crypto');
const {IDBObjectStore}=require('fake-indexeddb');
const {openApplication,createInstallerHarness,DRAWING,CONTROL,JOURNAL}=require('./helpers/delta_recovery_fixture.cjs');
const C=require('../sentlog/record-collaboration.js'),D=require('../sentlog/delta-sync-core.js');
const I=require('../sentlog/delta-sync-indexeddb.js'),Shadow=require('../sentlog/delta-sync-recovery-shadow.js');
const Metadata=require('../sentlog/delta-sync-metadata.js');
const {readRecoveryBaseline}=require('../tools/iphone-scope-recovery-baseline.cjs');
const Cutover=require('../sentlog/delta-sync-recovery-cutover.js');
if(!globalThis.crypto?.subtle)globalThis.crypto=webcrypto;
const old={ownerId:'cutover-owner',projectId:'cutover-project',deviceId:'cutover-old'},now={...old,deviceId:'cutover-current'},local='cutover-local';
const clone=x=>structuredClone(x),hash=text=>createHash('sha256').update(text).digest('hex');
async function fixture({existingClaim=false}={}){
  const record=C.upgrade({id:'damage',memo:'before',photos:[]});
  const snapshot={project:{id:local,name:'Synthetic',collaborationVersion:1,drawings:[{id:'drawing',name:'Drawing'}]},
    drawings:[{meta:{id:'drawing',name:'Drawing'},state:{shapes:[record],scale:100}}]};
  const app=await openApplication({snapshot});
  await app.records.writeFile('background:drawing',new Blob(['immutable original PDF'],{type:'application/pdf'}));
  const installer=await createInstallerHarness({app,scope:old,localProjectId:local,baseline:snapshot,baselineRevision:1,currentRevision:1});
  await installer.run();
  function edit(text){const drawing=JSON.parse(app.records.getItem(DRAWING+'drawing'));drawing.shapes[0].memo=text;
    app.records.setItem(DRAWING+'drawing',JSON.stringify(drawing));return app.records.settled();}
  await edit('pending editor input');
  if(existingClaim)await app.records.deltaJournal.claim({scope:old,localProjectId:local});
  let preview=await app.records.deltaJournal.previewRecoveryClaims({scope:old,localProjectId:local,validate:()=>true});
  const source=await installer.store.readForVerification(),shadow=await Shadow.projectClaims({sourceState:source,claims:preview.claims,
    oldScope:old,localProjectId:local,validate:()=>true});
  const rows=[];let head=0;
  function acceptShadow(state){rows.length=0;head=0;
    for(const unit of state.outbox){const seq=head+1;head+=D.eventsOf(unit).length;
      rows.push(unit.kind==='atomic-group'?{seq,endSeq:head,group:clone(unit)}:{seq,event:clone(unit)});}}
  acceptShadow(shadow.state);
  const receipt=clone(installer.receipt),recordRows=[],metadataRows=[];
  for(const drawing of snapshot.drawings)for(const value of drawing.state.shapes){const row={ordinal:recordRows.length+1,drawingId:drawing.meta.id,recordId:value.id,recordJson:JSON.stringify(value)};
    row.sha256=hash(row.recordJson);row.manifestEntryJson=JSON.stringify({ordinal:row.ordinal,drawingId:row.drawingId,recordId:row.recordId,sha256:row.sha256});recordRows.push(row);}
  const docs=[{kind:'header',key:'project',value:{project:snapshot.project}},...snapshot.drawings.map(d=>{
    const state=clone(d.state);delete state.shapes;delete state.collabDeletedRecords;return {kind:'drawing',key:d.meta.id,value:{meta:d.meta,state}};})];
  for(const doc of docs){const row={ordinal:metadataRows.length+1,kind:doc.kind,key:doc.key,metadataJson:JSON.stringify(doc.value)};
    row.sha256=hash(row.metadataJson);row.manifestEntryJson=JSON.stringify({ordinal:row.ordinal,kind:row.kind,key:row.key,sha256:row.sha256});metadataRows.push(row);}
  const page=(all,after,limit,key)=>({receipt:clone(receipt),[key]:clone(all.slice(after,after+limit)),nextOrdinal:Math.min(after+limit,all.length),hasMore:after+limit<all.length});
  const transport={getScope:()=>clone(now),getCapabilities:()=>({atomicGroups:true,sharedMetadata:true}),
    inspect:async()=>({...now,enabled:true,baseline:clone(receipt),headSeq:head}),
    list:async(pid,after,limit)=>{assert.equal(pid,now.projectId);const out=clone(rows.filter(row=>row.seq>after).slice(0,limit));
      Object.defineProperties(out,{headSeq:{value:head},hasMore:{value:out.length>0&&(out.at(-1).endSeq||out.at(-1).seq)<head}});return out;},
    lookupRecoveryReceipt:async()=>({status:'unknown'}),
    readBaselinePage:async(id,after,limit)=>page(recordRows,after,limit,'records'),
    readBaselineMetadataPage:async(id,after,limit)=>page(metadataRows,after,limit,'metadata')};
  let generation=1;
  const target=I.createStore({...now,indexedDB:app.factory});
  const coordinator=(records=app.records,extra={})=>Cutover.createCoordinator({records,scope:now,oldScope:old,localProjectId:local,
    currentScope:()=>now,authGeneration:()=>generation,transport,sourceStore:installer.store,targetStore:target,
    actor:{deviceId:now.deviceId,deviceName:'Current'},indexedDB:app.factory,...extra});
  return {app,installer,source,preview,shadow,target,transport,coordinator,edit,acceptShadow,switchAuth(){generation++;},
    close(){installer.close();target.close();}};
}
test('verified history hands over an IndexedDB binding while retaining original claim, WAL, cutoff bytes and source replica',async()=>{
  const f=await fixture({existingClaim:true});try{
    const before=await f.app.durable(),originalClaim=before.controls.get('claim:'+local),originalBinding=before.controls.get('binding:'+local);
    const result=await f.coordinator().complete({shadow:f.shadow,preview:f.preview});
    assert.equal(result.bindingHandedOver,true);assert.equal(result.syncResumed,false);assert.equal(result.sourceAckAuthorized,false);
    assert.deepEqual(await f.installer.store.readForVerification(),f.source);
    const after=await f.app.durable(),archive=after.controls.get(result.archiveKey);
    assert.deepEqual(archive.binding,originalBinding);assert.deepEqual(archive.claim,originalClaim);
    assert.deepEqual(after.journal,before.journal);assert.deepEqual(after.files,before.files);
    assert.equal(after.controls.get('binding:'+local).scope.deviceId,now.deviceId);
    assert.equal(after.controls.get('binding:'+local).cutoff.files[0].valueRef,originalBinding.cutoff.files[0].valueRef);
    const cutoff=await f.app.records.deltaJournal.readCutoff({scope:now,localProjectId:local});
    assert.equal(await cutoff.files[0].value.text(),'immutable original PDF');
    const target=await f.target.readForVerification();assert.equal(target.outbox.length,0);
    assert(target.records[D.keyOf('drawing','damage')].memo.includes('pending editor input'));
    await f.app.records.deltaJournal.compactRedundantRecords({dryRun:false});
    await f.app.records.deltaJournal.compact();
    assert.deepEqual(await f.app.disk(JOURNAL),before.journal,'historical retention prevents later compaction');
    const restarted=await f.app.restart();
    assert.equal((await restarted.records.deltaJournal.readBindingState(local)).scope.deviceId,now.deviceId);
  }finally{f.close();}
});
test('crash between target save and binding transaction resumes without changing frozen source or replacing archived target',async()=>{
  const f=await fixture();try{
    const before=await f.app.durable(),original=IDBObjectStore.prototype.add;let failed=false;
    IDBObjectStore.prototype.add=function(value,...args){
      if(!failed&&this.name===CONTROL&&value?.kind==='binding-recovery'){failed=true;throw Object.assign(Error('simulated cutoff quota'),{name:'QuotaExceededError'});}
      return original.call(this,value,...args);
    };
    try{await assert.rejects(f.coordinator().complete({shadow:f.shadow,preview:f.preview}),/simulated cutoff quota/);}
    finally{IDBObjectStore.prototype.add=original;}
    assert(failed);assert(await f.target.readForVerification(),'target committed before binding interruption');
    assert.deepEqual(await f.app.durable(),before,'the editor transaction is all-or-nothing');
    const restarted=await f.app.restart(),preview=await restarted.records.deltaJournal.previewRecoveryClaims({scope:old,localProjectId:local,validate:()=>true});
    const result=await f.coordinator(restarted.records).complete({shadow:f.shadow,preview});
    assert(result.bindingHandedOver);assert.deepEqual(await f.installer.store.readForVerification(),f.source);
  }finally{f.close();}
});
test('later WAL, changed auth and caller-invented source revisions cannot authorize handover',async()=>{
  const f=await fixture();try{
    const originalTransport=f.transport.inspect;let once=true;
    f.transport.inspect=async(...args)=>{if(once){once=false;f.switchAuth();}return originalTransport(...args);};
    await assert.rejects(f.coordinator().complete({shadow:f.shadow,preview:f.preview}),{code:'RECOVERY_CUTOVER_CHANGED'});
    assert.equal(await f.target.readForVerification(),null);
    f.transport.inspect=originalTransport;
    await f.edit('newer durable input');
    await assert.rejects(f.coordinator().complete({shadow:f.shadow,preview:f.preview}),error=>
      ['JOURNAL_RECOVERY_CHANGED','JOURNAL_RECOVERY_PENDING'].includes(error.code));
    assert.equal((await f.app.records.deltaJournal.readBindingState(local)).scope.deviceId,old.deviceId);
    const forged=clone(f.shadow);forged.state.records[D.keyOf('drawing','invented')]=C.upgrade({id:'invented',memo:'never accepted',photos:[]});
    await assert.rejects(f.coordinator().complete({shadow:forged,preview:f.preview}),{code:'RECOVERY_CUTOVER_SOURCE'});
    assert.deepEqual(await f.installer.store.readForVerification(),f.source);
  }finally{f.close();}
});
test('an existing verified current-device target is archived before adding accepted recovery history',async()=>{
  const f=await fixture();try{
    const base=await readRecoveryBaseline({transport:f.transport,scope:now,currentScope:()=>now});
    await f.target.installBaseline({state:base.state,baseline:base.baseline,
      source:{migrationId:'prior-current-install',localProjectId:local,fingerprint:f.shadow.sourceSha256},
      planSha256:'a'.repeat(64),metadata:base.metadata,validate:()=>true});
    const before=await f.target.readForVerification(),provenance=await f.target.readProvenance();
    const result=await f.coordinator().complete({shadow:f.shadow,preview:f.preview});
    const db=await new Promise((resolve,reject)=>{const q=f.app.factory.open('sentlog-recovery-cutovers-v1');q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
    const archive=await new Promise((resolve,reject)=>{const tx=db.transaction('handovers','readonly'),q=tx.objectStore('handovers').get(result.cutoverId);
      tx.oncomplete=()=>resolve(q.result);tx.onabort=()=>reject(tx.error);});db.close();
    assert.deepEqual(archive.originalTarget,before);assert.deepEqual(archive.originalProvenance,provenance);
    assert.equal(archive.phase,'binding-switched');assert((await f.target.readForVerification()).cursor>before.cursor);
    assert.deepEqual(await f.installer.store.readForVerification(),f.source);
  }finally{f.close();}
});
test('separately frozen claimed and later WAL ranges hand over only after both immutable ranges are covered',async()=>{
  const f=await fixture({existingClaim:true});try{
    const oldIds=f.shadow.claims[0].rowIds,oldClaim=clone(f.shadow.claims[0]);
    await f.edit('a second input after the first frozen claim');
    const preview=await f.app.records.deltaJournal.previewRecoveryClaims({scope:old,localProjectId:local,
      afterSeq:f.shadow.throughSeq,replayBaseline:{before:oldClaim.after,after:f.shadow.normalizedAfter},
      metadataRecords:Metadata.metadataRecords(f.shadow.state.records),validate:()=>true});
    assert(!preview.claims[0].rowIds.some(id=>oldIds.includes(id)));
    const shadow=await Shadow.projectClaims({sourceState:f.source,claims:[oldClaim,...preview.claims],oldScope:old,localProjectId:local,validate:()=>true});
    f.acceptShadow(shadow.state);
    const before=await f.app.durable(),result=await f.coordinator().complete({shadow,preview});
    assert(result.bindingHandedOver);const after=await f.app.durable(),archive=after.controls.get(result.archiveKey);
    assert.deepEqual(archive.claim,oldClaim);assert.deepEqual(archive.claims,clone([oldClaim,...preview.claims]));
    assert.deepEqual(after.journal,before.journal);assert.deepEqual(await f.installer.store.readForVerification(),f.source);
  }finally{f.close();}
});
