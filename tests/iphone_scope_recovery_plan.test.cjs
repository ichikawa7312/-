'use strict';
const assert=require('node:assert/strict');
const D=require('../sentlog/delta-sync-core.js');
const C=require('../sentlog/record-collaboration.js');
const {inspectPending,inspectReplayDraft,inspectBatchDraft}=require('../tools/iphone-scope-recovery-plan.cjs');
const old={ownerId:'owner',projectId:'project',deviceId:'previous'},current={...old,deviceId:'current'},baselineId='base';
const event=(id,deviceId=old.deviceId)=>D.diffRecord(null,C.upgrade({id:'record-'+id,memo:id,point:{x:1,y:2},photos:[]}),
  {eventId:id,projectId:old.projectId,drawingId:'drawing',deviceId});
const group=(id,events)=>({schema:1,kind:'atomic-group',groupId:id,projectId:old.projectId,deviceId:old.deviceId,events});
const solo=e=>({event:e});
const grouped=g=>({group:g});
const clone=x=>JSON.parse(JSON.stringify(x));
const local=(outbox,blockedOutbox=[])=>({version:2,scope:{...old},cursor:0,records:{},outbox,blockedOutbox});
function fixture(entries,state){
  let head=0,reads=0,scope={...current},beforeInspect=null,beforeList=null;
  const baseline={baselineId,state:'active',ownerId:scope.ownerId,projectId:scope.projectId,deltaEnabled:true,
    manifestSha256:'a'.repeat(64),metadataManifestSha256:'b'.repeat(64),snapshotSha256:'c'.repeat(64)};
  const rows=entries.map(row=>{const seq=head+1;head+=row.group?row.group.events.length:1;
    return row.group?{...row,seq,endSeq:head}:{...row,seq};});
  const transport={getScope:()=>scope,inspect:async()=>{reads++;beforeInspect?.(reads);return {...scope,enabled:true,headSeq:head,
    baseline:clone(baseline)};},
    list:async(project,after,limit)=>{assert.equal(project,current.projectId);assert.equal(limit,100);
      beforeList?.();const page=rows.filter(row=>row.seq>after).slice(0,1).map(clone);
      Object.defineProperties(page,{headSeq:{value:head},hasMore:{value:page.length>0&&(page[0].endSeq||page[0].seq)<head}});return page;},
    push(){throw Error('inspection must never push')},pushGroup(){throw Error('inspection must never push groups')}};
  return {state,transport,inspect:options=>inspectPending({oldState:state,scope:current,baselineId,transport,currentScope:()=>scope,...options}),
    draft:options=>inspectReplayDraft({oldState:state,scope:current,baselineId,transport,currentScope:()=>scope,...options}),
    batch:options=>inspectBatchDraft({oldState:state,scope:current,baselineId,transport,currentScope:()=>scope,...options}),
    changeHead:()=>head++,changeBaseline:()=>{baseline.manifestSha256='d'.repeat(64)},changeScope:()=>{scope={...scope,deviceId:'third'}},
    onInspect:fn=>{beforeInspect=fn},onList:fn=>{beforeList=fn}};
}
(async()=>{
  const a=event('a'),b=event('b'),c=event('c'),d=event('d'),e=event('e'),f=event('f'),g=event('g');
  const acceptedGroup=group('accepted-group',[b,c]),partialGroup=group('partial-group',[d,e]);
  const absentGroup=group('absent-group',[event('x'),event('y')]);
  const original=local([a,acceptedGroup,partialGroup,absentGroup,f],[{event:g,reason:{message:'review'}}]);
  const before=JSON.stringify(original);
  const h=fixture([solo(a),grouped(acceptedGroup),solo(d),solo(event('f','another')),solo(event('remote','another'))],original);
  const result=await h.inspect();
  assert.deepEqual(result.units.map(x=>x.state),['accepted-exact','accepted-exact','collision-or-partial','not-in-project-head','collision-or-partial','not-in-project-head']);
  assert.deepEqual(result.counts,{acceptedExact:2,absentFromProjectHead:2,collisionOrPartial:2,previouslyBlocked:1});
  assert.equal(result.units[1].startSeq,2);assert.equal(result.units[1].endSeq,3);
  assert.equal(result.units[5].previouslyBlocked,true);
  for(const key of ['walVerified','originalFilesVerified','deviceOwnershipVerified','readyForReplay'])assert.equal(result[key],false);
  for(const key of ['queueSha256','recordSha256','baselineSha256','historySha256'])assert.match(result[key],/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(original),before);
  assert.equal((await h.inspect()).queueSha256,result.queueSha256);
  console.log('PASS exact solo/group receipts, partial group, other-device collision, absent and blocked units; old queue untouched');

  const wrongGroup=group('accepted-group',[event('z')]);
  const changed=fixture([grouped(wrongGroup)],local([acceptedGroup]));
  assert.equal((await changed.inspect()).units[0].state,'collision-or-partial');
  const inGroup=fixture([grouped(group('other-group',[a]))],local([a]));
  assert.equal((await inGroup.inspect()).units[0].state,'collision-or-partial');
  console.log('PASS reused group ID and solo-to-group mismatch cannot be acknowledged');

  const moved=fixture([solo(a)],local([a]));
  moved.onList(()=>moved.changeHead());
  await assert.rejects(moved.inspect(),{code:'RECOVERY_HEAD_CHANGED'});
  const switched=fixture([solo(a)],local([a]));
  switched.onList(()=>switched.changeScope());
  await assert.rejects(switched.inspect(),{code:'RECOVERY_SCOPE_CHANGED'});
  const late=fixture([solo(a)],local([a]));
  late.onInspect(n=>{if(n===2)late.changeHead()});
  await assert.rejects(late.inspect(),{code:'RECOVERY_HEAD_CHANGED'});
  const baselineMoved=fixture([solo(a)],local([a]));
  baselineMoved.onInspect(n=>{if(n===2)baselineMoved.changeBaseline()});
  await assert.rejects(baselineMoved.inspect(),{code:'RECOVERY_HEAD_CHANGED'});
  const recordChanged=fixture([solo(a)],local([a]));
  recordChanged.onList(()=>{recordChanged.state.records[D.keyOf(a.drawingId,a.recordId)]=clone(a.record)});
  await assert.rejects(recordChanged.inspect(),{code:'RECOVERY_LOCAL_CHANGED'});
  const duplicate=fixture([solo(a),solo(a)],local([a]));
  await assert.rejects(duplicate.inspect(),{code:'RECOVERY_DUPLICATE_RECEIPT'});
  const duplicateGroup=fixture([grouped(group('same',[a])),grouped(group('same',[b]))],local([a]));
  await assert.rejects(duplicateGroup.inspect(),{code:'RECOVERY_DUPLICATE_RECEIPT'});
  const edited=fixture([solo(a)],local([a]));
  edited.onList(()=>edited.state.outbox.push(b));
  await assert.rejects(edited.inspect(),{code:'RECOVERY_LOCAL_CHANGED'});
  assert.deepEqual(edited.state.outbox,[a,b]);
  const splitHistory=[solo(a),grouped(acceptedGroup),solo(d)];
  for(const cursor of [0,1,3,4]){
    const state={...local([a]),cursor};
    const ok=await fixture(splitHistory,state).inspect({targetCursor:cursor});
    assert.equal(ok.readyForReplay,false);
  }
  const splitSource={...local([a]),cursor:2},splitBefore=clone(splitSource);
  await assert.rejects(fixture(splitHistory,splitSource).inspect(),{code:'RECOVERY_CURSOR_PARTIAL'});
  assert.deepEqual(splitSource,splitBefore);
  await assert.rejects(fixture(splitHistory,local([a])).draft({targetCursor:2}),{code:'RECOVERY_EVIDENCE_TARGET_CURSOR_PARTIAL'});
  for(const targetCursor of [-1,1.5,5])await assert.rejects(fixture(splitHistory,local([a])).inspect({targetCursor}),{code:'RECOVERY_EVIDENCE_TARGET_HEAD'});
  console.log('PASS source and target cursors must end at complete atomic receipts; no partial group replay draft');
  const noBaseline=fixture([],local([a]));
  await assert.rejects(noBaseline.inspect({baselineId:'wrong'}),{code:'RECOVERY_BASELINE'});
  const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(noBaseline.inspect({signal:cancelled.signal}),{code:'RECOVERY_SCOPE_CHANGED'});
  const foreign=fixture([solo({...a,projectId:'foreign'})],local([a]));
  await assert.rejects(foreign.inspect(),{code:'RECOVERY_SCOPE'});
  const gap=fixture([solo(a)],local([a]));
  const list=gap.transport.list;
  gap.transport.list=async(...args)=>{const page=await list(...args);page[0].seq=2;return page;};
  await assert.rejects(gap.inspect(),{code:'RECOVERY_SEQUENCE'});
  console.log('PASS changed head, baseline manifest, scope, records, pending queue, duplicate receipts, abort, foreign project and sequence gap fail closed');
  const draftGroup=group('draft-group',[b,c]),draftSource=local([a,draftGroup,d]);
  const untouched=clone(draftSource),draftFixture=fixture([solo(a)],draftSource);
  const report=await draftFixture.draft(),draft=report.replayDraft;
  assert.equal(draft.reviewRequired,false);assert.equal(draft.authorized,false);
  assert.equal(draft.sourceAbsenceOwnerWideVerified,false);assert.equal(draft.serverAtomicMigrationVerified,false);
  assert.equal(report.readyForReplay,false);assert.equal(draft.units.length,2);
  assert.deepEqual(draft.units.map(x=>x.sourceEventIds),[['b','c'],['d']]);
  assert.equal(draft.units[0].sourceGroupId,'draft-group');assert.equal(draft.units[1].sourceGroupId,null);
  const candidate=draft.units[0].candidate;
  assert.equal(candidate.deviceId,current.deviceId);assert.notEqual(candidate.groupId,draftGroup.groupId);
  assert.equal(candidate.events.length,2);
  candidate.events.forEach((e,i)=>{
    assert.notEqual(e.eventId,draftGroup.events[i].eventId);
    assert.deepEqual({...e,eventId:draftGroup.events[i].eventId,deviceId:old.deviceId},draftGroup.events[i]);
  });
  assert.deepEqual({...draft.units[1].candidate,eventId:d.eventId,deviceId:old.deviceId},d);
  assert.deepEqual(draftSource,untouched);
  assert.deepEqual((await draftFixture.draft()).replayDraft,draft);
  // A new server head must not generate different retry identifiers.
  assert.deepEqual((await fixture([solo(a),solo(event('other','another'))],draftSource).draft()).replayDraft,draft);
  // Never infer a successful migration merely because an alternate ID is visible.
  const retry=await fixture([solo(a),grouped(candidate)],draftSource).draft();
  assert.equal(retry.replayDraft.reviewRequired,true);assert.deepEqual(retry.replayDraft.units,[]);
  assert.deepEqual(retry.replayDraft.observedAlternateUnits,['draft-group']);
  const partialAlternate=await fixture([solo(candidate.events[0])],draftSource).draft();
  assert.equal(partialAlternate.replayDraft.reviewRequired,true);assert.deepEqual(partialAlternate.replayDraft.units,[]);
  const oldSent=await fixture([solo(a),grouped(draftGroup)],draftSource).draft();
  assert.deepEqual(oldSent.replayDraft.units.map(x=>x.sourceEventIds),[['d']]);
  const conflict=await h.draft();assert.equal(conflict.replayDraft.reviewRequired,true);assert.deepEqual(conflict.replayDraft.units,[]);
  const blocked=await fixture([],local([a],[{event:b,reason:{message:'review'}}])).draft();
  assert.equal(blocked.replayDraft.reviewRequired,true);assert.deepEqual(blocked.replayDraft.units,[]);
  console.log('PASS isolated replay drafts preserve complete atomic groups and immutable revisions; retry IDs are stable, observed alternatives and unresolved dependencies block all drafts');
  const batchReport=await draftFixture.batch(),batch=batchReport.batchDraft;
  assert.equal(batch.authorized,false);assert.equal(batchReport.readyForReplay,false);
  assert.equal(batch.reason,null);
  assert.deepEqual(batch.request.plan_units.map(x=>x.source),[draftGroup,d]);
  assert.deepEqual(batch.request.plan_units.map(x=>x.target),draft.units.map(x=>x.candidate));
  assert.deepEqual([batch.request.pid,batch.request.old_did,batch.request.new_did,batch.request.bid],
    [old.projectId,old.deviceId,current.deviceId,baselineId]);
  assert.match(batch.request.batch_key,/^recovery-batch-v1:[0-9a-f]{64}$/);
  const newer=(await fixture([solo(a),solo(event('unrelated','another'))],draftSource).batch()).batchDraft;
  assert.equal(newer.request.pinned_head,2);assert.equal(batch.request.pinned_head,1);
  assert.equal(newer.request.batch_key,batch.request.batch_key);
  assert.deepEqual(newer.request.plan_units,batch.request.plan_units);
  const reordered=(await fixture([solo(a)],local([a,d,draftGroup])).batch()).batchDraft;
  assert.notEqual(reordered.request.batch_key,batch.request.batch_key);
  for(const bad of [h,fixture([solo(candidate.events[0])],draftSource),fixture([],local([a],[{event:b,reason:{message:'review'}}]))]){
    const rejected=(await bad.batch()).batchDraft;
    assert.equal(rejected.reason,'review-required');assert.equal(rejected.request,null);
  }
  const empty=(await fixture([solo(a)],local([a])).batch()).batchDraft;
  assert.equal(empty.reason,'nothing-to-replay');assert.equal(empty.request,null);
  const max=Array.from({length:64},(_,i)=>event('batch-'+i));
  assert.equal((await fixture([],local(max)).batch()).batchDraft.request.plan_units.length,64);
  const over=local([...max,event('batch-extra')]),overBefore=clone(over);
  const oversized=(await fixture([],over).batch()).batchDraft;
  assert.equal(oversized.reason,'batch-limit');assert.equal(oversized.request,null);
  assert.deepEqual(over,overBefore);assert.deepEqual(draftSource,untouched);
  assert.equal((await draftFixture.inspect()).batchDraft,undefined);
  console.log('PASS isolated ordered SQL batch request, stable retry key across head changes, conflict and size withholding without splitting or writes');
  // Receipt-only recovery still needs target convergence.
  const acceptedSource={...local([a]),records:{[D.keyOf(a.drawingId,a.recordId)]:D.combine(null,a)}};
  const idleTarget={version:2,scope:{...current},cursor:0,records:{},outbox:[]};
  const matchingBefore=clone(acceptedSource),targetBefore=clone(idleTarget);
  const receivedOnly=await fixture([solo(a)],acceptedSource).batch({targetCursor:0,targetState:idleTarget});
  assert.equal(receivedOnly.batchDraft.reason,'nothing-to-replay');
  assert.equal(receivedOnly.targetProjection.state,'matched-no-replay');
  assert.equal(receivedOnly.targetProjection.sourceRecordsChecked,1);
  assert.equal(receivedOnly.targetProjection.writeAuthorized,false);
  assert.equal(receivedOnly.readyForReplay,false);
  const extra=C.upgrade({id:'baseline-only',memo:'old durable revision',photos:[]});
  const missingSource={...acceptedSource,records:{...acceptedSource.records,[D.keyOf('drawing',extra.id)]:extra}};
  const missingBefore=clone(missingSource);
  const missing=await fixture([solo(a)],missingSource).batch({targetCursor:0,targetState:idleTarget});
  assert.equal(missing.batchDraft.reason,'target-projection-unverified');
  assert.equal(missing.batchDraft.request,null);
  assert.equal(missing.targetProjection.reason,'source-record-missing');
  const claimed=await fixture([solo(a)],acceptedSource).batch({targetCursor:1,targetState:{...idleTarget,cursor:1}});
  assert.equal(claimed.batchDraft.reason,'target-projection-unverified');
  assert.equal(claimed.targetProjection.reason,'cursor-record-mismatch');
  const targetEvent=event('busy',current.deviceId);
  const busy={...idleTarget,records:{[D.keyOf(targetEvent.drawingId,targetEvent.recordId)]:D.combine(null,targetEvent)},outbox:[targetEvent]};
  const busyBefore=clone(busy);
  for(const history of [[],[solo(a)]]){
    const report=await fixture(history,acceptedSource).batch({targetCursor:0,targetState:busy});
    assert.equal(report.batchDraft.reason,'target-projection-unverified');
    assert.equal(report.batchDraft.request,null);
    assert.equal(report.targetProjection.reason,'target-pending-order-unverified');
    assert.equal(report.readyForReplay,false);
  }
  assert.deepEqual(acceptedSource,matchingBefore);assert.deepEqual(idleTarget,targetBefore);
  assert.deepEqual(missingSource,missingBefore);assert.deepEqual(busy,busyBefore);
  console.log('PASS receipt-only convergence and busy target rejection; neither replica modified');
  console.log('RELEASE BLOCKER: no device migration, replay authorization, WAL or original-file verification is supplied by this development-only planner.');
})().catch(error=>{console.error(error);process.exitCode=1;});
