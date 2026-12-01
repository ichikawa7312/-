/* Isolated recovery retry journal experiment. Not imported by the app.
 * Stores only a frozen, unauthorized request in its own test database.
 * Never sends, ACKs, clears WAL, changes registration or updates source stores.
 */
'use strict';
const {createHash}=require('node:crypto');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {inspectBatchReadback}=require('./iphone-scope-recovery-plan.cjs');
const DB='sentlog-isolated-recovery-retry-v1',STORE='drafts';
const canonical=v=>JSON.stringify(C.canonical(v));
const hash=v=>createHash('sha256').update(v).digest('hex');
const valid=v=>typeof v==='string'&&v.length>0&&v.length<=512;
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function need(ok,code){if(!ok)throw Object.assign(Error(code),{code});}
const keys=['ownerId','projectId','deviceId'];
function scope(s){need(s&&keys.every(k=>valid(s[k])),'RETRY_SCOPE');return Object.fromEntries(keys.map(k=>[k,s[k]]));}
function identity(s){return canonical([s.ownerId,s.projectId]);}
function validate(row,current){
  need(row?.version===1&&row.authorized===false&&row.kind==='isolated-frozen-recovery-request-v1','RETRY_ROW');
  const old=scope(row.oldScope),now=scope(row.currentScope),r=row.request;
  need(canonical(now)===canonical(current)&&old.ownerId===now.ownerId&&old.projectId===now.projectId&&old.deviceId!==now.deviceId,'RETRY_SCOPE');
  need(r&&r.pid===now.projectId&&r.old_did===old.deviceId&&r.new_did===now.deviceId&&valid(r.bid)&&
    Number.isSafeInteger(r.pinned_head)&&r.pinned_head>=0&&Array.isArray(r.plan_units)&&r.plan_units.length>0&&r.plan_units.length<=64&&hex(row.observationSha256),'RETRY_REQUEST');
  for(const {source,target} of r.plan_units){
    D.validateOutboxEntry(source);D.validateOutboxEntry(target);
    need(source.deviceId===old.deviceId&&target.deviceId===now.deviceId&&source.projectId===now.projectId&&target.projectId===now.projectId,'RETRY_SCOPE');
  }
  need(r.batch_key==='recovery-batch-v1:'+hash(canonical(['sentlog-recovery-batch-v1',old,now,r.bid,r.plan_units])),'RETRY_KEY');
  const encoded=canonical(r);
  need(Buffer.byteLength(encoded,'utf8')<=5*1024*1024&&row.requestSha256===hash(encoded),'RETRY_DIGEST');
  need(row.envelopeSha256===hash(canonical([old,now,row.observationSha256,row.requestSha256])),'RETRY_DIGEST');
  return row;
}
function freeze(evidence,current){
  const b=evidence?.batchEvidence,d=b?.draft;
  need(evidence?.kind==='isolated-recovery-evidence'&&evidence.crossStoreObservationsMatched===true&&
    evidence.serverHeadRechecked===true&&evidence.readyForReplay===false&&b?.authorized===false&&
    d?.authorized===false&&d.reason===null&&d.request,'RETRY_EVIDENCE');
  const old=scope(evidence.oldScope),now=scope(evidence.currentScope),request=JSON.parse(canonical(d.request));
  need(evidence.baselineId===request.bid&&evidence.disk?.headSeq===request.pinned_head,'RETRY_EVIDENCE');
  const requestSha256=hash(canonical(request)),observationSha256=b.observationSha256;
  return validate({version:1,kind:'isolated-frozen-recovery-request-v1',authorized:false,oldScope:old,currentScope:now,
    observationSha256,requestSha256,envelopeSha256:hash(canonical([old,now,observationSha256,requestSha256])),request},current);
}
function open(factory,create){
  return new Promise((resolve,reject)=>{
    const q=factory.open(DB,1);let absent=false,abandoned=false;
    q.onupgradeneeded=()=>{if(!create){absent=true;q.transaction.abort();}else q.result.createObjectStore(STORE);};
    q.onerror=()=>absent?resolve(null):reject(q.error);
    q.onblocked=()=>{abandoned=true;reject(Object.assign(Error('RETRY_BLOCKED'),{code:'RETRY_BLOCKED'}));};
    q.onsuccess=()=>{if(abandoned){q.result.close();return;}q.result.onversionchange=()=>q.result.close();resolve(q.result);};
  });
}
async function access(factory,current,candidate){
  const db=await open(factory,!!candidate);if(!db)return null;
  try{return await new Promise((resolve,reject)=>{
    let tx;
    try{
      tx=candidate?db.transaction(STORE,'readwrite',{durability:'strict'}):db.transaction(STORE,'readonly');
    }catch(e){
      if(candidate)throw Object.assign(Error('RETRY_DURABILITY',{cause:e}),{code:'RETRY_DURABILITY'});
      throw e;
    }
    let result=null,error=null;
    tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(error||tx.error||Error('RETRY_ABORT'));
    // An engine silently ignoring transaction options must not be treated
    // as having durably retained a request before a hypothetical send.
    // Abort before reading or adding the row; never fall back to relaxed.
    if(candidate&&tx.durability!=='strict'){
      error=Object.assign(Error('RETRY_DURABILITY'),{code:'RETRY_DURABILITY'});
      tx.abort();return;
    }
    const store=tx.objectStore(STORE),key=identity(current),q=store.get(key);
    q.onsuccess=()=>{try{
      if(q.result!==undefined){
        result=validate(q.result,current);
        if(candidate)need(canonical(result)===canonical(candidate),'RETRY_ALREADY_FROZEN');
      }else if(candidate){store.add(candidate,key);result=candidate;}
    }catch(e){error=e;tx.abort();}};
  });}finally{db.close();}
}
// The single row is immutable. A new scan, changed head, changed original,
// or different destination cannot replace a possibly in-flight request.
// Returning it after reopening is NOT permission to send it.
async function retainFrozenRequest({indexedDB,evidence,currentScope}){
  const now=scope(currentScope);return access(indexedDB,now,freeze(evidence,now));
}
async function readFrozenRequest({indexedDB,currentScope}){
  return access(indexedDB,scope(currentScope),null);
}
// Readback must use the exact durable request, never a newly calculated draft.
// Supplied evidence is synthetic/untrusted: no transport, send, ACK or deletion.
async function inspectFrozenReadback({indexedDB,currentScope,reply,page}={}){
  const now=scope(currentScope),row=await readFrozenRequest({indexedDB,currentScope:now});
  need(row!==null,'RETRY_MISSING');
  const checked=inspectBatchReadback({request:row.request,oldScope:row.oldScope,currentScope:now,reply,page});
  need(checked.requestSha256===row.requestSha256,'RETRY_DIGEST');
  const again=await readFrozenRequest({indexedDB,currentScope:now});
  need(again!==null&&canonical(again)===canonical(row),'RETRY_CHANGED');
  return {...checked,kind:'isolated-frozen-readback-v1',envelopeSha256:row.envelopeSha256,
    observationSha256:row.observationSha256,frozenRequestObserved:true,
    authenticatedTransportVerified:false,readyForReplay:false,ackAuthorized:false};
}
module.exports={retainFrozenRequest,readFrozenRequest,inspectFrozenReadback};
