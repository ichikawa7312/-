'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {createHash,webcrypto}=require('node:crypto');
globalThis.crypto||=webcrypto;
const T=require('../sentlog/delta-sync-transport.js');
const C=require('../sentlog/record-collaboration.js');
const {inspectBatchDraft}=require('../tools/iphone-scope-recovery-plan.cjs');
const OWNER='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT='11111111-1111-4111-8111-111111111111';
const OLD='aaaaaaaa-0000-4000-8000-000000000001';
const CURRENT='aaaaaaaa-0000-4000-8000-000000000072';
const OTHER='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASELINE='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SCOPE={ownerId:OWNER,projectId:PROJECT,deviceId:CURRENT};
const OLD_SCOPE={...SCOPE,deviceId:OLD};
const clone=value=>structuredClone(value);
const canonical=value=>JSON.stringify(C.canonical(value));
const hash=value=>createHash('sha256').update(canonical(value)).digest('hex');
function event(n){return {schema:1,eventId:'old-event-'+n,projectId:PROJECT,deviceId:OLD,drawingId:'drawing',recordId:'record-'+n,
  kind:'create',record:{id:'record-'+n,collab:{version:1,comments:{},fields:{},photos:{},deletion:{revisions:[{
    id:'old-alive-'+n,parents:[],actor:{deviceId:OLD,deviceName:'original author'},at:1,deleted:false,observed:[]}]}}}};}
async function request(){
  const outbox=[event(1),{schema:1,kind:'atomic-group',groupId:'old-group',projectId:PROJECT,deviceId:OLD,events:[event(2),event(3)]}];
  const before=clone(outbox),transport={getScope:()=>SCOPE,inspect:async()=>({...SCOPE,enabled:true,headSeq:0,
    baseline:{baselineId:BASELINE,state:'active',ownerId:OWNER,projectId:PROJECT,deltaEnabled:true,
      manifestSha256:'a'.repeat(64),metadataManifestSha256:'b'.repeat(64),snapshotSha256:'c'.repeat(64)}}),
    list:async()=>{throw Error('Empty pinned history requires no page');}};
  const plan=await inspectBatchDraft({oldState:{version:2,scope:OLD_SCOPE,cursor:0,records:{},outbox,blockedOutbox:[]},
    scope:SCOPE,baselineId:BASELINE,transport,currentScope:()=>SCOPE});
  assert.deepEqual(outbox,before);assert.equal(plan.batchDraft.reason,null);return plan.batchDraft.request;
}
function acknowledgement(r,status='committed'){
  let sequence=r.pinned_head;
  const entry=(event,seq)=>({seq,...Object.fromEntries(['eventId','projectId','deviceId','drawingId','recordId'].map(key=>[key,event[key]]))});
  const receipts=r.plan_units.map(({target})=>{
    if(target.kind!=='atomic-group')return {...entry(target,++sequence),duplicate:false};
    const startSeq=sequence+1,events=target.events.map(event=>entry(event,++sequence));
    return {schema:1,projectId:PROJECT,deviceId:CURRENT,groupId:target.groupId,startSeq,endSeq:sequence,events,duplicate:false};
  });
  return {status,ack:{startSeq:r.pinned_head+1,endSeq:sequence,receipts}};
}
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject};};
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,1));}assert.fail('Expected request phase was not reached');}
function harness(){
  let session={access_token:'current-token',user:{id:OWNER}},scope=clone(SCOPE),handler=()=>{throw Error('Missing response');};
  const calls=[],authListeners=new Set();
  const provider=T.createRestProvider({url:'https://recovery.test',key:'synthetic-publishable-key',session:()=>session,Socket:null,
    channelFactory:null,subscribeAuth(fn){authListeners.add(fn);return ()=>authListeners.delete(fn);},
    fetch:async(url,options)=>{
      const call={url,options,body:options.body?JSON.parse(options.body):null};calls.push(call);
      if(url.endsWith('/auth/v1/user'))return {ok:true,status:200,text:async()=>JSON.stringify({id:OWNER})};
      const response=await handler(call);
      return {ok:response.status===undefined||response.status<400,status:response.status||200,text:async()=>JSON.stringify(response.value)};
    }});
  const transport=T.createTransport({provider,scope:SCOPE,currentScope:()=>scope,requestTimeoutMs:2000});
  return {transport,calls,setHandler(fn){handler=fn;},setScope(value){scope=value;},
    setSession(value){session=value;for(const fn of authListeners)fn(value?'SIGNED_IN':'SIGNED_OUT',value);},
    rpcs:()=>calls.filter(call=>call.url.includes('/rpc/'))};
}
const rejects=(fn,code)=>assert.rejects(Promise.resolve().then(fn),error=>error.code===code);

test('pure validator accepts planner output, pins all bytes, and preserves original identities',async()=>{
  const r=await request(),before=clone(r),proof=await T.validateRecoveryRequest(r,SCOPE);
  assert.deepEqual(proof.request,before);assert.equal(proof.requestSha256,hash(before));assert.equal(proof.expectedEnd,3);
  assert.notEqual(proof.request,r);assert.deepEqual(r,before);
  for(const pair of proof.request.plan_units){
    const source=pair.source.events||[pair.source],target=pair.target.events||[pair.target];
    source.forEach((event,i)=>{assert.deepEqual(target[i].record,event.record);assert.equal(target[i].deviceId,CURRENT);});
  }
});

test('actual REST recovery uses the current token and current registered device only',async()=>{
  const h=harness(),r=await request(),before=clone(r);h.setHandler(()=>({value:acknowledgement(before)}));
  try{
    const pending=h.transport.recoverBatch(r);r.plan_units[0].target.recordId='caller-mutated';
    assert.deepEqual(await pending,acknowledgement(before));
    const call=h.rpcs()[0];assert.equal(call.url,'https://recovery.test/rest/v1/rpc/sentlog_delta_recover_batch_v1');
    assert.equal(call.options.headers.Authorization,'Bearer current-token');assert.equal(call.options.method,'POST');
    assert.deepEqual(call.body,{p_project_id:PROJECT,p_device_id:CURRENT,p_old_device_id:OLD,p_baseline_id:BASELINE,
      p_pinned_head:0,p_batch_key:before.batch_key,p_plan_units:before.plan_units});
    assert.equal(h.rpcs().length,1);assert(call.options.signal instanceof AbortSignal);
  }finally{h.transport.close();}
});

test('foreign scope, altered immutable payload, invalid IDs, and non-JSON source fail before any write RPC',async()=>{
  const original=await request();
  const changes=[r=>r.new_did=OLD,r=>r.pid=OTHER,r=>r.old_did=CURRENT,r=>r.bid='bad',
    r=>r.extra=undefined,r=>r.plan_units[0].extra=true,r=>r.plan_units[0].source.record.extra=new Blob(['bytes']),
    r=>r.plan_units[0].target.record.collab.deletion.revisions[0].actor.deviceId=CURRENT,
    r=>r.plan_units[1].target.events.reverse(),r=>r.plan_units[0].target.eventId='recovery-v1:'+'0'.repeat(64),
    r=>r.plan_units.push(clone(r.plan_units[0]))];
  for(const change of changes){
    const h=harness(),r=clone(original);change(r);
    if(!Object.prototype.hasOwnProperty.call(r,'extra'))r.batch_key='recovery-batch-v1:'+hash(['sentlog-recovery-batch-v1',OLD_SCOPE,SCOPE,r.bid,r.plan_units]);
    try{await assert.rejects(h.transport.recoverBatch(r));assert.equal(h.rpcs().length,0);}finally{h.transport.close();}
  }
});

test('partial, reordered, wrong-device, duplicate, and mismatched receipts are rejected',async()=>{
  const r=await request();
  const changes=[v=>v.ack.startSeq=0,v=>v.ack.endSeq=4,v=>v.ack.receipts.pop(),v=>v.ack.receipts.reverse(),
    v=>v.ack.receipts[0].deviceId=OLD,v=>v.ack.receipts[0].recordId='other',v=>v.ack.receipts[0].duplicate=true,
    v=>v.ack.receipts[1].events.reverse(),v=>v.ack.receipts[1].events.pop(),v=>v.ack.receipts[1].endSeq=2,
    v=>v.ack.receipts[1].groupId='other',v=>v.ack.receipts[1].events[0].deviceId=OLD];
  for(const change of changes){
    const h=harness();h.setHandler(()=>{const value=acknowledgement(r);change(value);return {value};});
    try{await rejects(()=>h.transport.recoverBatch(r),'DELTA_NOT_DURABLE');assert.equal(h.rpcs().length,1);}finally{h.transport.close();}
  }
});

test('exact retry returns original receipt; unknown lookup never sends a batch or releases the pinned request',async()=>{
  const r=await request(),h=harness();h.setHandler(()=>({value:acknowledgement(r,'exact-retry')}));
  try{
    assert.deepEqual(await h.transport.recoverBatch(r),acknowledgement(r,'exact-retry'));
    assert.deepEqual(await h.transport.lookupRecoveryReceipt(r),acknowledgement(r,'exact-retry'));
    h.setHandler(()=>({value:{status:'unknown'}}));assert.deepEqual(await h.transport.lookupRecoveryReceipt(r),{status:'unknown'});
    const changed=clone(r);changed.pinned_head++;
    await rejects(()=>h.transport.recoverBatch(changed),'DELTA_RECOVERY_REQUEST_CHANGED');
    assert.equal(h.rpcs().length,3);
    assert(h.rpcs().slice(1).every(c=>c.url.endsWith('/sentlog_delta_recover_receipt_v1')));
  }finally{h.transport.close();}
});

test('only an exact authoritative stale-head proof releases an old pin for a separately frozen newer attempt',async()=>{
  const r=await request();
  const proof={status:'not-accepted',reason:'stale-head',batchKey:r.batch_key,pinnedHead:0,head:2};
  for(const change of [p=>p.head=0,p=>p.head='2',p=>p.batchKey='wrong',p=>p.pinnedHead=1,p=>p.reason='missing',p=>p.extra=true]){
    const h=harness(),bad=clone(proof);change(bad);h.setHandler(()=>({value:bad}));
    try{await rejects(()=>h.transport.lookupRecoveryReceipt(r),'DELTA_NOT_DURABLE');}finally{h.transport.close();}
  }
  const h=harness();h.setHandler(()=>({value:{status:'unknown'}}));
  try{
    await h.transport.lookupRecoveryReceipt(r);h.setHandler(()=>({value:proof}));
    assert.deepEqual(await h.transport.lookupRecoveryReceipt(r),proof);
    const next=clone(r);next.pinned_head=2;h.setHandler(()=>({value:acknowledgement(next)}));
    assert.deepEqual(await h.transport.recoverBatch(next),acknowledgement(next));
    assert.equal(r.pinned_head,0);
  }finally{h.transport.close();}
});

test('logout/login, scope change, and abort during an actual RPC reject late success without a fallback',async()=>{
  const r=await request();
  for(const mode of ['auth','scope','abort']){
    const h=harness(),wait=deferred(),controller=new AbortController();h.setHandler(()=>wait.promise);
    try{
      const pending=h.transport.recoverBatch(r,{signal:controller.signal}),rejection=assert.rejects(pending,error=>
        error.code===(mode==='auth'?'DELTA_AUTH_CHANGED':mode==='scope'?'DELTA_SCOPE':'DELTA_ABORTED'));
      await until(()=>h.rpcs().length===1);
      if(mode==='auth'){h.setSession(null);h.setSession({access_token:'current-token',user:{id:OWNER}});}
      else if(mode==='scope')h.setScope({...SCOPE,deviceId:OTHER});else controller.abort();
      wait.resolve({value:acknowledgement(r)});await rejection;assert.equal(h.rpcs().length,1);
      if(mode!=='scope')assert.equal(h.rpcs()[0].options.signal.aborted,true);
    }finally{h.transport.close();}
  }
});

test('unavailable RPC and semantic conflicts preserve request and never fall back to old-device append',async()=>{
  const r=await request(),before=clone(r);
  for(const [sql,message,code] of [['PGRST202','missing RPC','DELTA_UPGRADE_REQUIRED'],
    ['55000','RECOVERY_STALE_HEAD','RECOVERY_STALE_HEAD'],['23505','RECOVERY_BATCH_CONFLICT','RECOVERY_BATCH_CONFLICT']]){
    const h=harness();h.setHandler(()=>({status:400,value:{code:sql,message}}));
    try{await rejects(()=>h.transport.recoverBatch(r),code);assert.equal(h.rpcs().length,1);assert.deepEqual(r,before);}
    finally{h.transport.close();}
  }
});

test('Supabase SDK provider uses the same recovery route and abort signal without an old session',async()=>{
  const r=await request(),calls=[];
  const client={auth:{getSession:async()=>({data:{session:{access_token:'sdk-token',user:{id:OWNER}}}}),
    getUser:async token=>{assert.equal(token,'sdk-token');return {data:{user:{id:OWNER}}};},
    onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}})},
    rpc(name,args){calls.push({name,args});return {abortSignal(signal){calls[0].signal=signal;return Promise.resolve({data:acknowledgement(r)});}};}};
  const transport=T.createTransport({client,scope:SCOPE,currentScope:()=>SCOPE});
  try{assert.deepEqual(await transport.recoverBatch(r),acknowledgement(r));assert.equal(calls[0].name,'sentlog_delta_recover_batch_v1');
    assert.equal(calls[0].args.p_device_id,CURRENT);assert(calls[0].signal instanceof AbortSignal);assert.equal(calls.length,1);}
  finally{transport.close();}
});
