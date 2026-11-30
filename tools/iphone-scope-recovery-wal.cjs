/* Development-only WAL evidence scanner. No app wiring or migration.
 * Scan every physically retained WAL/control/editor file row, including
 * unrelated/ambiguous project rows (no destructive ownership inference).
 * Return fingerprints and counts only; not a file completeness certificate.
 * Blob content is hashed in bounded slices after the readonly transaction.
 * A second snapshot detects changes. This is not an atomic cross-DB proof.
 */
'use strict';
const {createHash}=require('node:crypto');
const DB='surveyFieldNoteDB',VERSION=2,JOURNAL='sentlog_delta_journal_v1',CONTROL='sentlog_delta_control_v1',FILES='files';
const scopeKeys=['ownerId','projectId','deviceId'];
const valid=x=>typeof x==='string'&&x.length>0&&x.length<=512;
const same=(a,b)=>!!a&&!!b&&scopeKeys.every(k=>valid(a[k])&&a[k]===b[k]);
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
async function openExisting(factory){
  need(typeof factory?.databases==='function','WAL_UNAVAILABLE','Cannot inspect existing database safely');
  need((await factory.databases()).some(x=>x.name===DB&&x.version===VERSION),'WAL_MISSING','Existing WAL database not found');
  return new Promise((resolve,reject)=>{
    let failed=false;const q=factory.open(DB,VERSION);
    const fail=error=>{failed=true;reject(error);};
    q.onupgradeneeded=()=>{try{q.transaction.abort();}catch{}fail(Object.assign(Error('Database changed'),{code:'WAL_CHANGED'}));};
    q.onblocked=()=>fail(Object.assign(Error('Database blocked'),{code:'WAL_CHANGED'}));
    q.onerror=()=>fail(q.error||Error('WAL open failed'));
    q.onsuccess=()=>{const db=q.result;if(failed){db.close();return;}
      if(![JOURNAL,CONTROL,FILES].every(s=>db.objectStoreNames.contains(s))){db.close();fail(Object.assign(Error('Missing WAL store'),{code:'WAL_MISSING'}));return;}
      db.onversionchange=()=>db.close();resolve(db);};
  });
}
const limits={rows:20000,text:64*1024*1024,blob:1024*1024*1024,objects:2000000};
// Tagged serialization: distinguish actual Blob bytes from lookalike JSON,
// preserve undefined fields and key types; reject unsupported structured data.
function capture(value,budget,blobs,depth=0){
  need(depth<=64&&++budget.objects<=limits.objects,'WAL_LIMIT','WAL structure exceeds inspection limit');
  if(value instanceof Blob){
    budget.blob+=value.size;need(budget.blob<=limits.blob,'WAL_LIMIT','WAL binary inspection limit exceeded');
    const index=blobs.push(value)-1;
    return ['blob',index,value.size,value.type,value.name??null,value.lastModified??null];
  }
  if(value===undefined)return ['undefined'];
  if(value===null||typeof value==='boolean'||typeof value==='string'||typeof value==='number'){
    need(typeof value!=='number'||Number.isFinite(value),'WAL_FORMAT','Nonfinite WAL number');
    if(typeof value==='string'){budget.text+=Buffer.byteLength(value);need(budget.text<=limits.text,'WAL_LIMIT','WAL text exceeds inspection limit');}
    return [typeof value,typeof value==='number'&&Object.is(value,-0)?'-0':value];
  }
  need(value&&typeof value==='object','WAL_FORMAT','Unsupported WAL data type');
  if(Array.isArray(value)){
    need(Object.keys(value).length===value.length,'WAL_FORMAT','Sparse or extended array');
    return ['array',value.map(x=>capture(x,budget,blobs,depth+1))];
  }
  need(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null,'WAL_FORMAT','Unsupported WAL object');
  return ['object',Object.keys(value).sort().map(k=>{
    budget.text+=Buffer.byteLength(k);need(budget.text<=limits.text,'WAL_LIMIT','WAL keys exceed inspection limit');
    return [k,capture(value[k],budget,blobs,depth+1)];})];
}
async function snapshot(factory,old,localProjectId,check){
  check();const db=await openExisting(factory);
  try{
    check();
    const captured=await new Promise((resolve,reject)=>{
      const tx=db.transaction([JOURNAL,CONTROL,FILES],'readonly');
      const budget={rows:0,text:0,blob:0,objects:0},blobs=[],rows=[],ids=new Set();
      let binding,claim,clock,prevSeq=0,walRows=0,retentionRows=0,fileRows=0,originalBlobRows=0,originalOtherRows=0,originalBlobBytes=0,error;
      const fail=e=>{error=e;try{tx.abort();}catch{}};
      function add(store,key,value){
        need(++budget.rows<=limits.rows,'WAL_LIMIT','Too many retained rows');
        need(typeof key==='string'||Number.isSafeInteger(key),'WAL_FORMAT','Unsupported row key');
        rows.push([store,capture(key,budget,blobs),capture(value,budget,blobs)]);
      }
      // Sequential cursors produce deterministic order, independent of callback interleaving.
      const control=tx.objectStore(CONTROL),log=tx.objectStore(JOURNAL);
      function scanFiles(){
        const q=tx.objectStore(FILES).openCursor();
        q.onsuccess=()=>{try{
          check();const item=q.result;if(!item)return;
          fileRows++;const value=item.value;
          // No ownership inference from a drawing identifier. Include ALL
          // file-store rows, also workspace metadata and unknown key formats.
          if(typeof item.key==='string'&&/^(?:background:|photo:|dxf:)/.test(item.key)){
            if(value instanceof Blob){originalBlobRows++;originalBlobBytes+=value.size;}
            else originalOtherRows++;
          }
          add(FILES,item.key,value);item.continue();
        }catch(e){fail(e);}};
      }
      const a=control.openCursor();
      a.onsuccess=()=>{try{
        check();const item=a.result;
        if(!item){
          need(binding?.version===1&&binding.kind==='binding'&&binding.localProjectId===localProjectId&&same(binding.scope,old)&&
            valid(binding.id)&&valid(binding.baselineId)&&binding.phase==='active'&&Number.isSafeInteger(binding.ackedSeq)&&
            Number.isSafeInteger(binding.cutoffSeq)&&binding.cutoffSeq>=0&&binding.ackedSeq>=binding.cutoffSeq&&
            Number.isSafeInteger(clock)&&clock>=binding.ackedSeq,'WAL_SCOPE','Active old binding and clock not confirmed');
          if(claim)need(claim.version===1&&claim.kind==='claim'&&claim.localProjectId===localProjectId&&same(claim.scope,old)&&
            valid(claim.id)&&Array.isArray(claim.rowIds),'WAL_SCOPE','Claim is not bound to old scope');
          const q=log.openCursor();
          q.onsuccess=()=>{try{
            check();const item=q.result;if(!item){scanFiles();return;}
            const row=item.value;
            const intent=row?.kind==='sentlog-app-intent',retention=row?.kind==='sentlog-file-retention';
            need((intent||retention)&&row.version===1&&valid(row.id)&&!ids.has(row.id)&&
              Number.isSafeInteger(row.seq)&&row.seq===item.key&&row.seq>prevSeq&&row.seq<=clock&&
              Array.isArray(row.projectIds)&&Array.isArray(row.drawingIds)&&Array.isArray(row.files)&&
              (intent?Array.isArray(row.changes):Array.isArray(row.resolvedProjectIds)&&Array.isArray(row.proofs)),
              'WAL_FORMAT','Invalid or duplicate retained intent');
            prevSeq=row.seq;ids.add(row.id);if(intent)walRows++;else retentionRows++;
            add(JOURNAL,item.key,row);item.continue();
          }catch(e){fail(e);}};
          return;
        }
        if(item.key==='binding:'+localProjectId)binding=item.value;
        if(item.key==='claim:'+localProjectId)claim=item.value;
        if(item.key==='clock')clock=item.value;
        add(CONTROL,item.key,item.value);item.continue();
      }catch(e){fail(e);}};
      tx.oncomplete=()=>resolve({rows,blobs,budget,walRows,retentionRows,fileRows,originalBlobRows,originalOtherRows,originalBlobBytes,bindingId:binding.id,baselineId:binding.baselineId,clock,ackedSeq:binding.ackedSeq,claimId:claim?.id??null});
      tx.onabort=()=>reject(error||tx.error||Error('Readonly WAL transaction aborted'));
      tx.onerror=()=>{};
    });
    const h=createHash('sha256');
    for(const row of captured.rows){check();h.update(JSON.stringify(row)+'\n');}
    for(let i=0;i<captured.blobs.length;i++){
      const blob=captured.blobs[i],b=createHash('sha256');
      for(let start=0;start<blob.size;start+=1024*1024){
        check();const bytes=await blob.slice(start,start+1024*1024).arrayBuffer();check();
        b.update(Buffer.from(bytes));
      }
      h.update(JSON.stringify([i,b.digest('hex')])+'\n');
    }
    check();
    return {sha256:h.digest('hex'),walRows:captured.walRows,retentionRows:captured.retentionRows,fileRows:captured.fileRows,
      originalBlobRows:captured.originalBlobRows,originalOtherRows:captured.originalOtherRows,originalBlobBytes:captured.originalBlobBytes,
      rows:captured.budget.rows,blobBytes:captured.budget.blob,
      blobCount:captured.blobs.length,bindingId:captured.bindingId,baselineId:captured.baselineId,
      clock:captured.clock,ackedSeq:captured.ackedSeq,claimId:captured.claimId};
  }finally{db.close();}
}
async function inspectRetainedWal({indexedDB,oldScope,scope,localProjectId,currentScope,signal,baselineId}={}){
  need(scopeKeys.every(k=>valid(oldScope?.[k])&&valid(scope?.[k]))&&oldScope.ownerId===scope.ownerId&&
    oldScope.projectId===scope.projectId&&oldScope.deviceId!==scope.deviceId&&valid(localProjectId)&&valid(baselineId)&&
    typeof currentScope==='function','WAL_SCOPE','Invalid recovery scope');
  const old={...oldScope},current={...scope};
  const check=()=>need(!signal?.aborted&&same(current,currentScope()),'WAL_SCOPE_CHANGED','Current recovery scope changed');
  const a=await snapshot(indexedDB,old,localProjectId,check);
  need(a.baselineId===baselineId,'WAL_SCOPE','Binding baseline changed');
  const b=await snapshot(indexedDB,old,localProjectId,check);
  need(a.sha256===b.sha256,'WAL_CHANGED','Retained WAL or control rows changed');
  check();
  return {...a,kind:'retained-wal-inspection',oldScope:old,currentScope:current,localProjectId,
    retainedRowsReadVerified:true,editorFileRowsReadVerified:true,walVerified:false,originalFilesVerified:false,deviceOwnershipVerified:false,readyForReplay:false};
}
module.exports={inspectRetainedWal};
