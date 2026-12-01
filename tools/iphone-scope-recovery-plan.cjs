/* Development-only old-device recovery receipt inspection.
 * No application integration, writes, ACK, rebinding, or network replay.
 * Compare durable replica outbox units against the exact authenticated,
 * pinned project head using the CURRENT registration only.
 */
'use strict';
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {createHash}=require('node:crypto');
const fields=['ownerId','projectId','deviceId'];
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const valid=v=>typeof v==='string'&&v.length>0&&v.length<=512;
const same=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const canon=v=>JSON.stringify(C.canonical(v));
const bytes=v=>Buffer.byteLength(v,'utf8');
const hash=v=>createHash('sha256').update(v).digest('hex');
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
function queue(state){
  D.validateState(state,state.scope);
  const entries=[...state.outbox.map(event=>({event,blocked:false})),
    ...(state.blockedOutbox||[]).map(({event,reason})=>({event,reason,blocked:true}))];
  need(entries.length<=10000,'RECOVERY_LIMIT','Too many local pending units');
  let total=0;
  for(const entry of entries){
    total+=bytes(canon(entry));
    need(total<=8*1024*1024,'RECOVERY_LIMIT','Pending metadata exceeds inspection budget');
  }
  return canon(entries);
}
// Bind the receipt to the entire saved replica, not just its pending queue.
// Bound the metadata inspection independently of the original file bodies.
function recordsSha(state){
  const keys=Object.keys(state.records).sort();
  need(keys.length<=200000,'RECOVERY_LIMIT','Too many local records');
  const hasher=createHash('sha256');let total=0;
  for(const key of keys){
    const parts=JSON.parse(key),record=state.records[key];
    need(Array.isArray(parts)&&parts.length===2&&parts.every(valid)&&D.keyOf(...parts)===key&&record?.id===parts[1],
      'RECOVERY_RECORD','Local record identity is invalid');
    C.upgrade(record);
    const line=canon([key,record])+'\n';total+=bytes(line);
    need(total<=64*1024*1024,'RECOVERY_LIMIT','Local records exceed inspection budget');
    hasher.update(line);
  }
  return hasher.digest('hex');
}
// Deterministic alternate envelopes for an ISOLATED recovery experiment.
// Only envelope routing IDs change. Revision IDs, actors, parents and payloads
// must not be rewritten. The ordinary append RPC is NOT a migration protocol:
// it cannot atomically check that a different physical device has not already
// sent the original IDs. This output is deliberately never send-authorized.
function draftUnit(entry,old,current,baselineId){
  const grouped=entry.kind==='atomic-group';
  const seed=hash(canon(['sentlog-recovery-draft-v1',old,current,baselineId,entry]));
  const alternate=(event,index)=>({...event,deviceId:current.deviceId,
    eventId:'recovery-v1:'+hash(canon([seed,'event',index]))});
  const candidate=grouped?{...entry,deviceId:current.deviceId,groupId:'recovery-v1:'+hash(canon([seed,'group'])),
    events:entry.events.map(alternate)}:alternate(entry,0);
  D.validateOutboxEntry(candidate);
  return {sourceSha256:hash(canon(entry)),sourceEventIds:D.eventsOf(entry).map(e=>e.eventId),
    sourceGroupId:grouped?entry.groupId:null,candidate};
}
// Exact ordered request shape for the disposable PostgreSQL experiment.
// Never split an oversized plan or authorize it. Retry identity excludes
// the mutable head; a lost response requires retaining the original request.
function batchDraft(units,result,proposals,reviewRequired,old,current,baselineId,head){
  const withheld=reason=>({kind:'isolated-recovery-batch-v1',reason,request:null,authorized:false});
  if(reviewRequired)return withheld('review-required');
  const plan=proposals.flatMap(({candidate,sourceSha256},i)=>{
    if(result[i].state!=='not-in-project-head')return [];
    const source=units[i].event;
    need(hash(canon(source))===sourceSha256,'RECOVERY_BATCH_SOURCE','Draft source changed');
    return [{source,target:candidate}];
  });
  if(!plan.length)return withheld('nothing-to-replay');
  // Local budgets leave headroom for jsonb serialization; server limits
  // remain independent and must be enforced there.
  if(plan.length>64||plan.some(({source,target})=>D.eventsOf(source).length>500||
    bytes(canon(source))>2*1024*1024||bytes(canon(target))>2*1024*1024)||
    bytes(canon(plan))>4*1024*1024)return withheld('batch-limit');
  const batchKey='recovery-batch-v1:'+hash(canon(['sentlog-recovery-batch-v1',old,current,baselineId,plan]));
  return {kind:'isolated-recovery-batch-v1',reason:null,authorized:false,request:{
    pid:current.projectId,old_did:old.deviceId,new_did:current.deviceId,bid:baselineId,
    pinned_head:head,batch_key:batchKey,plan_units:plan}};
}
// Simulate the normal delta receiver on an existing idle target replica.
// This is disposable metadata only; no store writes, acknowledgement or binding.
// Verify already-received history against the claimed cursor as well as the
// catch-up and proposed replay, then check that every old revision survives.
function createTargetProjection(target,old,current){
  D.validateState(target,current,true);
  const snapshot=recordsSha(target),cursor=target.cursor;
  if(target.outbox.length||(target.blockedOutbox||[]).length)return {apply(){},finish(){
    return {kind:'isolated-target-projection-v1',state:'review-required',reason:'target-pending-order-unverified',
      sourceRecordsChecked:0,eventsExamined:0,targetRecordsSha256:snapshot,writeAuthorized:false};
  }};
  const records=new Map(Object.entries(target.records));
  let work=0,events=0,failure=null;
  const charge=(...values)=>{
    for(const value of values)work+=bytes(canon(value));
    need(work<=128*1024*1024,'RECOVERY_LIMIT','Target projection exceeds inspection budget');
  };
  function apply(entry,covered){
    if(failure)return;
    for(const event of D.eventsOf(entry)){
      need(++events<=200000,'RECOVERY_LIMIT','Target projection exceeds event budget');
      const key=D.keyOf(event.drawingId,event.recordId),prior=records.get(key)??null;
      charge(prior,event);
      let next;
      try{next=D.combine(prior,event);}catch{failure='invalid-record-application';return;}
      if(covered){
        if(!prior||!C.equal(C.upgrade(prior).collab,next.collab)){failure='cursor-record-mismatch';return;}
      }else records.set(key,next);
    }
  }
  return {apply,finish(draft){
    need(target.cursor===cursor&&same(target.scope,current)&&recordsSha(target)===snapshot&&
      !target.outbox.length&&!(target.blockedOutbox||[]).length,
      'RECOVERY_LOCAL_CHANGED','Target replica changed during projection');
    if(!failure&&draft.request)for(const {target:unit} of draft.request.plan_units)apply(unit,false);
    let checked=0;
    // Exact receipts do not prove coverage of all old durable revisions.
    const checkCoverage=!!draft.request||draft.reason==='nothing-to-replay';
    if(!failure&&checkCoverage)for(const [key,source] of Object.entries(old.records)){
      const projected=records.get(key);
      if(!projected){failure='source-record-missing';break;}
      charge(projected,source);
      const joined=C.mergeRecords(projected,source);
      if(!joined.ok||!C.equal(joined.record.collab,C.upgrade(projected).collab)){
        failure='source-revision-missing-or-conflicting';break;
      }
      // Revision coverage alone is not conflict resolution. A concurrent
      // server edit may arrive only during catch-up, after the saved target
      // snapshot, and therefore escape the initial replica comparison.
      if(joined.conflicts.length){failure='source-projected-conflict';break;}
      checked++;
    }
    return {kind:'isolated-target-projection-v1',state:failure?'review-required':draft.request?'matched':checkCoverage?'matched-no-replay':'no-draft',
      reason:failure,sourceRecordsChecked:checked,eventsExamined:events,targetRecordsSha256:snapshot,
      writeAuthorized:false};
  }};
}
async function inspectPending({oldState,scope,baselineId,transport,currentScope,signal,experimentalDraft=false,experimentalBatch=false,targetCursor=null,targetState=null}={}){
  need(oldState?.scope&&scope&&fields.every(k=>valid(oldState.scope[k])&&valid(scope[k]))&&
    oldState.scope.ownerId===scope.ownerId&&oldState.scope.projectId===scope.projectId&&
    oldState.scope.deviceId!==scope.deviceId&&valid(baselineId),
    'RECOVERY_SCOPE','Different device registrations for the same owner and project are required');
  const oldScope={...oldState.scope},current={...scope},cursorAtStart=oldState.cursor;
  need(typeof currentScope==='function'&&typeof transport?.getScope==='function'&&
    typeof transport?.inspect==='function'&&typeof transport?.list==='function',
    'RECOVERY_CONFIG','Read-only scoped transport is required');
  const check=()=>need(!signal?.aborted&&same(current,currentScope())&&same(current,transport.getScope()),
    'RECOVERY_SCOPE_CHANGED','Account, current registration or recovery operation changed');
  check();
  const snapshot=queue(oldState),recordSha256=recordsSha(oldState),units=JSON.parse(snapshot),byEvent=new Map(),byGroup=new Map();
  const result=units.map(({event,blocked})=>({kind:event.kind==='atomic-group'?'group':'solo',
    id:event.groupId||event.eventId,events:D.eventsOf(event).length,previouslyBlocked:blocked,
    state:'not-in-project-head'}));
  units.forEach(({event},i)=>{
    for(const e of D.eventsOf(event))byEvent.set(e.eventId,i);
    if(event.kind==='atomic-group')byGroup.set(event.groupId,i);
  });
  const proposals=(experimentalDraft||experimentalBatch)?units.map(({event})=>draftUnit(event,oldScope,current,baselineId)):[];
  const proposedEvents=new Map(),proposedGroups=new Map(),observedProposals=new Set();
  proposals.forEach(({candidate},i)=>{
    for(const e of D.eventsOf(candidate)){
      need(!byEvent.has(e.eventId)&&!proposedEvents.has(e.eventId),'RECOVERY_DRAFT_COLLISION','Alternate event ID overlaps a local unit');
      proposedEvents.set(e.eventId,i);
    }
    if(candidate.kind==='atomic-group'){
      need(!byGroup.has(candidate.groupId)&&!proposedGroups.has(candidate.groupId),'RECOVERY_DRAFT_COLLISION','Alternate group ID overlaps a local unit');
      proposedGroups.set(candidate.groupId,i);
    }
  });
  const inspect=async()=>{
    check();const mode=await transport.inspect({signal});check();
    need(same(mode,current)&&mode.enabled===true&&mode.baseline?.baselineId===baselineId&&
      mode.baseline.state==='active'&&mode.baseline.ownerId===current.ownerId&&
      mode.baseline.projectId===current.projectId&&mode.baseline.deltaEnabled===true&&
      digest(mode.baseline.manifestSha256)&&digest(mode.baseline.metadataManifestSha256)&&digest(mode.baseline.snapshotSha256)&&
      Number.isSafeInteger(mode.headSeq)&&mode.headSeq>=0,
      'RECOVERY_BASELINE','Authenticated active baseline/head does not match the saved project');
    return {head:mode.headSeq,baselineSha256:hash(canon(mode.baseline))};
  };
  const pinned=await inspect(),head=pinned.head;
  need(head>=cursorAtStart&&head<=200000,'RECOVERY_LIMIT','Head is outside the verified inspection range');
  need(targetCursor===null||(Number.isSafeInteger(targetCursor)&&targetCursor>=0&&targetCursor<=head),
    'RECOVERY_EVIDENCE_TARGET_HEAD','Current replica cursor is outside the authenticated project head');
  need(targetState===null||(experimentalBatch&&targetState.cursor===targetCursor),
    'RECOVERY_EVIDENCE_TARGET_HEAD','Target projection must use the pinned replica cursor');
  const projection=targetState===null?null:createTargetProjection(targetState,oldState,current);
  let cursor=0,readBytes=0;
  const seenEvents=new Set(),seenGroups=new Set(),history=createHash('sha256');
  while(cursor<head){
    check();const rows=await transport.list(current.projectId,cursor,100,{signal});check();
    need(Array.isArray(rows)&&rows.length>0&&rows.length<=100&&rows.headSeq===head,
      'RECOVERY_HEAD_CHANGED','Incomplete page or project head changed; start over');
    for(const row of rows){
      need(row&&row.seq===cursor+1,'RECOVERY_SEQUENCE','Missing or reordered receipt');
      const grouped=own(row,'group');
      const entry=grouped?row.group:row.event;
      D.validateOutboxEntry(entry);
      const end=grouped?row.endSeq:row.seq;
      need(grouped?(entry.kind==='atomic-group'&&!own(row,'event')&&end===row.seq+entry.events.length-1):
        (entry.kind!=='atomic-group'&&!own(row,'endSeq')&&!own(row,'groupId')),
        'RECOVERY_SEQUENCE','Partial or invalid atomic receipt');
      // A durable replica advances its cursor only after the entire atomic group.
      // A cursor inside a group signals incomplete or inconsistent local state.
      need(!grouped||cursorAtStart<row.seq||cursorAtStart>=end,
        'RECOVERY_CURSOR_PARTIAL','Old replica cursor splits an atomic server receipt');
      need(!grouped||targetCursor===null||targetCursor<row.seq||targetCursor>=end,
        'RECOVERY_EVIDENCE_TARGET_CURSOR_PARTIAL','Current replica cursor splits an atomic server receipt');
      need(entry.projectId===current.projectId&&end<=head,'RECOVERY_SCOPE','Foreign or unpinned receipt');
      readBytes+=bytes(canon(row));need(readBytes<=64*1024*1024,'RECOVERY_LIMIT','Receipt scan exceeds inspection budget');
      for(const e of D.eventsOf(entry)){
        need(!seenEvents.has(e.eventId),'RECOVERY_DUPLICATE_RECEIPT','Server history repeats an event ID');
        seenEvents.add(e.eventId);
      }
      if(grouped){
        need(!seenGroups.has(entry.groupId),'RECOVERY_DUPLICATE_RECEIPT','Server history repeats a group ID');
        seenGroups.add(entry.groupId);
      }
      // Any observation of a proposed ID is ambiguous without a durable
      // server-side source-to-target migration receipt, even on exact match.
      for(const e of D.eventsOf(entry))if(proposedEvents.has(e.eventId))observedProposals.add(proposedEvents.get(e.eventId));
      if(grouped&&proposedGroups.has(entry.groupId))observedProposals.add(proposedGroups.get(entry.groupId));
      history.update(canon(row)+'\n');
      if(projection)projection.apply(entry,end<=targetCursor);
      const affected=new Set(D.eventsOf(entry).map(e=>byEvent.get(e.eventId)).filter(i=>i!==undefined));
      if(grouped&&byGroup.has(entry.groupId))affected.add(byGroup.get(entry.groupId));
      for(const i of affected){
        const local=units[i].event,r=result[i];
        const exact=grouped===(local.kind==='atomic-group')&&C.equal(local,entry);
        if(r.state==='not-in-project-head'&&exact){
          r.state='accepted-exact';r.startSeq=row.seq;r.endSeq=end;
        }else{
          r.state='collision-or-partial';delete r.startSeq;delete r.endSeq;
        }
      }
      cursor=end;
    }
    need(rows.hasMore===(cursor<head),'RECOVERY_SEQUENCE','Receipt end marker does not match pinned head');
  }
  const final=await inspect();
  need(final.head===head&&final.baselineSha256===pinned.baselineSha256,'RECOVERY_HEAD_CHANGED','Project or baseline changed during inspection; start over');
  check();
  need(same(oldState.scope,oldScope)&&oldState.cursor===cursorAtStart&&queue(oldState)===snapshot&&recordsSha(oldState)===recordSha256,
    'RECOVERY_LOCAL_CHANGED','Local pending queue changed; retain it and start over');
  const reviewRequired=result.some(r=>r.previouslyBlocked||r.state==='collision-or-partial')||observedProposals.size>0;
  // Withhold ALL draft units on any unresolved dependency or observed
  // alternate ID. Keep FIFO order and original atomic groups intact.
  const replayDraft=experimentalDraft?{
    kind:'isolated-replay-draft-v1',reviewRequired,
    observedAlternateUnits:[...observedProposals].sort((a,b)=>a-b).map(i=>result[i].id),
    units:reviewRequired?[]:proposals.filter((_,i)=>result[i].state==='not-in-project-head'),
    sourceAbsenceOwnerWideVerified:false,serverAtomicMigrationVerified:false,authorized:false
  }:null;
  let batch=experimentalBatch?batchDraft(units,result,proposals,reviewRequired,oldScope,current,baselineId,head):null;
  const targetProjection=projection?projection.finish(batch):null;
  if((batch?.request||batch?.reason==='nothing-to-replay')&&targetProjection?.state==='review-required')
    batch={kind:'isolated-recovery-batch-v1',reason:'target-projection-unverified',request:null,authorized:false};
  return {version:1,kind:'old-device-receipt-inspection',baselineId,headSeq:head,
    ...(replayDraft?{replayDraft}:{}),
    ...(experimentalBatch?{batchDraft:batch,targetProjection}:{}),
    oldScope,currentScope:current,queueSha256:hash(snapshot),recordSha256,
    baselineSha256:pinned.baselineSha256,historySha256:history.digest('hex'),units:result,
    counts:{acceptedExact:result.filter(r=>r.state==='accepted-exact').length,
      absentFromProjectHead:result.filter(r=>r.state==='not-in-project-head').length,
      collisionOrPartial:result.filter(r=>r.state==='collision-or-partial').length,
      previouslyBlocked:result.filter(r=>r.previouslyBlocked).length},
    // Even exact receipt matches do not authorize deleting a local entry.
    // Absence in this project's head is not owner-wide nonexistence; a new
    // registration cannot reuse an old envelope. WAL, files and physical
    // ownership must be verified separately before any migration can apply.
    walVerified:false,originalFilesVerified:false,deviceOwnershipVerified:false,readyForReplay:false};
}
// Only the development test harness requests an alternate-envelope draft.
function inspectReplayDraft(options){return inspectPending({...options,experimentalDraft:true});}
function inspectBatchDraft(options){return inspectPending({...options,experimentalBatch:true});}
// Validate the exact deterministic migration request before it can be frozen
// as well as during readback. A matching self-computed digest is not proof
// that an alternate preserves the source revision or atomic group.
function validateBatchRequest({request:r,oldScope:old,currentScope:current}={}){
  need(old&&current&&fields.every(k=>valid(old[k])&&valid(current[k]))&&
    old.ownerId===current.ownerId&&old.projectId===current.projectId&&old.deviceId!==current.deviceId&&
    r?.pid===current.projectId&&r.old_did===old.deviceId&&r.new_did===current.deviceId&&valid(r.bid)&&
    Number.isSafeInteger(r.pinned_head)&&r.pinned_head>=0&&Array.isArray(r.plan_units)&&
    r.plan_units.length>0&&r.plan_units.length<=64,'RECOVERY_READBACK_SCOPE','Invalid request or scope');
  need(bytes(canon(r.plan_units))<=4*1024*1024,'RECOVERY_READBACK_LIMIT','Request too large');
  const events=new Set(),groups=new Set();let expectedEnd=r.pinned_head;
  for(const {source,target} of r.plan_units){
    D.validateOutboxEntry(source);D.validateOutboxEntry(target);
    need(D.eventsOf(source).length<=500&&bytes(canon(source))<=2*1024*1024&&
      bytes(canon(target))<=2*1024*1024,'RECOVERY_READBACK_LIMIT','Unit exceeds batch budget');
    need(source.projectId===old.projectId&&source.deviceId===old.deviceId&&
      C.equal(draftUnit(source,old,current,r.bid).candidate,target),
      'RECOVERY_READBACK_REQUEST','Target is not the exact deterministic alternate');
    for(const unit of [source,target]){
      for(const e of D.eventsOf(unit)){
        need(!events.has(e.eventId),'RECOVERY_READBACK_REQUEST','Repeated event');events.add(e.eventId);
      }
      if(unit.kind==='atomic-group'){
        need(!groups.has(unit.groupId),'RECOVERY_READBACK_REQUEST','Repeated group');groups.add(unit.groupId);
      }
    }
    expectedEnd+=D.eventsOf(target).length;
  }
  need(Number.isSafeInteger(expectedEnd)&&r.batch_key==='recovery-batch-v1:'+
    hash(canon(['sentlog-recovery-batch-v1',old,current,r.bid,r.plan_units])),
    'RECOVERY_READBACK_REQUEST','Request identity mismatch');
  return {expectedEnd,events,groups};
}
// Development-only supplied-evidence check; no network, local ACK or writes.
// An alternate ID or a successful reply alone cannot confirm a batch.
function inspectBatchReadback({request:r,oldScope:old,currentScope:current,reply,page}={}){
  const {expectedEnd,events,groups}=validateBatchRequest({request:r,oldScope:old,currentScope:current});
  const ack=reply?.ack;
  need(['committed','exact-retry'].includes(reply?.status)&&ack?.startSeq===r.pinned_head+1&&
    ack.endSeq===expectedEnd&&Array.isArray(ack.receipts)&&ack.receipts.length===r.plan_units.length,
    'RECOVERY_READBACK_ACK','Receipt range or count mismatch');
  need(same(page,current)&&Number.isSafeInteger(page.headSeq)&&page.headSeq>=expectedEnd&&
    Array.isArray(page.events)&&page.events.length<=100&&typeof page.hasMore==='boolean',
    'RECOVERY_READBACK_HISTORY','Readback scope, head or page invalid');
  const rows=page.events;let cursor=rows[0]?.seq-1,index=0,total=0;
  need(Number.isSafeInteger(cursor)&&cursor>=0&&cursor<=r.pinned_head,
    'RECOVERY_READBACK_HISTORY','Readback begins after required sequence');
  for(const row of rows){
    const grouped=own(row,'group'),entry=grouped?row.group:row.event;
    D.validateOutboxEntry(entry);
    const end=grouped?row.endSeq:row.seq;
    total+=bytes(canon(row));
    need(total<=64*1024*1024&&row.seq===cursor+1&&entry.projectId===current.projectId&&end<=page.headSeq&&
      (grouped?(entry.kind==='atomic-group'&&!own(row,'event')&&end===row.seq+entry.events.length-1):
        (entry.kind!=='atomic-group'&&!own(row,'endSeq')&&!own(row,'groupId'))),
      'RECOVERY_READBACK_HISTORY','Incomplete or malformed history');
    if(row.seq>r.pinned_head&&row.seq<=expectedEnd){
      const target=r.plan_units[index]?.target,unitAck=ack.receipts[index];
      need(target&&end<=expectedEnd&&C.equal(entry,target)&&unitAck?.duplicate===false&&
        (grouped?(unitAck.startSeq===row.seq&&unitAck.endSeq===end):unitAck.seq===row.seq),
        'RECOVERY_READBACK_MISMATCH','Receipt or immutable target differs from request');index++;
    }else{
      need(end<=r.pinned_head||row.seq>expectedEnd,'RECOVERY_READBACK_HISTORY','Boundary splits atomic group');
      need(!D.eventsOf(entry).some(e=>events.has(e.eventId))&&(!grouped||!groups.has(entry.groupId)),
        'RECOVERY_READBACK_MISMATCH','Source or alternate observed outside expected batch');
    }
    cursor=end;
  }
  need(index===r.plan_units.length&&cursor>=expectedEnd&&page.hasMore===(cursor<page.headSeq),
    'RECOVERY_READBACK_HISTORY','Complete batch readback not supplied');
  return {kind:'isolated-batch-readback-v1',requestSha256:hash(canon(r)),replySha256:hash(canon(reply)),
    historySha256:hash(canon(rows)),startSeq:ack.startSeq,endSeq:ack.endSeq,matchedUnits:index,
    exactReadbackObserved:true,authenticatedTransportVerified:false,readyForReplay:false,ackAuthorized:false};
}
module.exports={inspectPending,inspectReplayDraft,inspectBatchDraft,validateBatchRequest,inspectBatchReadback};
