'use strict';
// Never touches the live Supabase project. Run the production runtime function
// against synthetic server responses to prove checkpoint failures cannot turn a
// durable record round into a photo-delivery stop or a false PC receipt.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const runtime=fs.readFileSync('sentlog/delta-sync-cloud-runtime.txt','utf8');
const builder=fs.readFileSync('scripts/build_delta_sync.py','utf8');
const start=runtime.indexOf('async function collaborationDeltaRound(cp,context){');
assert(start>=0,'test must execute the actual production checkpoint gate');
assert(builder.includes('sentlogDeltaCheckpointFailures.size'),
  'generated cloud sync must surface PC checkpoint errors, not falsely report full success');
assert(builder.includes('sentlogDeltaCheckpointFailures.clear()'),
  'authentication changes must clear the old owner’s PC warnings');
assert(builder.includes('sentlogDeltaCheckpointFailures.values()'),
  'unconfirmed PC receipts must be included in user-visible failure descriptions');

const timeout=()=>Object.assign(Error('server checkpoint timeout'),
  {code:'57014',status:500,httpStatus:500,retryable:true});
const auth=()=>Object.assign(Error('not authorized'),{code:'42501',status:403,retryable:false});
const cp=id=>({id:'cloud-'+id,client_key:'local-'+id,name:'test-'+id,status:'active'});
function makeFixture(){
  let now=1_000_000,attempts=0,syncs=0,mode='timeout',assertions=0;
  const errors=new Map(),timestamps=new Map();
  const box={
    Date:{now:()=>now},navigator:{onLine:true},
    session:{user:{id:'owner-test'}},
    sentlogDeltaCheckpointFailures:errors,
    sentlogDeltaCheckpointTimes:timestamps,
    sentlogDrawingReview:{clear(){}},
    workspace:()=>({projects:['A','B'].map(i=>({id:'local-'+i,name:'test-'+i}))}),
    rest:async()=>{throw Error('unexpected project rename')},
    enc:x=>x,
    knownCloudProjects:new Map(),
    sentlogDeltaApp:{
      sync:async()=>{syncs++;return {enabled:true,deferred:false,pending:0,applied:true,revision:4}},
      checkpoint:async project=>{
        attempts++;
        if(mode==='timeout')throw timeout();
        if(mode==='auth')throw auth();
        if(mode==='local')throw Object.assign(Error('record not durable'),{code:'DB_RECORD_FAILED',retryable:false});
        return {revision:8,headSeq:4,projectId:project.id};
      }
    }
  };
  vm.createContext(box);
  vm.runInContext(runtime.slice(start)+'\nthis.run=collaborationDeltaRound;',box);
  return {box,errors,timestamps,
    context:(force=false)=>({owner:'owner-test',force,assertCurrent(){assertions++}}),
    run:(project,force=false)=>box.run(project,({owner:'owner-test',force,assertCurrent(){assertions++}})),
    setMode:v=>{mode=v},setTime:v=>{now=v},
    get attempts(){return attempts},get syncs(){return syncs},get assertions(){return assertions}};
}
(async()=>{
  let f=makeFixture();
  const a=cp('A'),b=cp('B');
  let result=await f.run(a);
  assert.equal(result.enabled,true);
  assert.equal(result.deferred,false);
  assert.equal(result.checkpointDeferred,true);
  assert.equal(f.attempts,1);
  assert.equal(f.syncs,1);
  assert.equal(f.errors.size,1);
  assert.equal(f.errors.get('local-A').retryAt,1_030_000);
  assert.match(f.errors.get('local-A').message,/PC保管用の記録は未確認/);
  assert.match(f.errors.get('local-A').message,/写真・図面の同期は継続/);
  // Backoff must not stop fresh record receives or start another expensive RPC.
  result=await f.run(a);
  assert.equal(result.checkpointDeferred,true);
  assert.equal(f.attempts,1);
  assert.equal(f.syncs,2);
  assert.equal(f.errors.size,1);
  // A second, unrelated project must not inherit the blocked PC checkpoint.
  f.setMode('success');
  result=await f.run(b);
  assert.equal(result.checkpointDeferred,undefined);
  assert.equal(result.revision,8);
  assert.equal(f.attempts,2);
  assert.equal(f.errors.size,1);
  f.setTime(1_031_000);
  result=await f.run(a);
  assert.equal(result.revision,8);
  assert.equal(result.checkpointDeferred,undefined);
  assert.equal(f.errors.size,0);
  assert.equal(f.timestamps.get(a.id),1_031_000);
  assert.equal(f.attempts,3);

  f=makeFixture();
  await f.run(a);
  // A user-requested manual sync can check the PC certificate immediately.
  f.setMode('success');
  result=await f.run(a,true);
  assert.equal(f.attempts,2);
  assert.equal(result.checkpointDeferred,undefined);
  assert.equal(f.errors.size,0);

  f=makeFixture();
  f.setMode('auth');
  await assert.rejects(f.run(a),e=>e.code==='42501');
  assert.equal(f.errors.size,0,'authorization failures can never become warnings');
  f.setMode('local');
  await assert.rejects(f.run(a),e=>e.code==='DB_RECORD_FAILED');
  assert.equal(f.errors.size,0,'record durability failures must stop the round');

  f=makeFixture();
  f.box.navigator.onLine=false;
  await assert.rejects(f.run(a),e=>e.code==='57014');
  assert.equal(f.errors.size,0,'offline transition cannot certify a fresh round');
  f.box.navigator.onLine=true;
  f.box.session.user.id='changed-owner';
  await assert.rejects(f.run(a),e=>e.code==='57014');
  assert.equal(f.errors.size,0,'account change cannot accept a foreign checkpoint');

  f=makeFixture();
  await f.run(a);
  f.setTime(1_031_000);
  await f.run(a);
  assert.equal(f.errors.get('local-A').attempts,2);
  assert.equal(f.errors.get('local-A').retryAt,1_091_000);
  assert.equal(f.attempts,2);
  console.log('PASS PC checkpoint isolation: durable deltas continue, photo path unblocked, visible failure, scoped backoff, manual retry, recovery, auth and storage fail-closed');
})().catch(e=>{console.error(e);process.exitCode=1});
