'use strict';
// Production camera/controller and capture journal; disposable IndexedDB-style
// adapters. No external network and no customer photos or accounts.
const assert=require('node:assert/strict');
const {File}=require('node:buffer');
const {createSession}=require('../sentlog/continuous-camera.js');
const {createService}=require('../sentlog/collaboration-photos.js');
const {createHash}=require('node:crypto');
const clone=x=>JSON.parse(JSON.stringify(x));
const gate=()=>{let release;const promise=new Promise(r=>release=r);return {promise,release};};
const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}throw Error('Background processing did not converge');};
const target={ownerId:'owner',projectId:'project',drawingId:'drawing',recordId:'damage',recordLabel:'ひび割れ-1',photoNames:[]};
function fixture({holdConversion=false,failOriginal=false,failShared=false}={}){
  const originals=new Map(),meta=new Map(),shared=new Map(),attached=new Map(),events=[];
  let json={version:1,inputs:{},operations:{},entries:{}},number=0,failedOriginal=failOriginal,failedShared=failShared;
  const conversionGate=gate();if(!holdConversion)conversionGate.release();
  const orig={
    async stageOriginal(did,id,file,metadata){
      if(failedOriginal)throw Error('Synthetic original quota exceeded');
      const key=did+':'+id,old=meta.get(key);
      if(old){assert.equal(old.photoAssociation.operationId,metadata.photoAssociation.operationId);return clone(old);}
      originals.set(key,file);
      const row={...clone(metadata),key,drawingId:did,photoId:id,size:file.size,type:file.type,photoAssociation:clone(metadata.photoAssociation)};
      meta.set(key,row);return clone(row);
    },
    async listMeta(did){return [...meta.values()].filter(x=>!did||x.drawingId===did).map(clone);},
    async getOriginal(did,id){return originals.get(did+':'+id)||null;},
    async getOriginalMeta(did,id){return clone(meta.get(did+':'+id)||null);},
    async updatePhotoAssociation(did,id,association){
      const key=did+':'+id,row=meta.get(key);assert(row);assert.equal(row.photoAssociation.operationId,association.operationId);
      row.photoAssociation=clone(association);return clone(row);
    },
    uniqueName:(name,existing)=>existing.has(name)?name.replace('.jpg','-2.jpg'):name
  };
  const storage={
    async get(id,did){return shared.get(did+':'+id)||null;},
    async put(id,blob,did){shared.set(did+':'+id,blob);},
    async make(original){events.push('convert:start');await conversionGate.promise;
      if(failedShared)throw Error('Synthetic shared decode failed');
      events.push('convert:end');return new Blob([await original.arrayBuffer()],{type:'image/jpeg'});},
    async digest(blob){return createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');}
  };
  const records={
    async checkTarget(t){assert.equal(t.recordId,target.recordId);},
    async attach(t,p){assert.equal(t.recordId,target.recordId);
      const prev=attached.get(p.id);
      if(prev)assert.deepEqual(prev,p);
      else attached.set(p.id,clone(p));}
  };
  const service=createService({originals:orig,shared:storage,records,
    now:()=>10000+number,uuid:()=>('id-'+(++number)),
    loadJournal:()=>clone(json),saveJournal:value=>{json=clone(value);},
    onChange:()=>{}});
  let images=0;
  const photos={
    prepareCapture:t=>service.prepare(t,{inputId:'continuousCamera'}),
    cancelCapture:intent=>service.cancelCapture(intent),
    registerStaged:(files,intent,onSettled)=>service.registerStaged(files,intent,onSettled),
    register:(files,intent)=>service.register(files,intent),
    retryPending:id=>service.retryPending(id)
  };
  const camera=createSession({target,photos,takePhoto:async()=>new File(['original'+(++images)],'shot-'+images+'.jpg',{type:'image/jpeg'})});
  return {camera,originals,meta,shared,attached,events,service,conversionGate,
    setOriginalFailure:v=>{failedOriginal=v;},setSharedFailure:v=>{failedShared=v;},
    journal:()=>clone(json)};
}
(async()=>{
  const first=fixture({holdConversion:true});
  const a=await first.camera.capture();
  assert.equal(a.status,'processing');assert.equal(a.originalSaved,true);
  assert.equal(first.camera.snapshot().busy,false);
  assert.equal(first.camera.snapshot().saved,0,'staging is not record completion');
  assert.equal(first.camera.snapshot().processing,1);
  assert.equal(first.originals.size,1,'original is durable before shutter release');
  const b=await first.camera.capture();
  assert.equal(b.status,'processing','second shutter can finish while first conversion is blocked');
  assert.notEqual(a.photoId,b.photoId);
  assert.equal(first.camera.snapshot().processing,2);
  assert.equal(first.originals.size,2);
  assert.equal(first.attached.size,0,'never invent record saves while processing');
  assert.equal(await first.camera.close(),true,'Done can close after all originals are durable');
  assert.equal(first.camera.snapshot().saved,0);
  first.conversionGate.release();
  await wait(()=>first.attached.size===2&&first.camera.snapshot().saved===2);
  assert.equal(first.camera.snapshot().pending,0);
  assert.equal(first.service.pendingSnapshot().length,0);
  assert.equal(first.meta.size,2);
  for(const [key,row] of first.meta)assert.equal(row.photoAssociation.status,'attached',key);

  const fail=fixture({failShared:true});
  const p=await fail.camera.capture();
  assert.equal(p.status,'processing');assert.equal(fail.originals.size,1);
  await wait(()=>fail.camera.snapshot().canRetry);
  assert.equal(fail.camera.snapshot().saved,0);
  assert.equal(fail.camera.snapshot().unsaved,false,'a failed JPEG must preserve the durable original');
  assert.equal(fail.service.pendingSnapshot().length,1);
  fail.setSharedFailure(false);
  const retried=await fail.camera.retry();
  assert.equal(retried.status,'attached');
  assert.equal(fail.camera.snapshot().saved,1);
  assert.equal(fail.originals.size,1,'recovery cannot replace or duplicate originals');
  assert.equal(fail.service.pendingSnapshot().length,0);

  const quota=fixture({failOriginal:true});
  const noOriginal=await quota.camera.capture();
  assert.equal(noOriginal.status,'pending');assert.equal(noOriginal.originalSaved,false);
  assert.equal(quota.camera.snapshot().unsaved,true);
  assert.equal(await quota.camera.close(),false,'never close and lose a non-durable original');
  assert.equal(quota.originals.size,0);
  quota.setOriginalFailure(false);
  const q=await quota.camera.retry();
  assert.equal(q.status,'attached');assert.equal(quota.originals.size,1);
  assert.equal(await quota.camera.close(),true);

  console.log('PASS original-first multi-photo: blocked conversion still allows second shutter, honest pending status, durable originals, close safety, shared retry, quota failure');
})().catch(error=>{console.error(error);process.exitCode=1;});
