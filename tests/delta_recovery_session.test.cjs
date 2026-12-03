'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash,webcrypto}=require('node:crypto');
globalThis.crypto||=webcrypto;
const {IDBFactory}=require('fake-indexeddb');
const C=require('../sentlog/record-collaboration.js');
const T=require('../sentlog/delta-sync-transport.js');
const S=require('../sentlog/delta-sync-recovery-session.js');
const OWNER='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',PID='11111111-1111-4111-8111-111111111111';
const OLD='aaaaaaaa-0000-4000-8000-000000000001',CURRENT='aaaaaaaa-0000-4000-8000-000000000072';
const BID='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const scope={ownerId:OWNER,projectId:PID,deviceId:CURRENT},oldScope={...scope,deviceId:OLD};
const clone=v=>structuredClone(v),canon=v=>JSON.stringify(C.canonical(v));
const hash=v=>createHash('sha256').update(canon(v)).digest('hex');
const baseline={schema:1,baselineId:BID,ownerId:OWNER,projectId:PID,snapshotRevision:1,cursor:0,
  recordCount:0,importedCount:0,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),
  clientProjectId:'local-project',drawingIds:['drawing'],metadataCount:1,metadataManifestSha256:'c'.repeat(64),
  hashFormat:'postgres-jsonb-text-sha256-v1',state:'active',deltaEnabled:true,deviceMigrationVerified:false,assetDeliveryVerified:false};
const metadata={baselineSha256:hash(baseline),observationSha256:'d'.repeat(64)};
function event(n){return {schema:1,eventId:'old-event-'+n,projectId:PID,deviceId:OLD,drawingId:'drawing',recordId:'record-'+n,
  kind:'create',record:{id:'record-'+n,collab:{version:1,comments:{},fields:{},photos:{},deletion:{revisions:[{
    id:'original-alive-'+n,parents:[],actor:{deviceId:OLD,deviceName:'old author'},at:1,deleted:false,observed:[]}]}}}};}
function request(n=1,pinned_head=0){
  const entries=[event(n*3),{schema:1,kind:'atomic-group',groupId:'old-group-'+n,projectId:PID,deviceId:OLD,events:[event(n*3+1),event(n*3+2)]}];
  const plan_units=entries.map(source=>{
    const seed=hash(['sentlog-recovery-draft-v1',oldScope,scope,BID,source]);
    const alternate=(e,i)=>({...e,deviceId:CURRENT,eventId:'recovery-v1:'+hash([seed,'event',i])});
    const target=source.kind==='atomic-group'?{...source,deviceId:CURRENT,groupId:'recovery-v1:'+hash([seed,'group']),events:source.events.map(alternate)}:alternate(source,0);
    return {source,target};
  });
  return {pid:PID,old_did:OLD,new_did:CURRENT,bid:BID,pinned_head,
    batch_key:'recovery-batch-v1:'+hash(['sentlog-recovery-batch-v1',oldScope,scope,BID,plan_units]),plan_units};
}
function receipt(r){
  let seq=r.pinned_head;
  const ack=(e,n)=>({seq:n,...Object.fromEntries(['eventId','projectId','deviceId','drawingId','recordId'].map(k=>[k,e[k]]))});
  return {status:'exact-retry',ack:{startSeq:seq+1,endSeq:seq+3,receipts:r.plan_units.map(({target})=>{
    if(target.kind!=='atomic-group')return {...ack(target,++seq),duplicate:false};
    const startSeq=seq+1,events=target.events.map(e=>ack(e,++seq));
    return {schema:1,projectId:PID,deviceId:CURRENT,groupId:target.groupId,startSeq,endSeq:seq,events,duplicate:false};
  })}};
}
function history(r){let seq=r.pinned_head;return r.plan_units.map(({target})=>target.kind==='atomic-group'?
  {seq:seq+1,endSeq:seq+=target.events.length,group:clone(target)}:{seq:++seq,event:clone(target)});}
function harness(){
  const indexedDB=new IDBFactory(),accepted=new Map(),calls=[];let generation=1,head=0,hook=null,sendCount=0;
  const key=r=>hash(r),fromArgs=a=>({pid:a.p_project_id,old_did:a.p_old_device_id,new_did:a.p_device_id,bid:a.p_baseline_id,
    pinned_head:a.p_pinned_head,batch_key:a.p_batch_key,plan_units:a.p_plan_units});
  const provider=T.createRestProvider({url:'https://session.test',key:'synthetic-key',Socket:null,channelFactory:null,
    session:()=>({access_token:'current-token',user:{id:OWNER}}),fetch:async(url,options)=>{
      if(url.endsWith('/auth/v1/user'))return {ok:true,status:200,text:async()=>JSON.stringify({id:OWNER})};
      const name=url.split('/').pop(),args=JSON.parse(options.body);calls.push({name,args:clone(args)});
      const overridden=await hook?.({name,args});if(overridden!==undefined)return {ok:true,status:200,text:async()=>JSON.stringify(overridden)};
      let value;
      if(name==='sentlog_delta_recover_receipt_v1')value=accepted.get(key(fromArgs(args)))?.receipt||{status:'unknown'};
      else if(name==='sentlog_delta_recover_batch_v1'){
        const r=fromArgs(args),id=key(r);sendCount++;
        if(!accepted.has(id)){assert.equal(head,r.pinned_head);accepted.set(id,{request:clone(r),receipt:receipt(r),rows:history(r)});head=r.pinned_head+3;}
        value={...accepted.get(id).receipt,status:'committed'};
      }else if(name==='sentlog_delta_inspect_v1')value={schema:1,...scope,enabled:true,canActivate:false,checking:false,headSeq:head,baseline:clone(baseline)};
      else if(name==='sentlog_delta_list_groups_v1'){
        const all=[...accepted.values()].flatMap(x=>x.rows).sort((a,b)=>a.seq-b.seq);
        const events=all.filter(x=>x.seq>args.p_after).slice(0,Math.min(1,args.p_limit));
        const end=events.length?(events.at(-1).endSeq||events.at(-1).seq):args.p_after;
        value={schema:2,...scope,after:args.p_after,headSeq:head,events:clone(events),hasMore:end<head};
      }else throw Error('Unexpected RPC '+name);
      return {ok:true,status:200,text:async()=>JSON.stringify(value)};
    }});
  const transport=T.createTransport({provider,scope,currentScope:()=>scope,requestTimeoutMs:1500});
  const create=()=>S.createSession({indexedDB,scope,currentScope:()=>scope,authGeneration:()=>generation,transport});
  return {indexedDB,transport,create,calls,accepted,get sends(){return sendCount;},setHook:fn=>{hook=fn;},
    bumpAuth:()=>generation++,setHead:value=>{head=value;},accept:r=>{accepted.set(key(r),{request:clone(r),receipt:receipt(r),rows:history(r)});head=r.pinned_head+3;}};
}
const rejects=(promise,code)=>assert.rejects(promise,error=>error.code===code);

test('request is durable before send; lost response reopens exact request and confirms history, then next batch advances',async()=>{
  const h=harness(),r=request(),original=clone(r);let s=h.create();
  try{
    const row=await s.prepare(r,metadata);assert.equal(row.state,'prepared');r.plan_units[0].target.recordId='caller-edit';
    let interrupted=false;
    h.setHook(async({name,args})=>{
      if(name==='sentlog_delta_recover_batch_v1'&&!interrupted){
        interrupted=true;assert.equal((await s.read(row.id)).state,'uncertain');
        assert.deepEqual(args.p_plan_units,original.plan_units);h.accept(original);h.bumpAuth();throw Error('connection lost after commit');
      }
    });
    await rejects(s.resume(row.id),'RECOVERY_SESSION_SCOPE');assert.equal((await h.create().read(row.id)).state,'uncertain');
    s.close();s=h.create();h.setHook(null);
    const verified=await s.resume(row.id);assert.equal(verified.state,'verified');assert.equal(verified.proof.matchedUnits,2);
    assert.equal(verified.proof.sourceAckAuthorized,false);assert.deepEqual(verified.request,original);
    assert.equal(h.calls.filter(x=>x.name==='sentlog_delta_recover_batch_v1').length,1);
    const next=await s.prepare(request(2,3),metadata);assert.notEqual(next.id,row.id);
    assert.equal((await s.resume(next.id)).state,'verified');assert.equal((await s.list()).length,2);
    assert.equal((await s.read(row.id)).state,'verified');
  }finally{s.close();h.transport.close();}
});

test('two tabs cannot prepare different unresolved batches; same request survives both preparations',async()=>{
  const h=harness(),a=h.create(),b=h.create();
  try{
    const results=await Promise.allSettled([a.prepare(request(1),metadata),b.prepare(request(2),metadata)]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(results.find(x=>x.status==='rejected').reason.code,'RECOVERY_SESSION_PENDING');
    const winner=results.find(x=>x.status==='fulfilled').value;
    assert.equal((await b.prepare(winner.request,metadata)).id,winner.id);assert.equal((await a.list()).length,1);
  }finally{a.close();b.close();h.transport.close();}
});

test('unknown delivery is retained, blocks a new batch, and retries the same immutable bytes',async()=>{
  const h=harness(),s=h.create(),r=request();
  try{
    const row=await s.prepare(r,metadata);h.setHook(({name})=>{if(name==='sentlog_delta_recover_batch_v1')throw Error('offline');});
    await assert.rejects(s.resume(row.id));assert.equal((await s.read(row.id)).state,'uncertain');
    await rejects(s.prepare(request(2),metadata),'RECOVERY_SESSION_PENDING');
    h.setHook(null);assert.equal((await s.resume(row.id)).state,'verified');
    const attempts=h.calls.filter(x=>x.name==='sentlog_delta_recover_batch_v1');assert.equal(attempts.length,2);
    assert.deepEqual(attempts[0].args,attempts[1].args);assert.equal((await s.read(row.id)).attempts,2);
  }finally{s.close();h.transport.close();}
});

test('a caller receipt cannot confirm a batch; wrong authenticated history leaves it uncertain',async()=>{
  const h=harness(),s=h.create(),r=request();
  try{
    const row=await s.prepare(r,metadata);assert.equal(s.markConfirmed,undefined);assert.equal(s.confirm,undefined);
    row.state='verified';row.receipt=receipt(r);row.proof={sourceAckAuthorized:true};
    assert.equal((await s.read(row.id)).state,'prepared');
    h.accept(r);h.setHook(({name,args})=>{
      if(name==='sentlog_delta_list_groups_v1'){
        const wrong=history(r);wrong[0].event.record.collab.deletion.revisions[0].actor.deviceName='changed';
        return {schema:2,...scope,after:args.p_after,headSeq:3,events:wrong,hasMore:false};
      }
    });
    await rejects(s.resume(row.id),'RECOVERY_SESSION_HISTORY');assert.equal((await s.read(row.id)).state,'uncertain');
    assert.equal(h.sends,0);await rejects(s.prepare(request(2,3),metadata),'RECOVERY_SESSION_PENDING');
  }finally{s.close();h.transport.close();}
});

test('only authoritative stale-head nonacceptance permits another immutable attempt at a newer head',async()=>{
  const h=harness(),s=h.create(),r=request();
  try{
    const row=await s.prepare(r,metadata);h.setHead(2);
    h.setHook(({name})=>name==='sentlog_delta_recover_receipt_v1'?{
      status:'not-accepted',reason:'stale-head',batchKey:r.batch_key,pinnedHead:0,head:2}:undefined);
    assert.equal((await s.resume(row.id)).state,'not-accepted');assert.equal(h.sends,0);
    const next=await s.prepare(request(1,2),metadata);assert.equal(next.batchKey,row.batchKey);assert.notEqual(next.id,row.id);
    h.setHook(null);assert.equal((await s.resume(next.id)).state,'verified');
    assert.equal((await s.read(row.id)).state,'not-accepted');assert.equal((await s.list()).length,2);
  }finally{s.close();h.transport.close();}
});

test('invalid requests never occupy the active slot and missing transport never starts a send',async()=>{
  const h=harness(),s=h.create();
  try{
    const bad=request();bad.plan_units[0].target.eventId='forged';await assert.rejects(s.prepare(bad,metadata));
    assert.deepEqual(await s.list(),[]);assert.equal(await s.current(),null);assert.equal(h.calls.length,0);
    const row=await s.prepare(request(),metadata),offline=S.createSession({indexedDB:h.indexedDB,scope,currentScope:()=>scope,authGeneration:()=>1});
    try{assert.equal((await offline.read(row.id)).state,'prepared');await rejects(offline.resume(row.id),'RECOVERY_SESSION_TRANSPORT');
      assert.equal((await offline.read(row.id)).attempts,0);}finally{offline.close();}
  }finally{s.close();h.transport.close();}
});

test('silently downgraded transaction durability aborts preparation before any transmission',async()=>{
  const h=harness();let downgrade=true;
  const factory={open(...args){
    const q=h.indexedDB.open(...args);
    q.addEventListener('success',()=>{
      const db=q.result,transaction=db.transaction.bind(db);
      db.transaction=(names,mode,options)=>transaction(names,mode,downgrade&&mode==='readwrite'?{durability:'relaxed'}:options);
    });return q;
  }};
  const s=S.createSession({indexedDB:factory,scope,currentScope:()=>scope,authGeneration:()=>1,transport:h.transport});
  try{
    await rejects(s.prepare(request(),metadata),'RECOVERY_SESSION_DURABILITY');
    assert.deepEqual(await s.list(),[]);assert.equal(await s.current(),null);assert.equal(h.calls.length,0);
    downgrade=false;assert.equal((await s.prepare(request(),metadata)).state,'prepared');
  }finally{s.close();h.transport.close();}
});
