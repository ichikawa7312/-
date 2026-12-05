/* Development only. Read a pre-existing old replica without creating a DB,
 * adopting its revision for writing, changing device identity or replaying.
 * No application integration or authorization to migrate. */
'use strict';
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const M=require('../sentlog/delta-sync-metadata.js');
const {createHash}=require('node:crypto');
const {inspectPending,inspectBatchDraft}=require('./iphone-scope-recovery-plan.cjs');
const {inspectBatchedRecovery}=require('./iphone-scope-recovery-batches.cjs');
const {readRecoveryBaseline}=require('./iphone-scope-recovery-baseline.cjs');
const {inspectRetainedWalSnapshot,inspectOriginalStore}=require('./iphone-scope-recovery-wal.cjs');
const DB='sentlog-delta-v1',STORE='replicas';
const keys=['ownerId','projectId','deviceId'];
const baselineKeys=['baselineId','ownerId','projectId','clientProjectId','snapshotRevision','snapshotSha256','manifestSha256','metadataManifestSha256'];
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=512;
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const same=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
const canon=x=>JSON.stringify(C.canonical(x));
const hash=x=>createHash('sha256').update(x).digest('hex');
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
async function openExisting(factory){
  need(typeof factory?.databases==='function','RECOVERY_DISK_UNAVAILABLE','Cannot verify that the database exists without creating it');
  const databases=await factory.databases();
  need(databases.some(x=>x.name===DB&&x.version===1),'RECOVERY_DISK_MISSING','Existing replica database/version not confirmed');
  return new Promise((resolve,reject)=>{
    let failed=false;const q=factory.open(DB,1);
    const fail=error=>{failed=true;reject(error);};
    q.onupgradeneeded=()=>{try{q.transaction.abort();}catch{}fail(Object.assign(Error('Database changed before read'),{code:'RECOVERY_DISK_CHANGED'}));};
    q.onerror=()=>fail(q.error||Error('Cannot open replica database'));
    q.onblocked=()=>fail(Object.assign(Error('Database open blocked'),{code:'RECOVERY_DISK_CHANGED'}));
    q.onsuccess=()=>{const db=q.result;if(failed){db.close();return;}
      if(!db.objectStoreNames.contains(STORE)){db.close();fail(Object.assign(Error('Replica store absent'),{code:'RECOVERY_DISK_MISSING'}));return;}
      db.onversionchange=()=>db.close();resolve(db);};
  });
}
// A valid envelope and matching hash do not prove that its pending edits are
// present in the durable record graph. Check every member, including blocked
// groups, without persisting a merge or using the queue to rebuild records.
// Reapplying an already-covered immutable event must add no revisions.
function verifyPendingCoverage(state){
  let checked=0,work=0;
  for(const unit of [...state.outbox,...(state.blockedOutbox||[]).map(x=>x.event)]){
    for(const event of D.eventsOf(unit)){
      const key=D.keyOf(event.drawingId,event.recordId);
      need(Object.prototype.hasOwnProperty.call(state.records,key),
        'RECOVERY_DISK_PENDING_COVERAGE','Pending event has no durable record; retain both stores');
      const record=state.records[key];
      work+=Buffer.byteLength(canon(record))+Buffer.byteLength(canon(event));
      need(++checked<=200000&&work<=128*1024*1024,'RECOVERY_LIMIT','Pending record coverage exceeds inspection budget');
      const original=C.upgrade(record);
      let combined;
      try{combined=D.combine(original,event);}catch{
        need(false,'RECOVERY_DISK_PENDING_COVERAGE','Pending immutable revisions conflict with durable record; retain both stores');
      }
      need(C.equal(original.collab,combined.collab),'RECOVERY_DISK_PENDING_COVERAGE',
        'Pending immutable revisions are missing from durable record; retain both stores');
    }
  }
}
async function readExisting(factory,scope,{allowAbsent=false}={}){
  need(keys.every(k=>valid(scope?.[k])),'RECOVERY_SCOPE','Invalid old scope');
  const key=JSON.stringify(keys.map(k=>scope[k])),db=await openExisting(factory);
  try{
    const envelope=await new Promise((resolve,reject)=>{
      const tx=db.transaction(STORE,'readonly');let result;
      const q=tx.objectStore(STORE).get(key);
      q.onsuccess=()=>{result=q.result;};
      tx.oncomplete=()=>resolve(result);
      tx.onabort=()=>reject(tx.error||Error('Replica read aborted'));
      tx.onerror=()=>{};
    });
    if(envelope===undefined&&allowAbsent)return null;
    need(envelope?.storageVersion===1&&Number.isSafeInteger(envelope.revision)&&envelope.revision>0&&same(envelope.scope,scope),
      'RECOVERY_DISK_MISSING','Existing scoped replica not confirmed');
    D.validateState(envelope.state,scope,true);
    const p=envelope.provenance,b=p?.baseline,s=p?.source;
    need(p?.version===1&&same(p.scope,scope)&&b?.schema===1&&b.state==='active'&&b.deltaEnabled===true&&
      b.ownerId===scope.ownerId&&b.projectId===scope.projectId&&valid(b.baselineId)&&valid(b.clientProjectId)&&
      Number.isSafeInteger(b.snapshotRevision)&&b.snapshotRevision>=1&&
      ['snapshotSha256','manifestSha256','metadataManifestSha256'].every(k=>digest(b[k]))&&
      s?.localProjectId===b.clientProjectId&&digest(s.fingerprint)&&digest(p.initialStateSha256),
      'RECOVERY_DISK_PROVENANCE','Old replica provenance not confirmed');
    if(envelope.revision===1)need(hash(canon(envelope.state))===p.initialStateSha256&&
      envelope.state.cursor===(p.accepted?.headSeq??0),'RECOVERY_DISK_PROVENANCE','Initial replica differs from its installation proof');
    verifyPendingCoverage(envelope.state);
    const encoded=canon(envelope);
    need(Buffer.byteLength(encoded)<=72*1024*1024,'RECOVERY_LIMIT','Replica exceeds inspection budget');
    return {envelope,sha256:hash(encoded)};
  }finally{db.close();}
}
// Include every drawing retained in either durable replica, including deleted
// metadata revisions and baseline-only drawings. This is only a conservative
// file selection: unknown metadata disables exclusion instead of guessing.
function recoveryDrawingIds(...envelopes){
  const ids=new Set(),add=id=>{need(valid(id),'RECOVERY_DISK_PROVENANCE','Invalid retained drawing reference');
    ids.add(id);need(ids.size<=20000,'RECOVERY_LIMIT','Drawing selection exceeds inspection budget');};
  for(const envelope of envelopes){
    if(!envelope)continue;
    const baselineIds=envelope.provenance.baseline.drawingIds;
    if(baselineIds!==undefined){
      need(Array.isArray(baselineIds),'RECOVERY_DISK_PROVENANCE','Invalid baseline drawing references');
      for(const id of baselineIds)add(id);
    }
    for(const [key,record] of Object.entries(envelope.state.records)){
      const [drawingId]=JSON.parse(key);
      if(drawingId!=='@sentlog:metadata:v1'){add(drawingId);continue;}
      const revisions=record.collab.fields.metaIdentity?.revisions;
      if(!Array.isArray(revisions)||!revisions.length)return null;
      for(const revision of revisions){
        const identity=revision.value;
        if(revision.unset||identity?.version!==1||!['drawing','project'].includes(identity.kind)||
          identity.localProjectId!==envelope.provenance.baseline.clientProjectId)return null;
        if(identity.kind==='drawing'){if(!valid(identity.drawingId))return null;add(identity.drawingId);}
      }
    }
  }
  return [...ids].sort();
}
async function inspectDiskPending({indexedDB,oldScope,scope,localProjectId,transport,currentScope,signal,targetCursor=null,targetState=null,experimentalBatch=false,
  verifiedBatches,shadowStage}={}){
  need(same(scope,currentScope?.())&&!signal?.aborted,'RECOVERY_SCOPE_CHANGED','Current account or registration changed');
  const old=Object.fromEntries(keys.map(k=>[k,oldScope?.[k]])),current=Object.fromEntries(keys.map(k=>[k,scope?.[k]]));
  need(keys.every(k=>valid(old[k])&&valid(current[k]))&&old.ownerId===current.ownerId&&old.projectId===current.projectId&&old.deviceId!==current.deviceId&&valid(localProjectId),
    'RECOVERY_SCOPE','Old and current registrations must belong to the same account and project');
  const first=await readExisting(indexedDB,old),b=first.envelope.provenance.baseline;
  need(b.clientProjectId===localProjectId,'RECOVERY_DISK_PROVENANCE','Local project does not match old replica provenance');
  const readOnlyTransport={getScope:()=>transport.getScope(),list:(...args)=>transport.list(...args),
    ...(verifiedBatches?{lookupRecoveryReceipt:(...args)=>transport.lookupRecoveryReceipt(...args)}:{}),
    async inspect(options){
      const mode=await transport.inspect(options);
      need(baselineKeys.every(k=>mode?.baseline?.[k]===b[k]),'RECOVERY_DISK_PROVENANCE','Server baseline differs from old installation proof');
      return mode;
    }};
  let sourceState=first.envelope.state;
  if(shadowStage){
    need(shadowStage.id===hash(canon(shadowStage.payload))&&shadowStage.payload?.sourceEnvelopeSha256===first.sha256&&
      same(shadowStage.payload.oldScope,old)&&same(shadowStage.payload.scope,current)&&
      shadowStage.payload.baselineId===b.baselineId&&shadowStage.payload.localProjectId===localProjectId,
      'RECOVERY_SHADOW_SOURCE','Frozen input projection does not match the original replica');
    sourceState=shadowStage.payload.shadow.state;D.validateState(sourceState,old,true);verifyPendingCoverage(sourceState);
    need(shadowStage.payload.shadow.shadowSha256===hash(canon(sourceState)),
      'RECOVERY_SHADOW_SOURCE','Frozen input projection changed');
  }
  if(verifiedBatches&&!targetState){
    const base=await readRecoveryBaseline({transport,scope:current,currentScope,signal,
      sharedMetadata:Object.prototype.hasOwnProperty.call(first.envelope.state.records,D.keyOf(M.namespace,'project'))});
    need(baselineKeys.every(k=>base.baseline[k]===b[k]),'RECOVERY_DISK_PROVENANCE','Fetched baseline differs from source proof');
    targetState=base.state;targetCursor=0;
  }
  const planner=verifiedBatches?inspectBatchedRecovery:experimentalBatch?inspectBatchDraft:inspectPending;
  const receipt=await planner({oldState:sourceState,scope:current,baselineId:b.baselineId,
    transport:readOnlyTransport,currentScope,signal,targetCursor,targetState,...(verifiedBatches?{verifiedBatches}:{})});
  const second=await readExisting(indexedDB,old);
  need(first.envelope.revision===second.envelope.revision&&first.sha256===second.sha256,
    'RECOVERY_DISK_CHANGED','Durable replica changed during receipt inspection; preserve it and retry');
  need(same(current,currentScope())&&same(current,transport.getScope())&&!signal?.aborted,'RECOVERY_SCOPE_CHANGED','Current account or registration changed');
  return {...receipt,localProjectId,oldReplicaRevision:first.envelope.revision,oldReplicaSha256:first.sha256,
    oldReplicaReadVerified:true,walVerified:false,originalFilesVerified:false,deviceOwnershipVerified:false,readyForReplay:false};
}
// Compare durable source and target without producing a writable merged replica.
function compareReplicas(source,target){
  const a=source.state,b=target.state;
  need(baselineKeys.every(k=>source.provenance.baseline[k]===target.provenance.baseline[k]),
    'RECOVERY_EVIDENCE_TARGET_BASELINE','Current replica installation proof refers to another baseline');
  const collect=state=>{
    const events=new Set(),groups=new Set(),records=new Set();
    for(const unit of [...state.outbox,...(state.blockedOutbox||[]).map(x=>x.event)]){
      if(unit.kind==='atomic-group')groups.add(unit.groupId);
      for(const e of D.eventsOf(unit)){events.add(e.eventId);records.add(D.keyOf(e.drawingId,e.recordId));}
      need(events.size<=200000,'RECOVERY_LIMIT','Replica comparison exceeds event budget');
    }
    return {events,groups,records};
  };
  const x=collect(a),y=collect(b);
  const overlaps=(l,r)=>[...l].filter(k=>r.has(k)).length;
  const eventIdOverlaps=overlaps(x.events,y.events),groupIdOverlaps=overlaps(x.groups,y.groups);
  const pendingRecordOverlaps=overlaps(x.records,y.records);
  let sharedRecords=0,conflictingRecords=0,invalidMerges=0;
  need(Object.keys(a.records).length+Object.keys(b.records).length<=200000,
    'RECOVERY_LIMIT','Replica comparison exceeds record budget');
  for(const key of Object.keys(a.records)){
    if(!Object.prototype.hasOwnProperty.call(b.records,key))continue;
    sharedRecords++;
    const joined=C.mergeRecords(a.records[key],b.records[key]);
    if(!joined.ok)invalidMerges++;
    else if(joined.conflicts.length)conflictingRecords++;
  }
  return {eventIdOverlaps,groupIdOverlaps,pendingRecordOverlaps,sharedRecords,conflictingRecords,invalidMerges,
    reviewRequired:!!(eventIdOverlaps||groupIdOverlaps||pendingRecordOverlaps||conflictingRecords||invalidMerges||(b.blockedOutbox||[]).length),
    mergeAuthorized:false};
}
// A stable file-store hash does not prove that the particular photo
// referenced by an unsent revision exists. Match the shared bytes and
// separately paired camera original, including history/deletion revisions.
// Unknown server-only and legacy associations need separate evidence.
function inspectBatchPhotoReferences(draft,wal,originals,localProjectId){
  const shared=new Map((wal.sharedPhotoInventory||[]).map(row=>[row.key,row]));
  const camera=new Map((originals.pairedPhotoInventory||[]).map(row=>[row.key,row]));
  const rows=[];let missingShared=0,missingOriginal=0,metadataMismatch=0;
  for(const {source} of draft?.request?.plan_units||[]){
    for(const event of D.eventsOf(source)){
      const photos=event.kind==='create'?event.record.collab.photos:event.patch.photos;
      for(const [photoId,entry] of Object.entries(photos)){
        for(const rev of entry.revisions){
          const photo=rev.value,key=event.drawingId+':'+photoId,copy=shared.get('photo:'+key),original=camera.get(key);
          const noShared=!copy||copy.size<=0;
          const noOriginal=!original||original.drawingId!==event.drawingId||
            original.photoId!==photoId||original.projectId!==localProjectId;
          const bad=!!copy&&((photo.sha256!=null&&photo.sha256!==''&&
            (typeof photo.sha256!=='string'||!digest(photo.sha256.toLowerCase())||photo.sha256.toLowerCase()!==copy.sha256))||
            [photo.size,photo.byte_size].some(size=>size!=null&&size!==''&&
              (!Number.isSafeInteger(Number(size))||Number(size)<0||(Number(size)>0&&Number(size)!==copy.size))));
          if(noShared)missingShared++;if(noOriginal)missingOriginal++;if(bad)metadataMismatch++;
          rows.push([event.eventId,event.drawingId,photoId,rev.id,noShared,noOriginal,bad,
            copy?.sha256??null,copy?.size??null,original?.size??null]);
          need(rows.length<=200000,'RECOVERY_LIMIT','Photo reference inspection exceeds budget');
        }
      }
    }
  }
  return {requiredRevisions:rows.length,missingShared,missingOriginal,metadataMismatch,
    sha256:hash(canon(rows)),coverageVerified:false};
}
// Check actual editor drawing associations and retained background bytes.
// This is not a certificate that an unversioned PDF/DXF is the original.
async function inspectBatchDrawings(draft,wal,records={}){
  const required=new Set(),documents=new Map(),metadataRows=[];
  async function document(record){
    if(documents.has(record.id))return documents.get(record.id);
    const doc=await M.materializeDocument(record);
    need(doc.identity.localProjectId===wal.localProjectId,'RECOVERY_EVIDENCE_METADATA',
      'Retained metadata belongs to another local project');
    documents.set(record.id,doc);metadataRows.push([record.id,doc.identity,hash(canon(record))]);return doc;
  }
  for(const {source} of draft?.request?.plan_units||[]){
    for(const event of D.eventsOf(source)){
      if(event.drawingId!==M.namespace){required.add(event.drawingId);continue;}
      // Patch events normally omit unchanged identity fields. Resolve them
      // from the complete validated source graph, never from a guessed ID.
      const record=records[D.keyOf(M.namespace,event.recordId)]||(event.kind==='create'?event.record:null);
      need(record&&C.equal(C.upgrade(record).collab,D.combine(record,event).collab),
        'RECOVERY_EVIDENCE_METADATA','Metadata event is not covered by its durable document');
      const doc=await document(record);
      if(doc.kind==='drawing')required.add(doc.identity.drawingId);
    }
  }
  const entries=wal.drawingMetadata,files=new Map((wal.drawingFileInventory||[]).map(x=>[x.key,x]));
  const byId=new Map((entries||[]).map(x=>[x.id,x]));
  const owners=new Map(wal.fileSelection?.owners||[]);
  let missingAssociation=0,missingFile=0,metadataMismatch=0,retainedAssociations=0;const rows=[];
  for(const id of [...required].sort()){
    const documentId=await M.drawingRecordId(id),sourceRecord=records[D.keyOf(M.namespace,documentId)];
    const doc=documents.get(documentId)||(sourceRecord?await document(sourceRecord):null);
    let entry=byId.get(id),retained=false;
    // A deleted drawing may survive only in its immutable metadata history.
    // Require an unambiguous local owner and a completed deletion; missing
    // live drawings or an ambiguous/foreign workspace remain blocked.
    if(!entry&&Array.isArray(entries)&&wal.fileSelection?.scoped&&doc?.deleted&&!doc.pendingDelete&&
      (!owners.has(id)||owners.get(id)===wal.localProjectId)){
      entry={state:doc.state,meta:doc.meta};retained=true;retainedAssociations++;
    }
    const state=entry?.state,meta=entry?.meta;
    const copy=files.get('background:'+id);
    const associated=!!state&&!!meta;
    const backed=associated&&!!(state.sourceType||state.fileName||meta.sourceType||meta.fileName);
    const absent=backed&&(!copy||copy.size<=0);
    let mismatch=false;
    if(associated){
      mismatch=!!((state.sourceType&&meta.sourceType&&state.sourceType!==meta.sourceType)||
        (state.fileName&&meta.fileName&&state.fileName!==meta.fileName));
      if(doc){
        const fileFields=new Set(['sourceType','fileName','pageReplacements']);
        mismatch=mismatch||doc.conflicts.some(conflict=>!conflict.path?.length||
          (['state','meta'].includes(conflict.path[0])&&(conflict.path.length===1||fileFields.has(conflict.path[1]))));
        for(const [actual,expected] of [[state,doc.state],[meta,doc.meta]])
          for(const field of ['sourceType','fileName'])
            if(!C.equal(actual?.[field]||null,expected?.[field]||null))mismatch=true;
        if(!C.equal(state.pageReplacements??null,doc.state?.pageReplacements??null))mismatch=true;
      }
      const replacements=state.pageReplacements??null;
      if(replacements!==null){
        if(!replacements||typeof replacements!=='object'||Array.isArray(replacements))mismatch=true;
        else{
          const revisions=Object.values(replacements);
          if(revisions.some(x=>!x||!Number.isFinite(Number(x.updatedAt))||Number(x.updatedAt)<=0))mismatch=true;
          const latest=Math.max(0,...revisions.map(x=>Number(x?.updatedAt)));
          for(const revision of revisions.filter(x=>Number(x?.updatedAt)===latest)){
            if(!copy||!digest(String(revision.pdfHash||'').toLowerCase())||
              String(revision.pdfHash).toLowerCase()!==copy.sha256||
              (revision.pdfSize!=null&&Number(revision.pdfSize)!==copy.size))mismatch=true;
          }
        }
      }
    }
    if(!associated)missingAssociation++;if(absent)missingFile++;if(mismatch)metadataMismatch++;
    rows.push([id,associated,backed,absent,mismatch,copy?.size??null,copy?.sha256??null,retained]);
  }
  return {requiredDrawings:required.size,metadataDocuments:documents.size,retainedAssociations,missingAssociation,missingFile,metadataMismatch,
    sha256:hash(canon([rows,metadataRows.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)])),coverageVerified:false};
}
// Read-only cross-store evidence bracket. Each scanner captures one coherent
// read transaction before and after receipt inspection, detecting committed
// edits across the receipt scan as well. It is NOT a cross-DB lock or
// completeness proof, and must never authorize replay or an ACK.
async function inspectRecoveryEvidence({indexedDB,oldScope,scope,localProjectId,baselineId,transport,currentScope,authGeneration,signal,experimentalBatch=false,
  verifiedBatches,shadowStage,readRecoveryPreview}={}){
  const old=Object.fromEntries(keys.map(k=>[k,oldScope?.[k]]));
  const current=Object.fromEntries(keys.map(k=>[k,scope?.[k]]));
  need(keys.every(k=>valid(old[k])&&valid(current[k]))&&old.ownerId===current.ownerId&&
    old.projectId===current.projectId&&old.deviceId!==current.deviceId&&valid(localProjectId)&&valid(baselineId),
    'RECOVERY_SCOPE','Invalid evidence scope');
  // The same account/device IDs can reappear after a logout/login or
  // transport restart. Pin the authentication generation across every
  // nested scanner, not merely the visible scope at its endpoints.
  need(typeof authGeneration==='function'&&typeof currentScope==='function',
    'RECOVERY_AUTH_GENERATION','Authentication generation is required for cross-store evidence');
  const generation=authGeneration();
  need(Number.isSafeInteger(generation)&&generation>=0,'RECOVERY_AUTH_GENERATION','Invalid authentication generation');
  const guardedScope=()=>{
    need(authGeneration()===generation,'RECOVERY_AUTH_CHANGED','Authentication changed; retain all data and restart inspection');
    return currentScope();
  };
  const check=()=>need(!signal?.aborted&&same(current,guardedScope())&&same(current,transport?.getScope?.()),
    'RECOVERY_SCOPE_CHANGED','Recovery registration changed');
  const options={indexedDB,oldScope:old,scope:current,localProjectId,baselineId,transport,currentScope:guardedScope,signal};
  check();
  const previewBefore=shadowStage?await readRecoveryPreview?.():null;check();
  if(shadowStage)need(previewBefore?.kind==='sentlog-recovery-claims-preview'&&
    previewBefore.bindingId===shadowStage.payload.bindingId,'RECOVERY_SHADOW_PREVIEW','Current WAL preview is required');
  // Observe existing new-registration work, never initialize or replace it.
  const sourceBefore=await readExisting(indexedDB,old);check();
  const targetBefore=await readExisting(indexedDB,current,{allowAbsent:true});check();
  options.relevantDrawingIds=recoveryDrawingIds(sourceBefore.envelope,targetBefore?.envelope);check();
  const before=await inspectRetainedWalSnapshot(options);check();
  const originalsBefore=await inspectOriginalStore({...options,fileSelection:before.fileSelection});check();
  const inspected=await inspectDiskPending({...options,targetCursor:targetBefore?.envelope.state.cursor??null,
    targetState:experimentalBatch?targetBefore?.envelope.state??null:null,experimentalBatch,verifiedBatches,shadowStage});check();
  // Never expose the raw draft through the evidence report before all brackets pass.
  const {batchDraft,...disk}=inspected;
  need(disk.baselineId===baselineId,'RECOVERY_EVIDENCE_BASELINE','WAL and replica baseline differ');
  need(sourceBefore.envelope.revision===disk.oldReplicaRevision&&sourceBefore.sha256===disk.oldReplicaSha256,
    'RECOVERY_EVIDENCE_CHANGED','Source replica changed after drawing selection');
  const after=await inspectRetainedWalSnapshot(options);check();
  need(before.sha256===after.sha256,'RECOVERY_EVIDENCE_CHANGED','WAL, control or original-file rows changed during replica receipt scan');
  after.repeatedSnapshotCompared=true;
  const originalsAfter=await inspectOriginalStore({...options,fileSelection:after.fileSelection});check();
  need(originalsBefore.present===originalsAfter.present&&originalsBefore.sha256===originalsAfter.sha256,
    'RECOVERY_EVIDENCE_ORIGINAL_CHANGED','Camera-original database changed during inspection; retain all bytes');
  // Server changes during the long file scan invalidate earlier observations.
  const finalMode=await transport.inspect({signal});check();
  need(same(finalMode,current)&&finalMode.enabled===true&&finalMode.headSeq===disk.headSeq&&
    hash(canon(finalMode.baseline))===disk.baselineSha256,
    'RECOVERY_EVIDENCE_HEAD_CHANGED','Server head or baseline changed after receipt inspection');
  const last=await readExisting(indexedDB,old);check();
  need(last.envelope.revision===disk.oldReplicaRevision&&last.sha256===disk.oldReplicaSha256,
    'RECOVERY_EVIDENCE_CHANGED','Replica changed during final WAL scan');
  const targetAfter=await readExisting(indexedDB,current,{allowAbsent:true});check();
  need((targetBefore===null&&targetAfter===null)||
    (targetBefore!==null&&targetAfter!==null&&targetBefore.envelope.revision===targetAfter.envelope.revision&&
      targetBefore.sha256===targetAfter.sha256),
    'RECOVERY_EVIDENCE_TARGET_CHANGED','Current registration replica appeared, disappeared or changed');
  const replicaComparison=targetAfter===null?null:compareReplicas(last.envelope,targetAfter.envelope);
  if(targetAfter!==null)need(targetAfter.envelope.state.cursor<=disk.headSeq,
    'RECOVERY_EVIDENCE_TARGET_HEAD','Current replica cursor is ahead of authenticated head');
  const targetPending=targetAfter!==null&&(targetAfter.envelope.state.outbox.length>0||
    (targetAfter.envelope.state.blockedOutbox||[]).length>0);
  const previewAfter=shadowStage?await readRecoveryPreview():null;check();
  let shadowCovered=false;
  if(shadowStage){
    need(C.equal(previewBefore,previewAfter),'RECOVERY_SHADOW_CHANGED','Editor inputs changed during recovery evidence scan');
    const rows=new Map(previewAfter.rowEvidence.map(row=>[row.id,row])),frozen=shadowStage.payload.rowEvidence,
      ids=shadowStage.payload.shadow.claims.flatMap(claim=>claim.rowIds);
    need(Array.isArray(frozen)&&frozen.length===ids.length&&new Set(ids).size===ids.length&&
      frozen.every(row=>ids.includes(row.id)&&C.equal(row,rows.get(row.id))),
      'RECOVERY_SHADOW_CHANGED','Frozen editor rows differ from the retained WAL');
    shadowCovered=after.ambiguousPendingIntents===0&&ids.length===after.pendingProjectIntents&&
      (after.claimId===null||shadowStage.payload.shadow.claims.some(claim=>claim.id===after.claimId));
  }
  const referenceState=shadowStage?.payload.shadow.state||sourceBefore.envelope.state;
  const referenceDraft=verifiedBatches?{request:{plan_units:[...referenceState.outbox,
    ...(referenceState.blockedOutbox||[]).map(row=>row.event)].map(source=>({source}))}}:batchDraft;
  const photoReferences=inspectBatchPhotoReferences(referenceDraft,after,originalsAfter,localProjectId);
  const drawingReferences=await inspectBatchDrawings(referenceDraft,after,referenceState.records);check();
  const reason=replicaComparison?.reviewRequired?'target-review-required':targetPending?'target-pending-order-unverified':
    originalsAfter.unmatchedRows>0?'original-association-unverified':
    !shadowCovered&&(after.claimId!==null||after.pendingProjectIntents>0||after.ambiguousPendingIntents>0)?'wal-projection-unverified':
    photoReferences.missingShared||photoReferences.missingOriginal||photoReferences.metadataMismatch?'photo-reference-unverified':
    drawingReferences.missingAssociation||drawingReferences.missingFile||drawingReferences.metadataMismatch?'drawing-reference-unverified':null;
  const exposedDraft=reason?{kind:'isolated-recovery-batch-v1',reason,request:null,authorized:false}:batchDraft;
  // A fingerprint binds the experiment to the observations, not to a lock.
  // It cannot prove physical ownership, complete WAL/file coverage or authorize a sender.
  const batchEvidence=experimentalBatch?{
    kind:'isolated-disk-batch-evidence-v1',authorized:false,
    observationSha256:hash(canon([old,current,baselineId,localProjectId,generation,disk.oldReplicaSha256,
      targetAfter?.sha256??null,after.sha256,originalsAfter.sha256,disk.headSeq,disk.baselineSha256,disk.historySha256,
      [after.pendingProjectIntents,after.ambiguousPendingIntents,after.claimId],...(shadowStage?[shadowStage.id]:[]),photoReferences,drawingReferences,disk.targetProjection??null,exposedDraft])),
    draft:exposedDraft
  }:null;
  return {kind:'isolated-recovery-evidence',version:1,baselineId,localProjectId,
    ...(batchEvidence?{batchEvidence}:{}),
    oldScope:old,currentScope:current,disk,retainedWal:after,cameraOriginalStore:originalsAfter,photoReferences,drawingReferences,crossStoreObservationsMatched:true,
    targetReplica:targetAfter===null?{present:false}:{present:true,revision:targetAfter.envelope.revision,
      sha256:targetAfter.sha256,pendingUnits:targetAfter.envelope.state.outbox.length,
      blockedUnits:(targetAfter.envelope.state.blockedOutbox||[]).length},
    serverHeadRechecked:true,observedAuthGeneration:generation,replicaComparison,shadowCovered,
    atomicCrossDatabaseSnapshot:false,walVerified:false,originalFilesVerified:false,
    deviceOwnershipVerified:false,readyForReplay:false};
}
// Only the isolated test harness asks for a draft derived from durable rows.
function inspectRecoveryBatchEvidence(options){return inspectRecoveryEvidence({...options,experimentalBatch:true});}
module.exports={inspectDiskPending,inspectRecoveryEvidence,inspectRecoveryBatchEvidence,readRecoverySource:readExisting};
