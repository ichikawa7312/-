'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash,webcrypto}=require('node:crypto');
globalThis.crypto||=webcrypto;
const {IDBFactory}=require('fake-indexeddb');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const S=require('../sentlog/delta-sync-recovery-session.js');
const {inspectBatchedRecovery,runRecoveryBatches}=require('../tools/iphone-scope-recovery-batches.cjs');
const OWNER='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',PID='11111111-1111-4111-8111-111111111111';
const OLD='aaaaaaaa-0000-4000-8000-000000000001',CURRENT='aaaaaaaa-0000-4000-8000-000000000072';
const BID='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const scope={ownerId:OWNER,projectId:PID,deviceId:CURRENT},oldScope={...scope,deviceId:OLD};
const clone=v=>structuredClone(v),canon=v=>JSON.stringify(C.canonical(v));
const hash=v=>createHash('sha256').update(v).digest('hex'),digest=v=>hash(canon(v));
const base={schema:1,baselineId:BID,ownerId:OWNER,projectId:PID,snapshotRevision:1,cursor:0,
  recordCount:0,importedCount:0,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),
  clientProjectId:'local-project',drawingIds:['drawing'],metadataCount:1,metadataManifestSha256:'c'.repeat(64),
  hashFormat:'postgres-jsonb-text-sha256-v1',state:'active',deltaEnabled:true,deviceMigrationVerified:false,assetDeliveryVerified:false};
function event(n,memo=''){
  const record=C.upgrade({id:'record-'+n,memo,photos:[]});
  return D.diffRecord(null,record,{eventId:'old-event-'+n,projectId:PID,drawingId:'drawing',deviceId:OLD});
}
const group=(n,events)=>({schema:1,kind:'atomic-group',groupId:'old-group-'+n,projectId:PID,deviceId:OLD,events});
function state(units,ownScope=oldScope){
  const records={};
  for(const unit of units)for(const e of D.eventsOf(unit)){
    const k=D.keyOf(e.drawingId,e.recordId);records[k]=D.combine(records[k]??null,e);
  }
  return {version:2,scope:clone(ownScope),cursor:0,records,outbox:clone(units),blockedOutbox:[]};
}
function harness(units,{accepted=[],target=state([],scope),old=state(units)}={}){
  let head=0,scopeNow=clone(scope),listHook=null,receiptHook=null,sendHook=null,baseline=clone(base),session=null;
  const rows=[],receipts=new Map(),sends=[],lookups=[];
  function append(unit){
    const seq=head+1;head+=D.eventsOf(unit).length;
    rows.push(unit.kind==='atomic-group'?{seq,endSeq:head,group:clone(unit)}:{seq,event:clone(unit)});
  }
  for(const unit of accepted)append(unit);
  function accept(request){
    const id=digest(request);if(receipts.has(id))return clone(receipts.get(id));
    assert.equal(request.pinned_head,head);
    const ack={startSeq:head+1,endSeq:head,receipts:[]};
    for(const {target:unit} of request.plan_units){
      const seq=head+1;append(unit);
      const eventAck=(e,seq)=>({seq,eventId:e.eventId,projectId:e.projectId,deviceId:e.deviceId,drawingId:e.drawingId,recordId:e.recordId});
      ack.receipts.push(unit.kind==='atomic-group'?{schema:1,projectId:PID,deviceId:CURRENT,groupId:unit.groupId,
        startSeq:seq,endSeq:head,events:unit.events.map((e,i)=>eventAck(e,seq+i)),duplicate:false}:
        {...eventAck(unit,seq),duplicate:false});
    }
    ack.endSeq=head;const reply={status:'exact-retry',ack};receipts.set(id,clone(reply));return reply;
  }
  const transport={getScope:()=>clone(scopeNow),
    inspect:async()=>({...scopeNow,enabled:true,headSeq:head,baseline:clone(baseline)}),
    list:async(project,after,limit)=>{
      assert.equal(project,PID);assert.ok(Number.isSafeInteger(limit)&&limit>0&&limit<=100);
      const selected=rows.filter(row=>row.seq>after).slice(0,Math.min(17,limit)).map(clone);
      listHook?.(selected);const end=selected.at(-1)?.endSeq||selected.at(-1)?.seq||after;
      Object.defineProperties(selected,{headSeq:{value:head},hasMore:{value:end<head}});return selected;
    },
    lookupRecoveryReceipt:async request=>{
      lookups.push(clone(request));const override=await receiptHook?.(request);if(override!==undefined)return override;
      return clone(receipts.get(digest(request))||(head>request.pinned_head?
        {status:'not-accepted',reason:'stale-head',batchKey:request.batch_key,pinnedHead:request.pinned_head,head}:{status:'unknown'}));
    },
    recoverBatch:async request=>{
      sends.push(clone(request));
      assert.ok(session,'Only the durable coordinator may send in this fixture');
      const saved=await session.read(digest(request));
      assert.equal(saved.state,'uncertain');assert.deepEqual(saved.request,request);
      const override=await sendHook?.(request);if(override!==undefined)return override;
      return {...accept(request),status:'committed'};
    }};
  const inspect=({verifiedBatches=[],signal}={})=>inspectBatchedRecovery({oldState:old,scope,baselineId:BID,targetState:target,
    transport,currentScope:()=>scopeNow,verifiedBatches,signal});
  const protectedInspect=async options=>{
    const disk=await inspect(options);
    return {disk,batchEvidence:{draft:disk.batchDraft,observationSha256:digest(['protected-synthetic-observation',disk])}};
  };
  const create=()=>{session=S.createSession({indexedDB:new IDBFactory(),scope,currentScope:()=>scopeNow,
    authGeneration:()=>1,transport});return session;};
  const verified=(request,report)=>{
    const receipt=accept(request),id=digest(request);
    return {id,scope:clone(scope),request:clone(request),requestSha256:id,baselineSha256:report.baselineSha256,
      state:'verified',receipt,proof:{kind:'authenticated-recovery-history-v1',requestSha256:id}};
  };
  return {old,target,rows,receipts,transport,sends,lookups,inspect,protectedInspect,create,verified,accept,append,
    get head(){return head;},onList:fn=>{listHook=fn;},onLookup:fn=>{receiptHook=fn;},onSend:fn=>{sendHook=fn;},
    changeScope:()=>{scopeNow={...scopeNow,deviceId:OLD};},changeBaseline:()=>{baseline.snapshotSha256='e'.repeat(64);}};
}
const rejects=(promise,code)=>assert.rejects(promise,error=>error.code===code);

test('65 source units cross the 64-unit boundary intact, then authenticate complete target history',async()=>{
  const units=[...Array.from({length:63},(_,i)=>event(i)),group('boundary',[event('g0'),event('g1')]),event('tail')];
  const h=harness(units),before=clone(h.old),targetBefore=clone(h.target);
  const first=await h.inspect();
  assert.equal(first.batchDraft.request.plan_units.length,64);
  assert.deepEqual(first.batchDraft.request.plan_units.at(-1).source,units[63]);
  assert.equal(first.batching.remainingUnits,65);assert.equal(first.batching.remainingBatches,2);
  assert.equal(first.materializedTarget,null);assert.equal(first.batching.allSourceHistoryVerified,false);
  for(const pair of first.batchDraft.request.plan_units)for(const [i,e] of D.eventsOf(pair.target).entries()){
    assert.deepEqual({...e,eventId:D.eventsOf(pair.source)[i].eventId,deviceId:OLD},D.eventsOf(pair.source)[i]);
  }
  const verified=[h.verified(first.batchDraft.request,first)];
  const second=await h.inspect({verifiedBatches:verified});
  assert.equal(second.batching.sourceAcceptedUnits,64);assert.equal(second.batching.remainingUnits,1);
  assert.equal(second.batchDraft.request.pinned_head,65);assert.equal(second.batchDraft.request.plan_units.length,1);
  assert.deepEqual(second.batchDraft.request.plan_units[0].source,units[64]);
  verified.push(h.verified(second.batchDraft.request,second));
  const final=await h.inspect({verifiedBatches:verified});
  assert.equal(final.batchDraft.request,null);assert.equal(final.batching.allSourceHistoryVerified,true);
  assert.equal(final.batching.sourceAcceptedUnits,65);assert.equal(final.batching.remainingUnits,0);
  assert.equal(final.materializedTarget.cursor,66);assert.deepEqual(final.materializedTarget.records,h.old.records);
  assert.deepEqual(final.materializedTarget.outbox,[]);assert.deepEqual(final.baseline,base);
  let chain=hash('sentlog-accepted-v1:'+BID);
  for(const row of h.rows)chain=hash(chain+'\n'+canon(row));
  assert.deepEqual(final.acceptedProof,{schema:1,baselineId:BID,headSeq:66,eventCount:66,eventsSha256:chain});
  assert.equal(final.historySha256,hash(h.rows.map(row=>canon(row)+'\n').join('')));
  assert.equal(final.batching.sourceAckAuthorized,false);assert.equal(final.readyForReplay,false);
  assert.deepEqual(h.old,before);assert.deepEqual(h.target,targetBefore);assert.equal(h.sends.length,0);
});

test('payload bytes partition below 4 MiB without splitting a group or changing source revisions',async()=>{
  const units=[...Array.from({length:8},(_,i)=>event('large'+i,'x'.repeat(50000))),
    group('large',Array.from({length:8},(_,i)=>event('group'+i,'y'.repeat(50000))))];
  const h=harness(units),report=await h.inspect(),request=report.batchDraft.request;
  assert.ok(request);assert.equal(request.plan_units.length,8);assert.equal(report.batching.remainingBatches,2);
  assert.ok(Buffer.byteLength(canon(request.plan_units))<=4*1024*1024);
  const accepted=h.verified(request,report),next=await h.inspect({verifiedBatches:[accepted]});
  assert.equal(next.batchDraft.request.plan_units.length,1);
  assert.deepEqual(next.batchDraft.request.plan_units[0].source,units[8]);
  assert.equal(next.batchDraft.request.plan_units[0].target.events.length,8);
  assert.ok(Buffer.byteLength(canon(next.batchDraft.request.plan_units))<=4*1024*1024);
});

test('unverified, missing, changed or independently accepted recovery mappings cannot remove source units',async()=>{
  const h=harness([event(1)]),before=clone(h.old),first=await h.inspect(),verified=h.verified(first.batchDraft.request,first);
  h.onLookup(()=>({status:'unknown'}));
  await rejects(h.inspect({verifiedBatches:[verified]}),'RECOVERY_BATCH_RECEIPT');h.onLookup(null);
  h.onList(page=>{if(page.length)page[0].event.deviceId=OLD;});
  await rejects(h.inspect({verifiedBatches:[verified]}),'RECOVERY_BATCH_HISTORY');h.onList(null);
  const wrong=clone(verified);wrong.request.pinned_head++;
  await rejects(h.inspect({verifiedBatches:[wrong]}),'RECOVERY_BATCH_RECEIPT');
  h.append(h.old.outbox[0]);
  await rejects(h.inspect({verifiedBatches:[verified]}),'RECOVERY_BATCH_HISTORY');
  assert.deepEqual(h.old,before);assert.equal(h.sends.length,0);
});

test('history-only originals converge, while existing-record creates and blocked source retain all work',async()=>{
  const a=event(1),h=harness([a],{accepted:[a]}),original=await h.inspect();
  assert.equal(original.batching.acceptedOriginalUnits,1);assert.equal(original.batching.allSourceHistoryVerified,true);
  assert.deepEqual(original.materializedTarget.records,h.old.records);
  const target=state([a],scope);target.outbox=[];
  const occupied=await harness([a],{target}).inspect();
  assert.equal(occupied.batchDraft.request,null);assert.equal(occupied.targetProjection.reason,'source-create-already-exists');
  assert.equal(occupied.batching.remainingUnits,1);assert.equal(occupied.materializedTarget,null);
  const blocked=state([a]);blocked.outbox=[];blocked.blockedOutbox=[{event:a,reason:{message:'review'}}];
  const held=await harness([],{old:blocked}).inspect();
  assert.equal(held.batchDraft.request,null);assert.equal(held.batching.remainingUnits,1);
  assert.equal(held.batching.remainingBatches,null);assert.equal(held.batching.allSourceHistoryVerified,false);
});

test('late source, target, baseline and current-scope changes fail closed',async()=>{
  for(const mutate of [h=>{h.old.outbox.push(event('late'));},h=>{h.target.records[D.keyOf('drawing','late')]=C.upgrade({id:'late'});}]){
    const h=harness([event(1)],{accepted:[event('remote')]});h.onList(()=>mutate(h));
    await rejects(h.inspect(),'RECOVERY_LOCAL_CHANGED');
  }
  const changedBase=harness([event(1)],{accepted:[event('remote')]});changedBase.onList(()=>changedBase.changeBaseline());
  await rejects(changedBase.inspect(),'RECOVERY_HEAD_CHANGED');
  const changedScope=harness([event(1)],{accepted:[event('remote')]});changedScope.onList(()=>changedScope.changeScope());
  await rejects(changedScope.inspect(),'RECOVERY_SCOPE_CHANGED');
});

test('coordinator durably freezes two real session rows before sending, verifies each and keeps source intact',async()=>{
  const h=harness(Array.from({length:65},(_,i)=>event(i))),before=clone(h.old),s=h.create();
  try{
    const result=await runRecoveryBatches({inspect:h.protectedInspect,session:s});
    assert.equal(result.state,'server-history-verified');assert.equal(result.committedBatches,2);
    assert.deepEqual(h.sends.map(r=>[r.pinned_head,r.plan_units.length]),[[0,64],[64,1]]);
    const rows=await s.list();assert.equal(rows.length,2);assert.ok(rows.every(r=>r.state==='verified'));
    assert.deepEqual(h.old,before);assert.equal(result.sourceAckAuthorized,false);
    assert.equal(result.evidence.disk.materializedTarget.cursor,65);
  }finally{s.close();}
});

test('unknown first delivery stops before another inspection or replacement and later resumes exact bytes',async()=>{
  const h=harness(Array.from({length:65},(_,i)=>event(i))),s=h.create();let scans=0;
  const inspect=async options=>{scans++;return h.protectedInspect(options);};
  try{
    h.onSend(()=>{throw Object.assign(Error('offline'),{code:'OFFLINE'});});
    await rejects(runRecoveryBatches({inspect,session:s}),'OFFLINE');
    assert.equal(scans,1);const frozen=await s.current();assert.equal(frozen.state,'uncertain');
    assert.equal((await s.list()).length,1);assert.equal(h.sends.length,1);
    h.onSend(null);
    const result=await runRecoveryBatches({inspect,session:s});
    assert.equal(result.state,'server-history-verified');assert.deepEqual(h.sends[0],h.sends[1]);
    assert.equal(h.sends[2].pinned_head,64);assert.equal((await s.read(frozen.id)).state,'verified');
    assert.equal((await s.list()).length,2);
  }finally{s.close();}
});

test('stale before first send retains rejected request, then freezes a new pinned head without changing batch identity',async()=>{
  const h=harness([event(1)]),s=h.create();let once=false;
  const inspect=async options=>{
    const evidence=await h.protectedInspect(options);
    if(!once){once=true;h.append(event('remote'));}
    return evidence;
  };
  try{
    const result=await runRecoveryBatches({inspect,session:s});
    assert.equal(result.state,'server-history-verified');assert.equal(h.sends.length,1);
    const rows=await s.list(),rejected=rows.find(r=>r.state==='not-accepted'),accepted=rows.find(r=>r.state==='verified');
    assert.equal(rows.length,2);assert.equal(rejected.pinnedHead,0);assert.equal(accepted.pinnedHead,1);
    assert.equal(rejected.batchKey,accepted.batchKey);assert.notEqual(rejected.id,accepted.id);
    assert.equal(h.old.outbox.length,1);
  }finally{s.close();}
});
