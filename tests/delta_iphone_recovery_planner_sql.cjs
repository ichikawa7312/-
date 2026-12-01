'use strict';
// CI-only contract: actual JS planner request -> native disposable PostgreSQL.
// No live account, device or original bytes. All changes are rolled back.
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {inspectBatchDraft,inspectBatchReadback}=require('../tools/iphone-scope-recovery-plan.cjs');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.PGHOST,'localhost');
assert.equal(process.env.PGDATABASE,'sentlog_delta_test');
assert.equal(process.env.PGUSER,'postgres');
const ownerId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',projectId='77777777-1111-4111-8111-111111111111';
const old={ownerId,projectId,deviceId:'aaaaaaaa-0000-4000-8000-000000000001'};
const current={...old,deviceId:'aaaaaaaa-0000-4000-8000-000000000071'};
const baselineId='77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
// Synthetic manifest receipt: this tests the batch protocol, not baseline coverage.
const baseline={baselineId,ownerId,projectId,state:'active',deltaEnabled:true,
  manifestSha256:'a'.repeat(64),metadataManifestSha256:'b'.repeat(64),snapshotSha256:'c'.repeat(64)};
const page="sentlog_delta_private.list_groups('"+projectId+"','"+current.deviceId+"',0,100)";
function sql(body){
  const input="BEGIN;\nSELECT set_config('request.jwt.claim.sub','"+ownerId+"',true) AS actor \\gset\n"+body+'\nROLLBACK;\n';
  return JSON.parse(execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1'],{
    input,encoding:'utf8',maxBuffer:8*1024*1024
  }).trim());
}
function fixture(){
  return sql("SELECT jsonb_build_object('page',"+page+",'units',jsonb_build_array("+
    "sentlog_delta_private.test_recovery_event('planner-contract-a'),"+
    "sentlog_delta_private.test_recovery_group('planner-contract-group',jsonb_build_array("+
    "sentlog_delta_private.test_recovery_event('planner-contract-b'),"+
    "sentlog_delta_private.test_recovery_event('planner-contract-c')))));");
}
function transport(snapshot){
  assert.equal(snapshot.ownerId,ownerId);assert.equal(snapshot.projectId,projectId);
  assert.equal(snapshot.deviceId,current.deviceId);assert.equal(snapshot.hasMore,false);
  return {getScope:()=>current,inspect:async()=>({...current,enabled:true,headSeq:snapshot.headSeq,baseline}),
    list:async(pid,after,limit)=>{
      assert.equal(pid,projectId);assert.equal(after,0);assert.equal(limit,100);
      const rows=structuredClone(snapshot.events);
      Object.defineProperties(rows,{headSeq:{value:snapshot.headSeq},hasMore:{value:false}});return rows;
    }};
}
(async()=>{
  const before=fixture();
  assert.equal(before.page.headSeq,4,'run after server fixture and before race suite');
  const local={version:2,scope:old,cursor:0,records:{},outbox:before.units,blockedOutbox:[]};
  for(const unit of local.outbox)for(const e of D.eventsOf(unit))local.records[D.keyOf(e.drawingId,e.recordId)]=e.record;
  const original=structuredClone(local);
  const plan=snapshot=>inspectBatchDraft({oldState:local,scope:current,baselineId,currentScope:()=>current,transport:transport(snapshot)});
  const first=await plan(before.page),request=first.batchDraft.request;
  assert.equal(first.readyForReplay,false);assert.equal(first.batchDraft.authorized,false);
  assert.equal(first.counts.absentFromProjectHead,2);assert.equal(request.pinned_head,4);
  assert.equal(request.plan_units.length,2);
  // Hex keeps JSON data out of SQL syntax. Retry exactly the same request.
  const hex=Buffer.from(JSON.stringify(request),'utf8').toString('hex');
  const apply="sentlog_delta_private.test_recovery_batch((r->>'pid')::uuid,(r->>'old_did')::uuid,"+
    "(r->>'new_did')::uuid,(r->>'bid')::uuid,(r->>'pinned_head')::bigint,r->>'batch_key',r->'plan_units')";
  const lookup=apply.replace('test_recovery_batch(','test_recovery_batch_readback(');
  const observed=sql("CREATE TEMP TABLE planner_request AS SELECT convert_from(decode('"+hex+"','hex'),'UTF8')::jsonb AS r;\n"+
    "CREATE TEMP TABLE planner_unknown AS SELECT "+lookup+" AS reply FROM planner_request;\n"+
    "CREATE TEMP TABLE planner_first AS SELECT "+apply+" AS reply FROM planner_request;\n"+
    "CREATE TEMP TABLE planner_lookup AS SELECT "+lookup+" AS reply FROM planner_request;\n"+
    "CREATE TEMP TABLE planner_retry AS SELECT "+apply+" AS reply FROM planner_request;\n"+
    "SELECT jsonb_build_object('first',(SELECT reply FROM planner_first),'retry',(SELECT reply FROM planner_retry),'unknown',(SELECT reply FROM planner_unknown),'lookup',(SELECT reply FROM planner_lookup),'page',"+page+");");
  assert.deepEqual(observed.unknown,{status:'unknown'});
  assert.equal(observed.first.status,'committed');
  assert.deepEqual(observed.lookup,observed.retry);
  assert.equal(observed.retry.status,'exact-retry');assert.deepEqual(observed.retry.ack,observed.first.ack);
  assert.equal(observed.first.ack.startSeq,5);assert.equal(observed.first.ack.endSeq,7);
  assert.equal(observed.page.headSeq,7);
  const received=observed.page.events.slice(-2);
  assert(C.equal(received[0].event,request.plan_units[0].target));
  assert(C.equal(received[1].group,request.plan_units[1].target));
  assert.equal(received[1].seq,6);assert.equal(received[1].endSeq,7);
  // The same request must match the native receipt and exact history.
  const verify=(reply=observed.first,page=observed.page,r=request)=>inspectBatchReadback({
    request:r,oldScope:old,currentScope:current,reply,page});
  const checked=verify();
  assert.equal(checked.matchedUnits,2);assert.equal(checked.exactReadbackObserved,true);
  assert.equal(checked.ackAuthorized,false);assert.equal(checked.readyForReplay,false);
  assert.equal(verify(observed.retry).requestSha256,checked.requestSha256);
  assert.equal(verify(observed.lookup).requestSha256,checked.requestSha256);
  const badReply=structuredClone(observed.first);badReply.ack.receipts.pop();
  assert.throws(()=>verify(badReply),{code:'RECOVERY_READBACK_ACK'});
  const badUnit=structuredClone(observed.first);badUnit.ack.receipts[1].endSeq--;
  assert.throws(()=>verify(badUnit),{code:'RECOVERY_READBACK_MISMATCH'});
  const missing=structuredClone(observed.page);missing.events.pop();
  assert.throws(()=>verify(observed.first,missing),{code:'RECOVERY_READBACK_HISTORY'});
  const changed=structuredClone(observed.page);
  changed.events.at(-1).group.events[1].eventId='different-event';
  assert.throws(()=>verify(observed.first,changed),{code:'RECOVERY_READBACK_MISMATCH'});
  assert.throws(()=>verify(observed.first,{...observed.page,deviceId:old.deviceId}),{code:'RECOVERY_READBACK_HISTORY'});
  const tampered=structuredClone(request);tampered.batch_key='recovery-batch-v1:'+'0'.repeat(64);
  assert.throws(()=>verify(observed.first,observed.page,tampered),{code:'RECOVERY_READBACK_REQUEST'});
  console.log('PASS exact native batch receipt/readback verification; incomplete or changed evidence rejected; no ACK authorized');
  // A fresh scan of alternate history cannot authorize another draft or ACK.
  const later=await plan(observed.page);
  assert.equal(later.batchDraft.reason,'review-required');assert.equal(later.batchDraft.request,null);
  assert.equal(later.readyForReplay,false);assert.deepEqual(local,original);
  assert.deepEqual(fixture(),before);
  console.log('PASS JS planner -> native PostgreSQL batch -> exact retry and grouped readback -> new plan withheld; source unchanged');
})().catch(error=>{console.error(error);process.exitCode=1;});
