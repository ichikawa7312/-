/* Isolated recovery retry journal experiment. Not imported by the app.
 * Stores only a frozen, unauthorized request in its own test database.
 * Never sends, ACKs, clears WAL, changes registration or updates source stores.
 */
'use strict';
const {createHash}=require('node:crypto');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {validateBatchRequest,inspectBatchReadback}=require('./iphone-scope-recovery-plan.cjs');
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
    Number.isSafeInteger(r.pinned_head)&&r.pinned_head>=0&&Array.isArray(r.plan_units)&&r.plan_units.length>0&&r.plan_units.length<=64&&hex(row.observationSha256)&&hex(row.baselineSha256),'RETRY_REQUEST');
  // Reject forged or internally duplicated units before creating the
  // immutable journal (including when the next lookup would be unknown).
  validateBatchRequest({request:r,oldScope:old,currentScope:now});
  const encoded=canonical(r);
  need(Buffer.byteLength(encoded,'utf8')<=5*1024*1024&&row.requestSha256===hash(encoded),'RETRY_DIGEST');
  need(row.envelopeSha256===hash(canonical([old,now,row.observationSha256,row.baselineSha256,row.requestSha256])),'RETRY_DIGEST');
  return row;
}
function freeze(evidence,current){
  const b=evidence?.batchEvidence,d=b?.draft;
  need(evidence?.kind==='isolated-recovery-evidence'&&evidence.crossStoreObservationsMatched===true&&
    evidence.serverHeadRechecked===true&&evidence.readyForReplay===false&&b?.authorized===false&&
    d?.authorized===false&&d.reason===null&&d.request,'RETRY_EVIDENCE');
  const old=scope(evidence.oldScope),now=scope(evidence.currentScope),request=JSON.parse(canonical(d.request));
  need(evidence.baselineId===request.bid&&evidence.disk?.headSeq===request.pinned_head,'RETRY_EVIDENCE');
  const requestSha256=hash(canonical(request)),observationSha256=b.observationSha256,baselineSha256=evidence.disk.baselineSha256;
  const row=validate({version:1,kind:'isolated-frozen-recovery-request-v1',authorized:false,oldScope:old,currentScope:now,
    observationSha256,baselineSha256,requestSha256,envelopeSha256:hash(canonical([old,now,observationSha256,baselineSha256,requestSha256])),request},current);
  // Reject a valid but substituted batch with a stale observation hash.
  // This checks internal consistency, not authentication or send permission.
  const disk=evidence.disk,wal=evidence.retainedWal,originals=evidence.cameraOriginalStore,target=evidence.targetReplica,photos=evidence.photoReferences,drawings=evidence.drawingReferences;
  need(b.kind==='isolated-disk-batch-evidence-v1'&&valid(evidence.localProjectId)&&
    Number.isSafeInteger(evidence.observedAuthGeneration)&&evidence.observedAuthGeneration>=0&&
    hex(disk.oldReplicaSha256)&&hex(disk.historySha256)&&hex(wal?.sha256)&&
    wal.pendingProjectIntents===0&&wal.ambiguousPendingIntents===0&&wal.claimId===null&&
    Number.isSafeInteger(photos?.requiredRevisions)&&photos.requiredRevisions>=0&&hex(photos.sha256)&&
    photos.missingShared===0&&photos.missingOriginal===0&&photos.metadataMismatch===0&&photos.coverageVerified===false&&
    Number.isSafeInteger(drawings?.requiredDrawings)&&drawings.requiredDrawings>0&&hex(drawings.sha256)&&
    drawings.missingAssociation===0&&drawings.missingFile===0&&drawings.metadataMismatch===0&&drawings.coverageVerified===false&&
    (originals?.present===false?originals.sha256===null:
      originals?.present===true&&hex(originals.sha256)&&originals.unmatchedRows===0)&&
    (target?.present===false?target.sha256===undefined:
      target?.present===true&&hex(target.sha256)&&target.pendingUnits===0&&target.blockedUnits===0)&&
    evidence.replicaComparison?.reviewRequired!==true&&
    (target.present===false?disk.targetProjection===null:
      disk.targetProjection?.kind==='isolated-target-projection-v1'&&disk.targetProjection.state==='matched'&&
      disk.targetProjection.reason===null&&disk.targetProjection.writeAuthorized===false&&hex(disk.targetProjection.targetRecordsSha256)),
    'RETRY_OBSERVATION');
  const expected=hash(canonical([old,now,evidence.baselineId,evidence.localProjectId,
    evidence.observedAuthGeneration,disk.oldReplicaSha256,target.sha256??null,wal.sha256,
    originals.sha256,disk.headSeq,disk.baselineSha256,disk.historySha256,
    [wal.pendingProjectIntents,wal.ambiguousPendingIntents,wal.claimId],photos,drawings,disk.targetProjection??null,d]));
  need(expected===observationSha256,'RETRY_OBSERVATION');
  return row;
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
// Development-only readback using the same read interface as the scoped
// delta transport. No receipt endpoint exists in production; reply is still
// supplied evidence. A matching result does not authenticate that reply or
// authorize an ACK. No mutation method is called.
async function inspectFrozenTransportReadback({indexedDB,scope:input,transport,currentScope,authGeneration,signal,reply,lookupReceipt=false}={}){
  const now=scope(input),same=s=>s&&keys.every(k=>s[k]===now[k]);
  need(typeof currentScope==='function'&&typeof authGeneration==='function'&&
    typeof transport?.getScope==='function'&&typeof transport?.inspect==='function'&&
    typeof transport?.list==='function'&&
    (lookupReceipt?(typeof transport.lookupRecoveryReceipt==='function'&&reply===undefined):reply!==undefined),
    'RETRY_READBACK_CONFIG');
  const generation=authGeneration();
  need(Number.isSafeInteger(generation)&&generation>=0,'RETRY_READBACK_CONFIG');
  const check=()=>need(!signal?.aborted&&authGeneration()===generation&&same(currentScope())&&
    same(transport.getScope()),'RETRY_READBACK_SCOPE_CHANGED');
  check();
  const row=await readFrozenRequest({indexedDB,currentScope:now});check();
  need(row!==null,'RETRY_MISSING');
  const r=row.request;
  const expectedEnd=r.pinned_head+r.plan_units.reduce((n,u)=>n+D.eventsOf(u.target).length,0);
  need(Number.isSafeInteger(expectedEnd),'RETRY_READBACK_HISTORY');
  const inspect=async(minimum)=>{
    check();const m=await transport.inspect({signal});check();
    need(same(m)&&m.enabled===true&&m.baseline?.baselineId===r.bid&&
      hash(canonical(m.baseline))===row.baselineSha256&&Number.isSafeInteger(m.headSeq)&&
      m.headSeq>=minimum,'RETRY_READBACK_BASELINE');
    return m.headSeq;
  };
  const head=await inspect(lookupReceipt?r.pinned_head:expectedEnd),events=[];
  // An absent receipt does not establish that the original was never sent.
  // The lookup adapter is read-only and supplied by the isolated harness.
  // Pin auth/baseline/head across lookup and refuse any inferred resend.
  let receipt;
  if(lookupReceipt){
    check();const value=await transport.lookupRecoveryReceipt(JSON.parse(canonical(r)),{signal});check();
    receipt=JSON.parse(canonical(value));
    if(receipt?.status==='unknown'){
      need(C.equal(receipt,{status:'unknown'}),'RETRY_LOOKUP_RESPONSE');
      need(await inspect(r.pinned_head)===head,'RETRY_READBACK_HEAD_CHANGED');check();
      const again=await readFrozenRequest({indexedDB,currentScope:now});check();
      need(again!==null&&canonical(again)===canonical(row),'RETRY_CHANGED');
      return {kind:'isolated-receipt-lookup-v1',receiptState:'unknown',
        requestSha256:row.requestSha256,envelopeSha256:row.envelopeSha256,observedHead:head,
        frozenRequestObserved:true,exactReadbackObserved:false,authenticatedTransportVerified:false,
        readyForReplay:false,ackAuthorized:false};
    }
    need(receipt?.status==='exact-retry','RETRY_LOOKUP_RESPONSE');
    need(head>=expectedEnd,'RETRY_READBACK_BASELINE');
  }else receipt=JSON.parse(canonical(reply));
  let cursor=r.pinned_head,total=0;
  while(cursor<expectedEnd){
    check();
    const limit=r.plan_units.length-events.length;
    need(limit>0,'RETRY_READBACK_HISTORY');
    const rows=await transport.list(now.projectId,cursor,limit,{signal});check();
    need(Array.isArray(rows)&&rows.length>0&&rows.length<=limit&&rows.headSeq===head,
      'RETRY_READBACK_HISTORY');
    for(const value of rows){
      const e=JSON.parse(canonical(value));
      const grouped=Object.prototype.hasOwnProperty.call(e,'group'),entry=grouped?e.group:e.event;
      D.validateOutboxEntry(entry);
      const end=grouped?e.endSeq:e.seq;
      total+=Buffer.byteLength(canonical(e),'utf8');
      need(total<=64*1024*1024&&e.seq===cursor+1&&Number.isSafeInteger(end)&&
        end===e.seq+D.eventsOf(entry).length-1&&end<=expectedEnd,'RETRY_READBACK_HISTORY');
      events.push(e);cursor=end;
    }
    need(rows.hasMore===(cursor<head),'RETRY_READBACK_HISTORY');
  }
  const checked=inspectBatchReadback({request:r,oldScope:row.oldScope,currentScope:now,reply:receipt,
    page:{...now,headSeq:head,hasMore:cursor<head,events}});
  need(checked.requestSha256===row.requestSha256,'RETRY_DIGEST');
  need(await inspect(expectedEnd)===head,'RETRY_READBACK_HEAD_CHANGED');check();
  const again=await readFrozenRequest({indexedDB,currentScope:now});check();
  need(again!==null&&canonical(again)===canonical(row),'RETRY_CHANGED');
  return {...checked,kind:'isolated-scoped-transport-readback-v1',envelopeSha256:row.envelopeSha256,
    observationSha256:row.observationSha256,baselineSha256:row.baselineSha256,
    observedHead:head,frozenRequestObserved:true,scopedReadTransportObserved:true,
    ...(lookupReceipt?{receiptState:'matched-exact'}:{}),
    authenticatedTransportVerified:false,readyForReplay:false,ackAuthorized:false};
}
// No caller-supplied receipt can substitute for a lookup in this path.
async function inspectFrozenReceiptLookup(options){
  return inspectFrozenTransportReadback({...options,lookupReceipt:true});
}
module.exports={retainFrozenRequest,readFrozenRequest,inspectFrozenReadback,inspectFrozenTransportReadback,inspectFrozenReceiptLookup};
