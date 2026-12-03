/* Bounded recovery planning for an unchanged historical replica.
 * Completed batches are excluded only after authenticated exact receipt and
 * pinned-history verification. The original outbox, records and WAL stay intact.
 * No registration, store, claim, file, local ACK or server write is performed here.
 */
'use strict';
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {inspectPending,validateBatchRequest}=require('./iphone-scope-recovery-plan.cjs');
const {createHash}=require('node:crypto');
const fields=['ownerId','projectId','deviceId'];
const canon=x=>JSON.stringify(C.canonical(x));
const hash=x=>createHash('sha256').update(x).digest('hex');
const bytes=x=>Buffer.byteLength(canon(x),'utf8');
const clone=x=>JSON.parse(JSON.stringify(x));
const same=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const key=u=>JSON.stringify([u.kind==='atomic-group'?'group':'event',u.groupId||u.eventId]);
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
function fingerprint(state,scope){
  D.validateState(state,scope,true);
  const queue=[...state.outbox.map(event=>({event,blocked:false})),
    ...(state.blockedOutbox||[]).map(({event,reason})=>({event,reason,blocked:true}))];
  need(queue.length<=10000&&bytes(queue)<=8*1024*1024,'RECOVERY_LIMIT','Pending metadata exceeds inspection budget');
  const h=createHash('sha256'),records=createHash('sha256');h.update(canon([state.scope,state.cursor,queue])+'\n');
  const keys=Object.keys(state.records).sort();let size=0;
  need(keys.length<=200000,'RECOVERY_LIMIT','Too many local records');
  for(const k of keys){const line=canon([k,state.records[k]])+'\n';size+=Buffer.byteLength(line);
    need(size<=64*1024*1024,'RECOVERY_LIMIT','Local records exceed inspection budget');h.update(line);records.update(line);}
  return {sha256:h.digest('hex'),queueSha256:hash(canon(queue)),recordsSha256:records.digest('hex'),queue};
}
function partition(plan){
  const chunks=[];let chunk=[],size=2;
  for(const pair of plan){
    const n=bytes(pair);
    need(D.eventsOf(pair.source).length<=500&&bytes(pair.source)<=2*1024*1024&&
      bytes(pair.target)<=2*1024*1024&&n+2<=4*1024*1024,
      'RECOVERY_BATCH_UNIT_LIMIT','An atomic unit exceeds the recovery request limit');
    if(chunk.length&&(chunk.length===64||size+1+n>4*1024*1024)){
      chunks.push(chunk);chunk=[];size=2;
    }
    size+=(chunk.length?1:0)+n;chunk.push(pair);
  }
  if(chunk.length)chunks.push(chunk);return chunks;
}
function requestFor(plan,old,current,baselineId,head){
  const request={pid:current.projectId,old_did:old.deviceId,new_did:current.deviceId,bid:baselineId,
    pinned_head:head,batch_key:'recovery-batch-v1:'+hash(canon(['sentlog-recovery-batch-v1',old,current,baselineId,plan])),
    plan_units:plan};
  validateBatchRequest({request,oldScope:old,currentScope:current});return request;
}

async function inspectBatchedRecovery({oldState,scope,baselineId,targetState,transport,currentScope,
  verifiedBatches=[],signal}={}){
  const old={...oldState?.scope},current={...scope};
  need(same(current,currentScope?.())&&same(current,transport?.getScope?.())&&
    old.ownerId===current.ownerId&&old.projectId===current.projectId&&old.deviceId!==current.deviceId&&
    typeof transport?.lookupRecoveryReceipt==='function'&&Array.isArray(verifiedBatches)&&verifiedBatches.length<=10000,
    'RECOVERY_BATCH_CONFIG','Authenticated receipt lookup and the current scope are required');
  const check=()=>need(!signal?.aborted&&same(current,currentScope())&&same(current,transport.getScope()),
    'RECOVERY_SCOPE_CHANGED','Recovery scope changed');
  check();const sourceBefore=fingerprint(oldState,old);
  need(targetState,'RECOVERY_BATCH_TARGET_REQUIRED','A target with verified baseline provenance is required');
  const targetBefore=fingerprint(targetState,current);
  need(!targetState.outbox.length&&!(targetState.blockedOutbox||[]).length,
    'RECOVERY_BATCH_TARGET_PENDING','Current-registration work must be retained and reconciled before recovery');
  const original=new Map(sourceBefore.queue.map(x=>[key(x.event),x]));
  const recovered=new Map(),positions=new Map(),sourceIds=new Set(),sourceGroups=new Set(),targetIds=new Set(),targetGroups=new Set();
  const baselineHashes=new Set();let mappedUnits=0;
  for(const row of verifiedBatches){
    check();const r=row?.request;
    need(r&&row?.state==='verified'&&same(row.scope,current)&&hex(row.requestSha256)&&row.id===row.requestSha256&&
      row.requestSha256===hash(canon(r))&&hex(row.baselineSha256)&&r.bid===baselineId&&
      row.proof?.kind==='authenticated-recovery-history-v1'&&row.proof.requestSha256===row.requestSha256,
      'RECOVERY_BATCH_RECEIPT','A completed batch lacks its exact retained request proof');
    const {expectedEnd}=validateBatchRequest({request:r,oldScope:old,currentScope:current});
    need(expectedEnd<=200000,'RECOVERY_LIMIT','Completed recovery exceeds the pinned history budget');
    const reply=await transport.lookupRecoveryReceipt(clone(r),{signal});check();
    need(reply?.status==='exact-retry'&&C.equal(reply.ack,row.receipt?.ack)&&
      reply.ack?.startSeq===r.pinned_head+1&&reply.ack.endSeq===expectedEnd&&
      Array.isArray(reply.ack.receipts)&&reply.ack.receipts.length===r.plan_units.length,
      'RECOVERY_BATCH_RECEIPT','The server did not confirm the exact completed batch');
    baselineHashes.add(row.baselineSha256);let seq=r.pinned_head+1;
    r.plan_units.forEach((pair,index)=>{
      const k=key(pair.source),found=original.get(k),n=D.eventsOf(pair.target).length,end=seq+n-1;
      need(found&&!found.blocked&&C.equal(found.event,pair.source)&&!recovered.has(k),
        'RECOVERY_BATCH_SOURCE','A completed batch does not match one unique retained source unit');
      const ack=reply.ack.receipts[index],grouped=pair.target.kind==='atomic-group';
      need(ack?.duplicate===false&&(grouped?ack.startSeq===seq&&ack.endSeq===end:ack.seq===seq),
        'RECOVERY_BATCH_RECEIPT','The completed unit receipt range is invalid');
      const mapping={source:pair.source,target:pair.target,seq,end,batchId:row.id,seen:false};
      recovered.set(k,mapping);
      for(let p=seq;p<=end;p++){need(!positions.has(p),'RECOVERY_BATCH_RECEIPT','Completed receipt ranges overlap');positions.set(p,mapping);}
      for(const e of D.eventsOf(pair.source)){need(!sourceIds.has(e.eventId),'RECOVERY_BATCH_SOURCE','Repeated recovered source');sourceIds.add(e.eventId);}
      for(const e of D.eventsOf(pair.target)){need(!targetIds.has(e.eventId),'RECOVERY_BATCH_SOURCE','Repeated recovered target');targetIds.add(e.eventId);}
      if(pair.source.kind==='atomic-group')sourceGroups.add(pair.source.groupId);
      if(grouped)targetGroups.add(pair.target.groupId);
      seq=end+1;mappedUnits++;
    });
  }
  // Only this in-memory view excludes confirmed units. The retained source
  // still includes every original unit and is fingerprinted again at the end.
  const shadow={...oldState,outbox:oldState.outbox.filter(u=>!recovered.has(key(u)))};
  const records=new Map(Object.entries(targetState.records));let work=0,eventCount=0,failure=null;
  const apply=(unit,covered,{proposed=false}={})=>{
    if(failure)return;
    for(const e of D.eventsOf(unit)){
      need(++eventCount<=200000,'RECOVERY_LIMIT','Target projection exceeds the event budget');
      const k=D.keyOf(e.drawingId,e.recordId),prior=records.get(k)??null;
      work+=bytes(prior)+bytes(e);need(work<=128*1024*1024,'RECOVERY_LIMIT','Target projection exceeds inspection budget');
      // SQL rejects a new create for an existing record. Client-side immutable
      // merge permissiveness must not be mistaken for server acceptance.
      if(proposed&&e.kind==='create'&&prior){failure='source-create-already-exists';return;}
      let next;try{next=D.combine(prior,e);}catch{failure='invalid-record-application';return;}
      if(covered){if(!prior||!C.equal(C.upgrade(prior).collab,next.collab)){failure='cursor-record-mismatch';return;}}
      else records.set(k,next);
    }
  };
  let baselineReceipt=null,acceptedChain=hash('sentlog-accepted-v1:'+baselineId),historyEvents=0;
  const scoped={getScope:()=>transport.getScope(),async inspect(o){
      const state=await transport.inspect(o);check();
      if(baselineReceipt===null)baselineReceipt=clone(state.baseline);
      return state;
    },
    async list(...args){
      const page=await transport.list(...args);check();
      need(Array.isArray(page)&&page.length<=100,'RECOVERY_BATCH_HISTORY','Invalid recovered history page');
      for(const row of page){
        const unit=row.group||row.event,end=row.group?row.endSeq:row.seq;
        D.validateOutboxEntry(unit);
        need(Number.isSafeInteger(row.seq)&&row.seq>=1&&Number.isSafeInteger(end)&&
          end===row.seq+D.eventsOf(unit).length-1&&end<=200000,
          'RECOVERY_BATCH_HISTORY','Invalid recovered history range');
        need(!D.eventsOf(unit).some(e=>sourceIds.has(e.eventId))&&
          !(unit.kind==='atomic-group'&&sourceGroups.has(unit.groupId)),
          'RECOVERY_BATCH_HISTORY','A recovered original also appears as an independent accepted unit');
        const expected=positions.get(row.seq);
        const touches=D.eventsOf(unit).some(e=>targetIds.has(e.eventId))||
          (unit.kind==='atomic-group'&&targetGroups.has(unit.groupId));
        let overlaps=false;for(let p=row.seq;p<=end;p++)if(positions.has(p)){overlaps=true;break;}
        if(expected||touches||overlaps){
          need(expected&&!expected.seen&&expected.seq===row.seq&&expected.end===end&&C.equal(expected.target,unit),
            'RECOVERY_BATCH_HISTORY','Completed recovery history differs from its exact retained request');
          expected.seen=true;
        }
        const normalized=row.group?{seq:row.seq,endSeq:end,group:unit}:{seq:row.seq,event:unit};
        acceptedChain=hash(acceptedChain+'\n'+canon(normalized));historyEvents+=D.eventsOf(unit).length;
        apply(unit,end<=targetState.cursor);
      }
      return page;
    }};
  const inspected=await inspectPending({oldState:shadow,scope:current,baselineId,transport:scoped,currentScope,signal,
    targetCursor:targetState.cursor,experimentalDraft:true,experimentalBatch:true});check();
  need([...recovered.values()].every(x=>x.seen)&&[...baselineHashes].every(x=>x===inspected.baselineSha256),
    'RECOVERY_BATCH_HISTORY','A completed batch is missing from the pinned baseline/history');
  const raw=inspected.replayDraft;
  let reason=raw.reviewRequired?'review-required':null;
  const proposals=new Map(raw.units.map(x=>[x.sourceSha256,x.candidate]));
  const plan=[];
  for(let i=0;i<shadow.outbox.length;i++){
    const source=shadow.outbox[i],target=proposals.get(hash(canon(source)));
    if(target)plan.push({source,target});
  }
  if(!reason)for(const {target} of plan)apply(target,false,{proposed:true});
  let checked=0;
  if(!reason&&!failure)for(const [k,source] of Object.entries(oldState.records)){
    const projected=records.get(k);
    if(!projected){failure='source-record-missing';break;}
    work+=bytes(projected)+bytes(source);need(work<=128*1024*1024,'RECOVERY_LIMIT','Target projection exceeds inspection budget');
    const joined=C.mergeRecords(projected,source);
    if(!joined.ok||!C.equal(joined.record.collab,C.upgrade(projected).collab)){failure='source-revision-missing-or-conflicting';break;}
    if(joined.conflicts.length){failure='source-projected-conflict';break;}
    checked++;
  }
  if(failure)reason='target-projection-unverified';
  let chunks=[];
  if(!reason){try{chunks=partition(plan);}catch(e){if(e.code!=='RECOVERY_BATCH_UNIT_LIMIT')throw e;reason='batch-limit';}}
  const request=!reason&&chunks.length?requestFor(chunks[0],old,current,baselineId,inspected.headSeq):null;
  const bySource=new Map(inspected.units.map(u=>[JSON.stringify([u.kind==='group'?'group':'event',u.id]),u]));
  const units=sourceBefore.queue.map(({event,blocked})=>{
    const mapped=recovered.get(key(event));
    return mapped?{kind:event.kind==='atomic-group'?'group':'solo',id:event.groupId||event.eventId,
      events:D.eventsOf(event).length,previouslyBlocked:blocked,state:'recovered-exact',
      startSeq:mapped.seq,endSeq:mapped.end,batchId:mapped.batchId}:bySource.get(key(event));
  });
  need(units.every(Boolean),'RECOVERY_BATCH_SOURCE','The source queue was not completely classified');
  const complete=!reason&&plan.length===0;
  need(historyEvents===inspected.headSeq,'RECOVERY_BATCH_HISTORY','Accepted history does not cover the pinned head');
  need(fingerprint(oldState,old).sha256===sourceBefore.sha256&&fingerprint(targetState,current).sha256===targetBefore.sha256,
    'RECOVERY_LOCAL_CHANGED','Source or target changed during bounded recovery planning');check();
  const {replayDraft:unused,...report}=inspected;
  const materializedTarget=complete?{...targetState,scope:{...current},cursor:inspected.headSeq,
    records:Object.fromEntries(records),outbox:[],blockedOutbox:[]}:null;
  return {...report,units,queueSha256:sourceBefore.queueSha256,
    counts:{...report.counts,acceptedRecovered:mappedUnits},
    batchDraft:{kind:'isolated-recovery-batch-v1',reason:reason||(!request?'nothing-to-replay':null),request,authorized:false},
    targetProjection:{kind:'isolated-target-projection-v1',state:reason?'review-required':complete?'matched-no-replay':'matched',
      reason:failure||reason,sourceRecordsChecked:checked,eventsExamined:eventCount,
      targetRecordsSha256:targetBefore.recordsSha256,writeAuthorized:false},
    batching:{kind:'bounded-recovery-batches-v1',sourceUnits:sourceBefore.queue.length,
      acceptedOriginalUnits:report.counts.acceptedExact,recoveredUnits:mappedUnits,
      sourceAcceptedUnits:report.counts.acceptedExact+mappedUnits,
      remainingUnits:sourceBefore.queue.length-report.counts.acceptedExact-mappedUnits,
      remainingBatches:reason?null:chunks.length,nextBatchUnits:request?.plan_units.length||0,
      allSourceHistoryVerified:complete,sourceSha256:sourceBefore.sha256,targetSha256:targetBefore.sha256,
      baselineSha256:report.baselineSha256,historySha256:report.historySha256,sourceAckAuthorized:false},
    materializedTarget,baseline:baselineReceipt,
    acceptedProof:{schema:1,baselineId,headSeq:inspected.headSeq,eventCount:historyEvents,eventsSha256:acceptedChain}};
}

// A small orchestration boundary for callers that already provide a protected
// evidence scan. Session.prepare durably freezes each exact request before any
// send. An uncertain result stops; only verified/not-accepted permits another.
async function runRecoveryBatches({inspect,session,signal,maxBatches=160}={}){
  need(typeof inspect==='function'&&session&&['current','list','read','prepare','resume'].every(k=>typeof session[k]==='function')&&
    Number.isSafeInteger(maxBatches)&&maxBatches>0&&maxBatches<=10000,'RECOVERY_BATCH_CONFIG','Invalid bounded recovery coordinator');
  let committed=0;
  for(let attempt=0;attempt<maxBatches;attempt++){
    need(!signal?.aborted,'RECOVERY_SCOPE_CHANGED','Recovery cancelled');
    const active=await session.current({signal});
    if(active&&!['verified','not-accepted'].includes(active.state)){
      const resumed=await session.resume(active.id,{signal});
      need(['verified','not-accepted'].includes(resumed.state),'RECOVERY_BATCH_PENDING','Previous request is not resolved');
    }
    const rows=await session.list({signal}),verifiedBatches=[];
    for(const row of rows)if(row.state==='verified')verifiedBatches.push(await session.read(row.id,{signal}));
    const evidence=await inspect({verifiedBatches,signal});
    const request=evidence?.batchEvidence?.draft?.request??evidence?.batchDraft?.request;
    const report=evidence?.disk??evidence;
    if(!request)return {state:report?.batching?.allSourceHistoryVerified?'server-history-verified':'blocked',
      evidence,committedBatches:committed,sourceAckAuthorized:false};
    const baselineSha256=report.baselineSha256,observationSha256=evidence?.batchEvidence?.observationSha256;
    need(hex(baselineSha256)&&hex(observationSha256),'RECOVERY_BATCH_EVIDENCE','Protected scan fingerprints are required');
    const frozen=await session.prepare(request,{baselineSha256,observationSha256,signal});
    const result=await session.resume(frozen.id,{signal});
    need(['verified','not-accepted'].includes(result.state),'RECOVERY_BATCH_PENDING','Current request is not resolved');
    if(result.state==='verified')committed++;
  }
  return {state:'paused-at-batch-budget',committedBatches:committed,sourceAckAuthorized:false};
}
module.exports={inspectBatchedRecovery,runRecoveryBatches};
