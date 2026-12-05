'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
if(!globalThis.crypto?.subtle)globalThis.crypto=webcrypto;
const {openApplication,createInstallerHarness,DRAWING}=require('./helpers/delta_recovery_fixture.cjs');
const C=require('../sentlog/record-collaboration.js'),D=require('../sentlog/delta-sync-core.js');
const Shadow=require('../sentlog/delta-sync-recovery-shadow.js');
const {readRecoverySource}=require('../tools/iphone-scope-recovery-disk.cjs');
const oldScope={ownerId:'ledger-owner',projectId:'ledger-project',deviceId:'ledger-old-device'};
const scope={...oldScope,deviceId:'ledger-current-device'},localProjectId='ledger-local';
const copy=x=>structuredClone(x),same=(a,b)=>assert.deepEqual(copy(a),copy(b));

async function fixture(){
  const record=C.upgrade({id:'damage',memo:'before',photos:[]});
  const snapshot={project:{id:localProjectId,name:'Synthetic ledger',collaborationVersion:1,drawings:[{id:'drawing',name:'Drawing'}]},
    drawings:[{meta:{id:'drawing',name:'Drawing'},state:{shapes:[record],scale:100}}]};
  const app=await openApplication({snapshot});
  const installer=await createInstallerHarness({app,scope:oldScope,localProjectId,baseline:snapshot,baselineRevision:1,currentRevision:1});
  await installer.run();
  const source=await readRecoverySource(app.factory,oldScope),baselineId=source.envelope.provenance.baseline.baselineId;
  const ledger=(factory=app.factory)=>Shadow.createLedger({indexedDB:factory,oldScope,scope,localProjectId,baselineId,
    currentScope:()=>scope,authGeneration:()=>1});
  return {app,installer,source,ledger};
}
async function write(app,memo){
  const drawing=JSON.parse(app.records.getItem(DRAWING+'drawing'));drawing.shapes[0].memo=memo;
  app.records.setItem(DRAWING+'drawing',JSON.stringify(drawing));await app.records.settled();
}
function preview(app,stage){
  const shadow=stage?.payload.shadow,last=shadow?.claims.at(-1);
  return app.records.deltaJournal.previewRecoveryClaims({scope:oldScope,localProjectId,validate:()=>true,
    ...(shadow?.throughSeq!==null&&shadow?.throughSeq!==undefined?{afterSeq:shadow.throughSeq}:{}),
    ...(last?{replayBaseline:{before:last.after,after:shadow.normalizedAfter},
      metadataRecords:shadow.normalizedAfter?.metadataRecords||{}}:{})});
}
async function ledgerRows(factory){
  if(!(await factory.databases()).some(db=>db.name==='sentlog-recovery-shadow-v1'))return {stages:[],heads:[]};
  const db=await new Promise((resolve,reject)=>{const q=factory.open('sentlog-recovery-shadow-v1',1);
    q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction(['stages','heads'],'readonly'),out={};
    for(const name of ['stages','heads'])tx.objectStore(name).getAll().onsuccess=e=>{out[name]=e.target.result;};
    tx.oncomplete=()=>resolve(out);tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
}

test('real preview freezes a first claim without reserving WAL and preserves its IDs across restart plus later input',async()=>{
  const f=await fixture();let ledger=f.ledger();
  try{
    await write(f.app,'first saved edit');const originalDisk=await f.app.durable();
    const firstPreview=await preview(f.app),repeatPreview=await preview(f.app);
    same(firstPreview.claims,repeatPreview.claims);assert.equal(firstPreview.claims.length,1);
    assert.match(firstPreview.claims[0].id,/^claim:recovery:[a-f0-9]{64}$/);
    const first=await ledger.prepare({source:f.source,preview:firstPreview});
    assert.equal(first.revision,1);assert.equal(first.previousId,null);assert.equal(first.payload.shadow.ackAuthorized,false);
    assert.ok(first.payload.shadow.state.outbox.length>0);
    const frozenUnits=copy(first.payload.shadow.state.outbox),frozenClaims=copy(first.payload.shadow.claims);
    same(await f.app.durable(),originalDisk);same(await readRecoverySource(f.app.factory,oldScope),f.source);
    ledger.close();const restarted=await f.app.restart();ledger=f.ledger();
    same(await ledger.current(),first);
    await write(restarted,'second saved edit after restart');const continuedDisk=await restarted.durable();
    const nextPreview=await preview(restarted,first);
    assert.equal(nextPreview.afterSeq,first.payload.shadow.throughSeq);assert.equal(nextPreview.claims.length,1);
    assert.notEqual(nextPreview.claims[0].id,firstPreview.claims[0].id);
    same(nextPreview.claims[0].replayBaseline.after,first.payload.shadow.normalizedAfter);
    const second=await ledger.prepare({source:await readRecoverySource(restarted.factory,oldScope),preview:nextPreview});
    assert.equal(second.revision,2);assert.equal(second.previousId,first.id);
    same(second.payload.shadow.claims.slice(0,1),frozenClaims);
    same(second.payload.shadow.state.outbox.slice(0,frozenUnits.length),frozenUnits);
    assert.equal(second.payload.shadow.claims.length,2);
    assert.ok(second.payload.shadow.state.outbox.length>frozenUnits.length);
    assert.equal(new Set(second.payload.shadow.claims.flatMap(claim=>claim.rowIds)).size,
      second.payload.shadow.claims.flatMap(claim=>claim.rowIds).length);
    for(const [key,record]of Object.entries(first.payload.shadow.state.records)){
      const [drawingId]=JSON.parse(key);
      D.diffRecord(record,second.payload.shadow.state.records[key],{eventId:'verify-only',drawingId,projectId:oldScope.projectId,deviceId:oldScope.deviceId});
    }
    // Legacy textarea edits are normalized to preserved comments, so the new
    // text appends exactly once while the earlier observations remain visible.
    assert.equal(second.payload.shadow.normalizedAfter.drawings[0].state.shapes[0].memo,
      'before\n\nfirst saved edit\n\nsecond saved edit after restart');
    same(await restarted.durable(),continuedDisk);same(await readRecoverySource(restarted.factory,oldScope),f.source);
    const stored=await ledgerRows(restarted.factory);assert.equal(stored.stages.length,2);assert.equal(stored.heads.length,1);
    same(stored.stages.find(row=>row.id===first.id),first);assert.equal(stored.heads[0].id,second.id);
  }finally{ledger.close();f.installer.close();}
});

test('an existing original claim is preserved exactly while later editor rows form a separate continued claim',async()=>{
  const f=await fixture(),ledger=f.ledger();
  try{
    await write(f.app,'reserved original');
    const originalClaim=await f.app.records.deltaJournal.claim({scope:oldScope,localProjectId});
    await write(f.app,'later unclaimed');const disk=await f.app.durable();
    const firstPreview=await preview(f.app);same(firstPreview.claims,[originalClaim]);
    const first=await ledger.prepare({source:f.source,preview:firstPreview});
    same(first.payload.shadow.claims,[originalClaim]);
    const continuation=await preview(f.app,first);assert.equal(continuation.claims.length,1);
    assert.ok(continuation.claims[0].throughSeq>originalClaim.throughSeq);
    assert.ok(continuation.claims[0].rowIds.every(id=>!originalClaim.rowIds.includes(id)));
    const second=await ledger.prepare({source:f.source,preview:continuation});
    same(second.payload.shadow.claims[0],originalClaim);
    same(await f.app.records.deltaJournal.claim({scope:oldScope,localProjectId}),originalClaim);
    same(await f.app.durable(),disk);same(await readRecoverySource(f.app.factory,oldScope),f.source);
  }finally{ledger.close();f.installer.close();}
});

test('two tabs racing distinct previews save exactly one stage; the loser cannot replace frozen event IDs',async()=>{
  const f=await fixture(),a=f.ledger(),b=f.ledger();
  try{
    await write(f.app,'first racing preview');const first=await preview(f.app);
    await write(f.app,'second racing preview');const second=await preview(f.app),disk=await f.app.durable();
    assert.notEqual(first.claims[0].id,second.claims[0].id);
    const result=await Promise.allSettled([a.prepare({source:f.source,preview:first}),b.prepare({source:f.source,preview:second})]);
    assert.equal(result.filter(row=>row.status==='fulfilled').length,1);
    assert.equal(result.find(row=>row.status==='rejected').reason.code,'RECOVERY_SHADOW_CHANGED');
    const winner=result.find(row=>row.status==='fulfilled').value;
    same(await a.current(),winner);same(await b.current(),winner);
    const stored=await ledgerRows(f.app.factory);assert.equal(stored.stages.length,1);assert.equal(stored.heads[0].id,winner.id);
    const stale=result[0].status==='rejected'?first:second;
    await assert.rejects(a.prepare({source:f.source,preview:stale}),
      error=>['RECOVERY_SHADOW_PREVIEW','RECOVERY_SHADOW_SOURCE'].includes(error.code));
    same(await a.current(),winner);same(await f.app.durable(),disk);same(await readRecoverySource(f.app.factory,oldScope),f.source);
  }finally{a.close();b.close();f.installer.close();}
});

test('changed original evidence and downgraded durability cannot advance the immutable shadow head',async()=>{
  const f=await fixture(),ledger=f.ledger();let unsafe;
  try{
    await write(f.app,'protected first');const first=await ledger.prepare({source:f.source,preview:await preview(f.app)});
    await write(f.app,'protected second');const later=await preview(f.app,first),disk=await f.app.durable();
    const changed=copy(later);changed.rowEvidence.find(row=>row.id===first.payload.rowEvidence[0].id).sha256='0'.repeat(64);
    await assert.rejects(ledger.prepare({source:f.source,preview:changed}),{code:'RECOVERY_SHADOW_SOURCE'});
    same(await ledger.current(),first);
    const factory={databases:()=>f.app.factory.databases(),open(...args){
      const q=f.app.factory.open(...args);q.addEventListener('success',()=>{
        const db=q.result,transaction=db.transaction.bind(db);
        db.transaction=(names,mode,options)=>transaction(names,mode,mode==='readwrite'?{durability:'relaxed'}:options);
      });return q;
    }};
    unsafe=f.ledger(factory);
    await assert.rejects(unsafe.prepare({source:f.source,preview:later}),{code:'RECOVERY_SHADOW_DURABILITY'});
    same(await ledger.current(),first);assert.equal((await ledgerRows(f.app.factory)).stages.length,1);
    same(await f.app.durable(),disk);same(await readRecoverySource(f.app.factory,oldScope),f.source);
  }finally{unsafe?.close();ledger.close();f.installer.close();}
});
