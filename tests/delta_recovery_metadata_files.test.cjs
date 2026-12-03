'use strict';
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {IDBFactory,IDBDatabase}=require('fake-indexeddb');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const M=require('../sentlog/delta-sync-metadata.js');
const {inspectRecoveryBatchEvidence}=require('../tools/iphone-scope-recovery-disk.cjs');
const old={ownerId:'owner',projectId:'project',deviceId:'old'},scope={...old,deviceId:'current'},localProjectId='local';
const hash=value=>createHash('sha256').update(value).digest('hex'),canon=value=>JSON.stringify(C.canonical(value));
const pdfHash=hash('PDF'),actor={deviceId:old.deviceId,deviceName:'original'};
const baseline={schema:1,state:'active',deltaEnabled:true,baselineId:'baseline',ownerId:old.ownerId,projectId:old.projectId,
  clientProjectId:localProjectId,snapshotRevision:1,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),metadataManifestSha256:'c'.repeat(64)};
const meta={id:'d',name:'drawing',sourceType:'pdf',fileName:'plan.pdf'};
const drawingState={sourceType:'pdf',fileName:'plan.pdf',shapes:[],pageReplacements:{1:{updatedAt:1,pdfHash,pdfSize:3}}};
const original={project:{id:localProjectId,name:'project',drawings:[meta]},drawings:[{meta,state:drawingState}]};
const clone=value=>structuredClone(value);
async function write(f,name,version,stores,entries){
  const db=await new Promise((resolve,reject)=>{const q=f.open(name,version);
    q.onupgradeneeded=()=>{for(const store of stores)q.result.createObjectStore(store);};q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  try{await new Promise((resolve,reject)=>{const tx=db.transaction(stores,'readwrite');
    for(const [store,key,value] of entries)tx.objectStore(store).put(value,key);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});}finally{db.close();}
}
async function edited(after,operationId){
  const records=await M.seed(original),changed=await M.edit({before:original,after,beforeRecords:records,currentRecords:records,operationId,actor,at:2});
  const pending=[];for(const change of changed.changes){
    records[D.keyOf(change.drawingId,change.after.id)]=change.after;
    pending.push(D.diffRecord(change.before,change.after,{eventId:change.eventId,projectId:old.projectId,deviceId:old.deviceId,drawingId:change.drawingId}));
  }
  return {records,pending};
}
async function fixture(source,view,{bytes='PDF',state=drawingState,foreign=false,duplicate=false}={}){
  const f=new IDBFactory(),replica={version:2,scope:{...old},cursor:0,records:source.records,outbox:source.pending};
  const envelope={storageVersion:1,revision:1,scope:{...old},state:replica,provenance:{version:1,scope:{...old},baseline,
    source:{localProjectId,fingerprint:'d'.repeat(64)},initialStateSha256:hash(canon(replica))}};
  await write(f,'sentlog-delta-v1',1,['replicas'],[['replicas',JSON.stringify([old.ownerId,old.projectId,old.deviceId]),envelope]]);
  const J='sentlog_delta_journal_v1',K='sentlog_delta_control_v1',F='files',projects=[clone(view.project)];
  if(foreign)projects.push({id:'foreign',drawings:[clone(meta)]});
  if(duplicate)projects.push({id:'foreign-2',drawings:[clone(meta)]});
  const rows=[[K,'clock',0],[K,'binding:'+localProjectId,{version:1,kind:'binding',id:'binding',scope:old,localProjectId,
    baselineId:baseline.baselineId,phase:'active',cutoffSeq:0,ackedSeq:0}],
    [F,'__sentlog_record__:surveyFieldNoteWorkspaceV1',JSON.stringify({projects})],
    [F,'__sentlog_record__:surveyFieldNoteDrawingV1:d',JSON.stringify(state)]];
  if(bytes!==null)rows.push([F,'background:d',new Blob([bytes])]);
  await write(f,'surveyFieldNoteDB',2,[J,K,F],rows);
  const transport={getScope:()=>scope,inspect:async()=>({...scope,enabled:true,headSeq:0,baseline}),list:async()=>{
    const page=[];Object.defineProperties(page,{headSeq:{value:0},hasMore:{value:false}});return page;}};
  return async()=>{
    const transaction=IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction=function(stores,mode,...rest){assert.equal(mode,'readonly');return transaction.call(this,stores,mode,...rest);};
    try{return await inspectRecoveryBatchEvidence({indexedDB:f,oldScope:old,scope,localProjectId,baselineId:baseline.baselineId,
      transport,currentScope:()=>scope,authGeneration:()=>0});}finally{IDBDatabase.prototype.transaction=transaction;}
  };
}
(async()=>{
  const projectAfter=clone(original);projectAfter.project.name='changed project';
  const projectSource=await edited(projectAfter,'project-change');
  assert.equal(projectSource.pending[0].kind,'patch');
  assert.equal(projectSource.pending[0].patch.fields.metaIdentity,undefined);
  const project=await (await fixture(projectSource,projectAfter,{bytes:null}))();
  assert.equal(project.drawingReferences.requiredDrawings,0);assert.equal(project.drawingReferences.metadataDocuments,1);
  assert.equal(project.batchEvidence.draft.reason,null);assert.ok(project.batchEvidence.draft.request);
  console.log('PASS project metadata patch resolves durable identity and requires no fictitious metadata drawing/PDF');

  const drawingAfter=clone(original);drawingAfter.project.drawings[0].name='renamed drawing';drawingAfter.drawings[0].meta.name='renamed drawing';
  const drawingSource=await edited(drawingAfter,'drawing-change');
  assert.equal(drawingSource.pending[0].kind,'patch');assert.equal(drawingSource.pending[0].patch.fields.metaIdentity,undefined);
  const matched=await (await fixture(drawingSource,drawingAfter))();
  assert.equal(matched.drawingReferences.requiredDrawings,1);assert.equal(matched.drawingReferences.missingAssociation,0);
  assert.equal(matched.drawingReferences.metadataMismatch,0);assert.equal(matched.batchEvidence.draft.reason,null);
  for(const option of [{bytes:'BAD'},{bytes:null},{bytes:'BAD',state:{...drawingState,pageReplacements:{1:{updatedAt:1,pdfHash:hash('BAD'),pdfSize:3}}}}]){
    const rejected=await (await fixture(drawingSource,drawingAfter,option))();
    assert.equal(rejected.batchEvidence.draft.reason,'drawing-reference-unverified');assert.equal(rejected.batchEvidence.draft.request,null);
    assert.ok(rejected.drawingReferences.missingFile||rejected.drawingReferences.metadataMismatch);
  }
  console.log('PASS drawing metadata uses actual drawing ID, checks retained PDF bytes and binds file revision to durable document');

  const absent={project:{...clone(original.project),drawings:[]},drawings:[]};
  const liveMissing=await (await fixture(drawingSource,absent))();
  assert.equal(liveMissing.drawingReferences.missingAssociation,1);assert.equal(liveMissing.batchEvidence.draft.request,null);
  const deletedSource=await edited(absent,'delete-drawing');
  const deleted=await (await fixture(deletedSource,absent))();
  assert.equal(deleted.drawingReferences.requiredDrawings,1);assert.equal(deleted.drawingReferences.retainedAssociations,1);
  assert.equal(deleted.drawingReferences.missingAssociation,0);assert.equal(deleted.drawingReferences.metadataMismatch,0);
  assert.equal(deleted.batchEvidence.draft.reason,null);
  const deletedNoFile=await (await fixture(deletedSource,absent,{bytes:null}))();
  assert.equal(deletedNoFile.drawingReferences.missingFile,1);assert.equal(deletedNoFile.batchEvidence.draft.request,null);
  for(const options of [{foreign:true},{foreign:true,duplicate:true}]){
    const ambiguous=await (await fixture(deletedSource,absent,options))();
    assert.equal(ambiguous.drawingReferences.missingAssociation,1);assert.equal(ambiguous.drawingReferences.retainedAssociations,0);
    assert.equal(ambiguous.batchEvidence.draft.request,null);
  }
  const duplicate=await (await fixture(drawingSource,drawingAfter,{foreign:true}))();
  assert.equal(duplicate.drawingReferences.missingAssociation,1);assert.equal(duplicate.batchEvidence.draft.request,null);
  console.log('PASS deleted drawings retain validated metadata/file requirements; missing live or foreign/ambiguous ownership stays blocked');

  const foreignDocument=clone(drawingSource),documentId=await M.drawingRecordId('d'),key=D.keyOf(M.namespace,documentId);
  for(const revision of foreignDocument.records[key].collab.fields.metaIdentity.revisions)revision.value.localProjectId='another-project';
  foreignDocument.records[key]=C.upgrade(foreignDocument.records[key]);
  const wrong=await fixture(foreignDocument,drawingAfter);
  await assert.rejects(wrong(),{code:'RECOVERY_EVIDENCE_METADATA'});
  console.log('PASS metadata with foreign project identity is rejected; all evidence reads keep source stores readonly');
})().catch(error=>{console.error(error);process.exitCode=1;});
