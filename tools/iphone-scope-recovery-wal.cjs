/* Read-only WAL evidence scanner. No migration or source-store mutation.
 * Scan every retained WAL/control row. Live binary files may be scoped only
 * with current workspace ownership plus the old replica/baseline references;
 * ambiguous keys and every retained WAL file reference remain included.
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
// The budget limits retained metadata and the size of each in-flight read,
// not the total bytes on a device. Blob handles do not materialize their bytes.
const limits={rows:20000,text:64*1024*1024,objects:2000000,block:1024*1024};
const WORKSPACE='__sentlog_record__:surveyFieldNoteWorkspaceV1';
function bytesTotal(budget,size){
  need(Number.isSafeInteger(size)&&size>=0&&Number.isSafeInteger(budget.blob+size),
    'WAL_LIMIT','Binary byte count cannot be represented safely');budget.blob+=size;
}
function selectionFor(raw,localProjectId,additionalDrawingIds){
  const selection={version:1,localProjectId,scoped:false,owners:[],drawingIds:[],fileKeys:[]};
  if(additionalDrawingIds===null)return selection;
  need(Array.isArray(additionalDrawingIds)&&additionalDrawingIds.length<=limits.rows&&additionalDrawingIds.every(valid),
    'WAL_SCOPE','Invalid original drawing selection');
  try{
    if(typeof raw==='string')need(Buffer.byteLength(raw)<=limits.text,'WAL_LIMIT','Workspace exceeds inspection budget');
    const workspace=typeof raw==='string'?JSON.parse(raw):null,projects=workspace?.projects;
    if(!Array.isArray(projects)||!projects.every(p=>valid(p?.id)&&Array.isArray(p.drawings)&&p.drawings.every(d=>valid(d?.id)))||
      new Set(projects.map(p=>p.id)).size!==projects.length||!projects.some(p=>p.id===localProjectId))return selection;
    const owners=new Map(),drawings=new Set(additionalDrawingIds);
    for(const project of projects)for(const drawing of project.drawings){
      if(owners.has(drawing.id))owners.set(drawing.id,null);else owners.set(drawing.id,project.id);
      if(project.id===localProjectId)drawings.add(drawing.id);
      need(owners.size<=limits.rows&&drawings.size<=limits.rows,'WAL_LIMIT','Drawing ownership exceeds inspection budget');
    }
    need(owners.size<=limits.rows&&drawings.size<=limits.rows,'WAL_LIMIT','Drawing ownership exceeds inspection budget');
    selection.scoped=true;selection.owners=[...owners].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
    selection.drawingIds=[...drawings].sort();return selection;
  }catch(error){if(error?.code)throw error;return selection;}
}
function scopeFilter(selection){
  if(!selection?.scoped)return {outsideFile:()=>false,outsideOriginal:()=>false};
  const owners=new Map(selection.owners),drawings=new Set(selection.drawingIds),files=new Set(selection.fileKeys);
  const outsideDrawing=id=>owners.has(id)&&owners.get(id)!==null&&owners.get(id)!==selection.localProjectId&&!drawings.has(id);
  function outsideFile(key){
    if(typeof key!=='string'||files.has(key))return false;
    if(key.startsWith('background:'))return outsideDrawing(key.slice('background:'.length));
    if(key.startsWith('dxf:'))return outsideDrawing(key.slice('dxf:'.length));
    if(!key.startsWith('photo:'))return false;
    // IDs may themselves contain ':'. Include a key if ANY known matching
    // drawing belongs to this scope or has ambiguous ownership.
    const value=key.slice(6);let found=false;
    for(let end=value.indexOf(':');end>=0;end=value.indexOf(':',end+1)){
      const drawing=value.slice(0,end);
      if(owners.has(drawing)||drawings.has(drawing)){
        found=true;if(!outsideDrawing(drawing))return false;
      }
    }
    return found;
  }
  return {outsideFile,outsideOriginal(key,meta,size){
    return !!(meta?.valid&&Number.isSafeInteger(size)&&size>0&&meta.size===size&&
      meta.projectId===owners.get(meta.drawingId)&&outsideDrawing(meta.drawingId)&&!files.has('photo:'+key));
  }};
}
async function hashCaptured(captured,check,readError){
  const h=createHash('sha256'),hashes=[];let maxReadBytes=0,blocks=0;
  for(const row of captured.rows){check();h.update(JSON.stringify(row)+'\n');}
  captured.rows.length=0;
  const count=captured.blobs.length;
  for(let index=0;index<count;index++){
    const blob=captured.blobs[index],b=createHash('sha256');
    for(let start=0;start<blob.size;start+=limits.block){
      check();const end=Math.min(start+limits.block,blob.size),data=await blob.slice(start,end).arrayBuffer();check();
      need(data.byteLength===end-start,readError,'Incomplete retained byte read');
      maxReadBytes=Math.max(maxReadBytes,data.byteLength);b.update(Buffer.from(data));
      // Yield between bounded runs even when cached Blob reads resolve as
      // microtasks, so cancellation and foreground UI work can be delivered.
      if(++blocks%32===0){await new Promise(resolve=>setTimeout(resolve,0));check();}
    }
    const hash=b.digest('hex');hashes.push(hash);h.update(JSON.stringify([index,hash])+'\n');
    captured.blobs[index]=null;
  }
  check();return {sha256:h.digest('hex'),hashes,blobCount:count,maxReadBytes};
}
// Tagged serialization: distinguish actual Blob bytes from lookalike JSON,
// preserve undefined fields and key types; reject unsupported structured data.
function capture(value,budget,blobs,depth=0){
  need(depth<=64&&++budget.objects<=limits.objects,'WAL_LIMIT','WAL structure exceeds inspection limit');
  if(value instanceof Blob){
    bytesTotal(budget,value.size);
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
async function snapshot(factory,old,localProjectId,check,additionalDrawingIds=null){
  check();const db=await openExisting(factory);
  try{
    check();
    const captured=await new Promise((resolve,reject)=>{
      const tx=db.transaction([JOURNAL,CONTROL,FILES],'readonly');
      const budget={rows:0,text:0,blob:0,objects:0},blobs=[],rows=[],ids=new Set(),sharedPhotos=[],drawingFiles=[],drawingStates=new Map();
      let workspaceRaw=null,selection,filter;const fileKeys=new Set(),walDrawingIds=new Set();
      let unknownFileReference=false;
      let excludedForeignFiles=0,excludedForeignBlobBytes=0;
      let binding,claim,clock,prevSeq=0,walRows=0,retentionRows=0,fileRows=0,originalBlobRows=0,originalOtherRows=0,originalBlobBytes=0,error;
      let pendingProjectIntents=0,ambiguousPendingIntents=0;const foreignPending=[];
      const fail=e=>{error=e;try{tx.abort();}catch{}};
      function add(store,key,value){
        need(++budget.rows<=limits.rows,'WAL_LIMIT','Too many retained rows');
        need(typeof key==='string'||Number.isSafeInteger(key),'WAL_FORMAT','Unsupported row key');
        rows.push([store,capture(key,budget,blobs),capture(value,budget,blobs)]);
      }
      // Sequential cursors produce deterministic order, independent of callback interleaving.
      const control=tx.objectStore(CONTROL),log=tx.objectStore(JOURNAL);
      function scanFiles(){
        if(selection.scoped){
          if(unknownFileReference)selection.scoped=false;
          else selection.drawingIds=[...new Set([...selection.drawingIds,...walDrawingIds])].sort();
          need(selection.drawingIds.length<=limits.rows,'WAL_LIMIT','Retained drawing references exceed inspection budget');
        }
        selection.fileKeys=[...fileKeys].sort();filter=scopeFilter(selection);
        if(selection.scoped)rows.push(['file-selection',selection]);
        const q=tx.objectStore(FILES).openCursor();
        q.onsuccess=()=>{try{
          check();const item=q.result;if(!item)return;
          fileRows++;const value=item.value;
          if(filter.outsideFile(item.key)){
            need(++budget.rows<=limits.rows,'WAL_LIMIT','Too many retained rows');
            rows.push([FILES,capture(item.key,budget,blobs),['excluded-proven-foreign-file']]);
            excludedForeignFiles++;
            if(value instanceof Blob){need(Number.isSafeInteger(excludedForeignBlobBytes+value.size),'WAL_LIMIT','Excluded byte count overflow');
              excludedForeignBlobBytes+=value.size;}
            item.continue();return;
          }
          // Workspace, unknown formats, ambiguous ownership and any WAL
          // reference remain included. Nothing is deleted or rewritten.
          if(typeof item.key==='string'&&/^(?:background:|photo:|dxf:)/.test(item.key)){
            if(value instanceof Blob){originalBlobRows++;originalBlobBytes+=value.size;}
            else originalOtherRows++;
          }
          add(FILES,item.key,value);
          if(item.key===WORKSPACE)workspaceRaw=value;
          if(typeof item.key==='string'&&item.key.startsWith('__sentlog_record__:surveyFieldNoteDrawingV1:'))
            drawingStates.set(item.key.slice('__sentlog_record__:surveyFieldNoteDrawingV1:'.length),value);
          if(typeof item.key==='string'&&item.key.startsWith('background:')&&value instanceof Blob)
            drawingFiles.push({key:item.key,size:value.size,blobIndex:blobs.length-1});
          if(typeof item.key==='string'&&item.key.startsWith('photo:')&&value instanceof Blob)
            sharedPhotos.push({key:item.key,size:value.size,blobIndex:blobs.length-1});
          item.continue();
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
            prevSeq=row.seq;ids.add(row.id);if(intent){
              walRows++;
              // ackedSeq is the editor-to-replica projection boundary, NOT a
              // server receipt. A later intent might not yet be in the replica
              // outbox. Do not draft a partial migration while it is unresolved.
              if(row.seq>binding.ackedSeq){
                if(!row.projectIds.length||!row.projectIds.every(valid))ambiguousPendingIntents++;
                else if(row.projectIds.includes(localProjectId))pendingProjectIntents++;
                else foreignPending.push({projectIds:row.projectIds,drawingIds:row.drawingIds});
              }
            }else retentionRows++;
            // Composite photo keys may exceed the individual ID length.
            // Unclassified references disable exclusion instead of guessing.
            for(const file of row.files){
              if(typeof file?.key==='string'&&file.key.length)fileKeys.add(file.key);
              else unknownFileReference=true;
            }
            for(const id of row.drawingIds)if(valid(id))walDrawingIds.add(id);
            need(fileKeys.size<=limits.rows,'WAL_LIMIT','Retained file references exceed inspection budget');
            need(walDrawingIds.size<=limits.rows,'WAL_LIMIT','Retained drawing references exceed inspection budget');
            add(JOURNAL,item.key,row);item.continue();
          }catch(e){fail(e);}};
          return;
        }
        if(item.key==='binding:'+localProjectId)binding=item.value;
        if(item.key==='claim:'+localProjectId)claim=item.value;
        if(item.key==='clock')clock=item.value;
        add(CONTROL,item.key,item.value);item.continue();
      }catch(e){fail(e);}};
      tx.oncomplete=()=>resolve({rows,blobs,budget,selection,excludedForeignFiles,excludedForeignBlobBytes,sharedPhotos,drawingFiles,drawingStates,workspaceRaw,walRows,retentionRows,fileRows,originalBlobRows,originalOtherRows,originalBlobBytes,pendingProjectIntents,ambiguousPendingIntents,foreignPending,bindingId:binding.id,baselineId:binding.baselineId,clock,ackedSeq:binding.ackedSeq,claimId:claim?.id??null});
      tx.onabort=()=>reject(error||tx.error||Error('Readonly WAL transaction aborted'));
      tx.onerror=()=>{};
      // The workspace and WAL selection are read in the SAME transaction as
      // all captured handles; selection cannot race a drawing reassignment.
      const workspace=tx.objectStore(FILES).get(WORKSPACE);
      workspace.onsuccess=()=>{try{workspaceRaw=workspace.result;selection=selectionFor(workspaceRaw,localProjectId,additionalDrawingIds);}
        catch(e){fail(e);}};
    });
    const hashed=await hashCaptured(captured,check,'WAL_READ'),blobHashes=hashed.hashes;
    check();
    // The editor stores its durable workspace and drawing JSON alongside
    // the files. Do not infer drawing ownership from a Blob key alone.
    let drawingMetadata=null,foreignOwnership=null;
    try{
      const ws=typeof captured.workspaceRaw==='string'?JSON.parse(captured.workspaceRaw):null;
      // A pending row claiming a different project may still refer to a
      // drawing in the recovery project. Only treat it as unrelated when
      // the durable workspace independently confirms its drawing ownership.
      if(Array.isArray(ws?.projects)&&ws.projects.every(p=>valid(p?.id)&&Array.isArray(p.drawings)&&p.drawings.every(d=>valid(d?.id)))&&
        new Set(ws.projects.map(p=>p.id)).size===ws.projects.length&&ws.projects.some(p=>p.id===localProjectId)){
        const owners=new Map();
        for(const p of ws.projects)for(const d of p.drawings){
          if(owners.has(d.id))owners.set(d.id,null);else owners.set(d.id,p.id);
        }
        foreignOwnership={owners,projects:new Set(ws.projects.map(p=>p.id))};
      }
      const projects=Array.isArray(ws?.projects)?ws.projects.filter(p=>p?.id===localProjectId):[];
      if(projects.length===1&&Array.isArray(projects[0].drawings)){
        const ids=projects[0].drawings.map(x=>x?.id);
        if(ids.every(valid)&&new Set(ids).size===ids.length&&ws.projects.every(p=>p===projects[0]||
          (Array.isArray(p?.drawings)&&!p.drawings.some(x=>ids.includes(x?.id))))){
          drawingMetadata=projects[0].drawings.map(meta=>{
            const raw=captured.drawingStates.get(meta.id),state=typeof raw==='string'?JSON.parse(raw):null;
            return {id:meta.id,meta,state:state&&Array.isArray(state.shapes)?{
              sourceType:state.sourceType??null,fileName:state.fileName??null,pageReplacements:state.pageReplacements??null
            }:null};
          });
        }
      }
    }catch{drawingMetadata=null;foreignOwnership=null;}
    let ambiguousPendingIntents=captured.ambiguousPendingIntents;
    for(const row of captured.foreignPending){
      const declared=new Set(row.projectIds);
      const proven=foreignOwnership&&row.drawingIds.length>0&&row.projectIds.every(id=>foreignOwnership.projects.has(id))&&
        row.drawingIds.every(id=>valid(id)&&declared.has(foreignOwnership.owners.get(id)));
      if(!proven)ambiguousPendingIntents++;
    }
    return {sha256:hashed.sha256,drawingMetadata,drawingFileInventory:captured.drawingFiles.map(({key,size,blobIndex})=>({key,size,sha256:blobHashes[blobIndex]})),sharedPhotoInventory:captured.sharedPhotos.map(({key,size,blobIndex})=>({key,size,sha256:blobHashes[blobIndex]})),walRows:captured.walRows,retentionRows:captured.retentionRows,fileRows:captured.fileRows,
      pendingProjectIntents:captured.pendingProjectIntents,ambiguousPendingIntents,
      originalBlobRows:captured.originalBlobRows,originalOtherRows:captured.originalOtherRows,originalBlobBytes:captured.originalBlobBytes,
      rows:captured.budget.rows,blobBytes:captured.budget.blob,
      blobCount:hashed.blobCount,maxReadBytes:hashed.maxReadBytes,fileSelection:captured.selection,
      excludedForeignFiles:captured.excludedForeignFiles,excludedForeignBlobBytes:captured.excludedForeignBlobBytes,
      bindingId:captured.bindingId,baselineId:captured.baselineId,
      clock:captured.clock,ackedSeq:captured.ackedSeq,claimId:captured.claimId};
  }finally{db.close();}
}
function walOptions({indexedDB,oldScope,scope,localProjectId,currentScope,signal,baselineId,relevantDrawingIds=null}={}){
  need(scopeKeys.every(k=>valid(oldScope?.[k])&&valid(scope?.[k]))&&oldScope.ownerId===scope.ownerId&&
    oldScope.projectId===scope.projectId&&oldScope.deviceId!==scope.deviceId&&valid(localProjectId)&&valid(baselineId)&&
    typeof currentScope==='function','WAL_SCOPE','Invalid recovery scope');
  const old={...oldScope},current={...scope};
  const check=()=>need(!signal?.aborted&&same(current,currentScope()),'WAL_SCOPE_CHANGED','Current recovery scope changed');
  return {indexedDB,old,current,localProjectId,baselineId,relevantDrawingIds,check};
}
function walReport(a,options,paired){
  const {old,current,localProjectId}=options;
  return {...a,kind:'retained-wal-inspection',oldScope:old,currentScope:current,localProjectId,
    retainedRowsReadVerified:true,editorFileRowsReadVerified:a.excludedForeignFiles===0,
    scanScope:a.fileSelection.scoped?'project-and-unclassified':'all-retained',
    repeatedSnapshotCompared:paired,walVerified:false,originalFilesVerified:false,deviceOwnershipVerified:false,readyForReplay:false};
}
// One coherent read transaction. The enclosing cross-store bracket compares
// a second independent scan after server inspection, avoiding four full reads.
async function inspectRetainedWalSnapshot(input={}){
  const options=walOptions(input),{indexedDB,old,localProjectId,check,baselineId,relevantDrawingIds}=options;
  const a=await snapshot(indexedDB,old,localProjectId,check,relevantDrawingIds);
  need(a.baselineId===baselineId,'WAL_SCOPE','Binding baseline changed');
  check();return walReport(a,options,false);
}
async function inspectRetainedWal(input={}){
  const options=walOptions(input),{indexedDB,old,localProjectId,check,baselineId,relevantDrawingIds}=options;
  const a=await snapshot(indexedDB,old,localProjectId,check,relevantDrawingIds);
  need(a.baselineId===baselineId,'WAL_SCOPE','Binding baseline changed');
  const b=await snapshot(indexedDB,old,localProjectId,check,relevantDrawingIds);
  need(a.sha256===b.sha256,'WAL_CHANGED','Retained WAL or control rows changed');
  check();return walReport(a,options,true);
}
// The editor's photo: keys can contain lightweight sharing copies. Actual
// camera originals and their association metadata live in a DIFFERENT DB.
// Do not open via the app's helper (it creates missing databases/stores).
async function inspectOriginalStore({indexedDB:factory,scope,currentScope,signal,fileSelection=null}={}){
  const check=()=>need(!signal?.aborted&&same(scope,currentScope?.()),'WAL_SCOPE_CHANGED','Current recovery scope changed');
  const name='sentlog-original-photos-v1',stores=['photos','meta'];
  check();
  need(typeof factory?.databases==='function','ORIGINAL_UNAVAILABLE','Cannot inspect existing original store safely');
  const found=(await factory.databases()).find(d=>d.name===name);check();
  if(!found)return {present:false,sha256:null,originalFilesVerified:false};
  need(found.version===1,'ORIGINAL_VERSION','Unrecognized original store version');
  const db=await new Promise((resolve,reject)=>{
    let failed=false;const q=factory.open(name,1);
    const fail=e=>{failed=true;reject(e);};
    q.onupgradeneeded=()=>{try{q.transaction.abort();}catch{}fail(Object.assign(Error('Original DB changed'),{code:'ORIGINAL_CHANGED'}));};
    q.onblocked=()=>fail(Object.assign(Error('Original DB blocked'),{code:'ORIGINAL_CHANGED'}));
    q.onerror=()=>fail(q.error||Error('Original DB read failed'));
    q.onsuccess=()=>{const d=q.result;if(failed){d.close();return;}
      if(!stores.every(s=>d.objectStoreNames.contains(s))){d.close();fail(Object.assign(Error('Missing original store'),{code:'ORIGINAL_FORMAT'}));return;}
      d.onversionchange=()=>d.close();resolve(d);};
  });
  try{
    check();
    const captured=await new Promise((resolve,reject)=>{
      const tx=db.transaction(stores,'readonly'),budget={rows:0,text:0,blob:0,objects:0},rows=[],blobs=[],photos=new Map(),meta=new Map();
      const excluded=new Set(),filter=scopeFilter(fileSelection);let excludedForeignBlobBytes=0;
      if(fileSelection?.scoped)rows.push(['file-selection',fileSelection]);
      let error;
      function scan(index){
        // Association metadata is read first, in the same transaction. Only a
        // valid paired original proven to belong elsewhere may skip byte reads.
        const ordered=['meta','photos'],store=ordered[index],q=tx.objectStore(store).openCursor();
        q.onsuccess=()=>{try{
          check();const item=q.result;
          if(!item){if(index+1<ordered.length)scan(index+1);return;}
          const key=item.key,value=item.value;
          need(valid(key)&&++budget.rows<=limits.rows,'ORIGINAL_FORMAT','Invalid or excessive original rows');
          if(store==='photos'){
            const size=value instanceof Blob?value.size:null;photos.set(key,size);
            if(filter.outsideOriginal(key,meta.get(key),size)){
              need(Number.isSafeInteger(excludedForeignBlobBytes+size),'WAL_LIMIT','Excluded byte count overflow');
              excludedForeignBlobBytes+=size;excluded.add(key);
              rows.push([store,capture(key,budget,blobs),['excluded-proven-foreign-original']]);item.continue();return;
            }
          }
          else meta.set(key,{valid:value?.key===key&&valid(value.drawingId)&&valid(value.photoId)&&
            key===value.drawingId+':'+value.photoId&&Number.isSafeInteger(value.size)&&value.size>=0,size:value?.size,drawingId:value?.drawingId,photoId:value?.photoId,projectId:value?.projectId});
          rows.push([store,capture(key,budget,blobs),capture(value,budget,blobs)]);
          item.continue();
        }catch(e){error=e;try{tx.abort();}catch{}}};
      }
      tx.oncomplete=()=>resolve({rows,blobs,budget,photos,meta,excluded,excludedForeignBlobBytes});
      tx.onabort=()=>reject(error||tx.error||Error('Original store read aborted'));
      tx.onerror=()=>{};
      scan(0);
    });
    const hashed=await hashCaptured(captured,check,'ORIGINAL_READ');
    let unmatched=0,paired=0;const pairedPhotoInventory=[];
    for(const key of new Set([...captured.photos.keys(),...captured.meta.keys()])){
      if(captured.excluded.has(key))continue;
      const row=captured.meta.get(key),size=captured.photos.get(key);
      if(row?.valid&&Number.isSafeInteger(size)&&size>0&&row.size===size){
        paired++;pairedPhotoInventory.push({key,drawingId:row.drawingId,photoId:row.photoId,projectId:row.projectId??null,size});
      }
      else unmatched++;
    }
    check();
    return {present:true,sha256:hashed.sha256,photoRows:captured.photos.size,metadataRows:captured.meta.size,
      pairedRows:paired,unmatchedRows:unmatched,pairedPhotoInventory,blobBytes:captured.budget.blob,
      maxReadBytes:hashed.maxReadBytes,excludedForeignPhotos:captured.excluded.size,excludedForeignBlobBytes:captured.excludedForeignBlobBytes,
      scanScope:fileSelection?.scoped?'project-and-unclassified':'all-retained',originalFilesVerified:false};
  }finally{db.close();}
}
module.exports={inspectRetainedWal,inspectRetainedWalSnapshot,inspectOriginalStore};
