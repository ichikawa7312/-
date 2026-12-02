'use strict';
// CI-only contract: actual JS planner request -> native disposable PostgreSQL.
// No live account, device or original bytes. All changes are rolled back.
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {IDBFactory}=require('fake-indexeddb');
const {inspectRecoveryBatchEvidence}=require('../tools/iphone-scope-recovery-disk.cjs');
const {retainFrozenRequest,readFrozenRequest,inspectFrozenReadback,inspectFrozenReceiptLookup}=require('../tools/iphone-scope-recovery-retry.cjs');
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
const localProjectId='recovery-fixture';
const baseline={schema:1,baselineId,ownerId,projectId,clientProjectId:localProjectId,snapshotRevision:1,state:'active',deltaEnabled:true,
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
// Disposable IndexedDB fixtures. Use the actual evidence and retry modules
// before dispatch to the private, rollback-only native PostgreSQL test.
const hash=v=>createHash('sha256').update(JSON.stringify(C.canonical(v))).digest('hex');
async function seed(f,name,version,stores,write){
 const db=await new Promise((resolve,reject)=>{
  const q=f.open(name,version);
  q.onupgradeneeded=()=>{for(const [n,o] of stores)q.result.createObjectStore(n,o);};
  q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
 });
 try{await new Promise((resolve,reject)=>{
  const t=db.transaction(stores.map(x=>x[0]),'readwrite');
  t.oncomplete=resolve;t.onabort=()=>reject(t.error);write(t);
 });}finally{db.close();}
}
async function seedProtected(f,state){
 const envelope={storageVersion:1,revision:1,scope:old,state,
  provenance:{version:1,scope:old,baseline,source:{localProjectId,fingerprint:'d'.repeat(64)},initialStateSha256:hash(state)}};
 await seed(f,'sentlog-delta-v1',1,[['replicas']],t=>
  t.objectStore('replicas').put(envelope,JSON.stringify([ownerId,projectId,old.deviceId])));
 const WJ='sentlog_delta_journal_v1',WC='sentlog_delta_control_v1',WF='files',d='recovery-drawing';
 await seed(f,'surveyFieldNoteDB',2,[[WJ],[WC],[WF]],t=>{
  t.objectStore(WC).put({version:1,kind:'binding',id:'binding',scope:old,localProjectId,baselineId,phase:'active',ackedSeq:1,cutoffSeq:0},'binding:'+localProjectId);
  t.objectStore(WC).put(1,'clock');
  t.objectStore(WJ).put({version:1,kind:'sentlog-app-intent',id:'wal:1',seq:1,projectIds:[localProjectId],drawingIds:[d],changes:[],files:[]},1);
  const meta={id:d,sourceType:'pdf',fileName:'fixture.pdf'};
  t.objectStore(WF).put(JSON.stringify({projects:[{id:localProjectId,drawings:[meta]}]}),'__sentlog_record__:surveyFieldNoteWorkspaceV1');
  t.objectStore(WF).put(JSON.stringify({...meta,shapes:[]}),'__sentlog_record__:surveyFieldNoteDrawingV1:'+d);
  t.objectStore(WF).put(new Blob(['PDF']),'background:'+d);
  t.objectStore(WF).put(new Blob(['SHARED']),'photo:'+d+':p');
 });
 await seed(f,'sentlog-original-photos-v1',1,[['photos'],['meta',{keyPath:'key'}]],t=>{
  const key=d+':p',blob=new Blob(['CAMERA'],{type:'image/jpeg'});
  t.objectStore('photos').put(blob,key);
  t.objectStore('meta').put({key,drawingId:d,photoId:'p',size:blob.size,projectId:localProjectId,originalRevision:'original-v1'});
 });
}
(async()=>{
  const before=fixture();
  assert.equal(before.page.headSeq,4,'run after server fixture and before race suite');
  const local={version:2,scope:old,cursor:0,records:{},outbox:before.units,blockedOutbox:[]};
  for(const unit of local.outbox)for(const e of D.eventsOf(unit))local.records[D.keyOf(e.drawingId,e.recordId)]=e.record;
  const original=structuredClone(local);
  const plan=snapshot=>inspectBatchDraft({oldState:local,scope:current,baselineId,currentScope:()=>current,transport:transport(snapshot)});
  const first=await plan(before.page);
  const f=new IDBFactory();await seedProtected(f,local);
  const evidence=snapshot=>inspectRecoveryBatchEvidence({indexedDB:f,oldScope:old,scope:current,
    localProjectId,baselineId,transport:transport(snapshot),currentScope:()=>current,authGeneration:()=>0});
  const scanned=await evidence(before.page);
  assert.equal(scanned.retainedWal.pendingProjectIntents,0);
  assert.equal(scanned.drawingReferences.requiredDrawings,1);
  assert.equal(scanned.drawingReferences.missingFile,0);
  assert.equal(scanned.cameraOriginalStore.pairedRows,1);
  const retryOptions={indexedDB:f,currentScope:current};
  const frozen=await retainFrozenRequest({...retryOptions,evidence:scanned});
  const reopened=await readFrozenRequest(retryOptions);
  assert.deepEqual(reopened,frozen);assert.equal(reopened.authorized,false);
  const request=reopened.request;
  assert(C.equal(request,first.batchDraft.request),'durable request differs from isolated planner');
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
  for(const reply of [observed.first,observed.retry,observed.lookup]){
    const durable=await inspectFrozenReadback({...retryOptions,reply,page:observed.page});
    assert.equal(durable.requestSha256,frozen.requestSha256);
    assert.equal(durable.exactReadbackObserved,true);
    assert.equal(durable.ackAuthorized,false);
  }
  // Exercise the restart receipt-only path with native SQL results, not
  // a fabricated ACK. The transaction has rolled back; this adapter serves
  // only its captured snapshots, never a production endpoint or writer.
  function receiptTransport(snapshot,reply,onLookup=()=>{}){
    const calls={lookup:0,list:0,inspect:0};
    const adapter={
      getScope:()=>current,
      inspect:async()=>{calls.inspect++;return {...current,enabled:true,headSeq:snapshot.headSeq,baseline};},
      lookupRecoveryReceipt:async(candidate)=>{
        calls.lookup++;assert.deepEqual(candidate,request);
        onLookup();return structuredClone(reply);
      },
      list:async(pid,after,limit)=>{
        calls.list++;assert.equal(pid,projectId);
        assert(limit>=1);assert(after>=request.pinned_head);
        // Force pagination across the solo event and complete group.
        const rows=structuredClone(snapshot.events.filter(x=>x.seq>after).slice(0,1));
        const end=rows.length?(rows[0].endSeq??rows[0].seq):after;
        Object.defineProperties(rows,{headSeq:{value:snapshot.headSeq},hasMore:{value:end<snapshot.headSeq}});
        return rows;
      }
    };
    return {adapter,calls};
  }
  let generation=0;
  const lookupOptions={indexedDB:f,scope:current,currentScope:()=>current,authGeneration:()=>generation};
  const unknownAdapter=receiptTransport(before.page,observed.unknown);
  const unknown=await inspectFrozenReceiptLookup({...lookupOptions,transport:unknownAdapter.adapter});
  assert.equal(unknown.receiptState,'unknown');
  assert.equal(unknown.exactReadbackObserved,false);
  assert.equal(unknown.ackAuthorized,false);assert.equal(unknown.readyForReplay,false);
  assert.deepEqual(unknownAdapter.calls,{lookup:1,list:0,inspect:2});
  const exactAdapter=receiptTransport(observed.page,observed.lookup);
  const exact=await inspectFrozenReceiptLookup({...lookupOptions,transport:exactAdapter.adapter});
  assert.equal(exact.receiptState,'matched-exact');
  assert.equal(exact.exactReadbackObserved,true);
  assert.equal(exact.requestSha256,frozen.requestSha256);
  assert.equal(exact.ackAuthorized,false);assert.equal(exact.readyForReplay,false);
  assert.deepEqual(exactAdapter.calls,{lookup:1,list:2,inspect:2});
  const changedAuth=receiptTransport(observed.page,observed.lookup,()=>{generation++;});
  await assert.rejects(inspectFrozenReceiptLookup({...lookupOptions,transport:changedAuth.adapter}),
    {code:'RETRY_READBACK_SCOPE_CHANGED'});
  assert.equal(changedAuth.calls.list,0);
  const drift=receiptTransport(observed.page,observed.lookup);
  const pinnedInspect=drift.adapter.inspect;
  drift.adapter.inspect=async()=>{
    const mode=await pinnedInspect();
    return drift.calls.inspect===1?mode:{...mode,headSeq:mode.headSeq+1};
  };
  await assert.rejects(inspectFrozenReceiptLookup({...lookupOptions,transport:drift.adapter}),
    {code:'RETRY_READBACK_HEAD_CHANGED'});
  assert.deepEqual(await readFrozenRequest(retryOptions),frozen);
  console.log('PASS native SQL receipt snapshots -> frozen receipt-only lookup: unknown, exact paged match, auth and head drift; no ACK');
  const retained=await evidence(observed.page);
  assert.equal(retained.batchEvidence.draft.request,null);
  for(const [a,b] of [[retained.disk.oldReplicaSha256,scanned.disk.oldReplicaSha256],
    [retained.retainedWal.sha256,scanned.retainedWal.sha256],
    [retained.cameraOriginalStore.sha256,scanned.cameraOriginalStore.sha256]])assert.equal(a,b);
  assert.deepEqual(await readFrozenRequest(retryOptions),frozen);
  console.log('PASS durable evidence -> frozen request -> native SQL batch -> exact retained receipt; protected hashes unchanged');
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
