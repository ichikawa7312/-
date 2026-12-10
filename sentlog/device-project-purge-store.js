/* Explicit, device-only project deletion. This module never contacts a server.
 * Run on the dedicated maintenance page, with the editor and sync unloaded.
 * A durable exclusion marker precedes every deletion. Interrupted operations
 * can be repeated; cursor batches never collect all photo Blobs into memory.
 */
(function(root,factory){
  'use strict';
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.SentlogDeviceProjectPurgeStore=api;
})(typeof globalThis==='object'?globalThis:this,function(root){
  'use strict';
  const MARK='sentlogDeviceProjectPurgesV1',WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:',SYNC='sentlogCloudProjectSyncV2:';
  const PREFIX='__sentlog_record__:',META='__sentlog_records_meta_v130__',ARCHIVE='__sentlog_records_archive_v130__';
  const LOG='sentlog_delta_journal_v1',CONTROL='sentlog_delta_control_v1';
  const PIN_PREFIX='__sentlog_device_purge_pin_v1:',PIN_KIND='device-project-purge-pin';
  const DATABASES=[
    {name:'surveyFieldNoteDB',version:2,stores:['files',LOG,CONTROL]},
    {name:'sentlog-original-photos-v1',version:1,stores:['photos','meta']},
    {name:'sentlog-delta-migration-v1',version:1,stores:['sessions','items']},
    {name:'sentlog-delta-assets-v1',version:1,stores:['assets']},
    {name:'sentlog-delta-v1',version:1,stores:['replicas']}
  ];
  const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
  const own=(v,k)=>Object.prototype.hasOwnProperty.call(v,k);
  const id=x=>typeof x==='string'&&x.length>0&&x.length<=512&&!['__proto__','prototype','constructor'].includes(x);
  const fail=(code,message)=>Object.assign(Error(message),{code});
  const insist=(ok,code,message)=>{if(!ok)throw fail(code,message);};
  function parse(value,label){try{return JSON.parse(value);}catch{throw fail('PURGE_FORMAT',label+'を読み取れません。削除を中止しました。');}}
  function workspace(raw){const value=parse(raw,'案件一覧');insist(object(value)&&Array.isArray(value.projects),'PURGE_FORMAT','案件一覧の形式を確認できません。');return value;}
  function drawings(project){return [...(project?.drawings||[]),...(project?.deltaMetadata?.retainedDrawings||[]).map(x=>x?.meta)].map(x=>x?.id).filter(id);}
  function drawingFromFile(key){
    if(typeof key!=='string')return null;
    const found=/^(?:background|dxf|dxf-raster|photo|original|page-replace-backup|page-replace-backup-meta):([^:]+)(?::|$)/.exec(key);
    return found?.[1]||null;
  }
  function scopesEqual(a,b){return !!a&&!!b&&a.ownerId===b.ownerId&&a.projectId===b.projectId;}
  function fullScopeEqual(a,b){return scopesEqual(a,b)&&a.deviceId===b.deviceId;}
  function retentionDescriptor(row){const value={version:row.version,kind:row.kind,id:row.id,seq:row.seq,at:row.at,
    mutationKind:row.mutationKind,projectIds:row.projectIds,drawingIds:row.drawingIds,files:row.files};
    return JSON.stringify(value,(_,item)=>typeof root.Blob==='function'&&item instanceof root.Blob?
      {sentlogImmutableBlob:{size:item.size,type:item.type,name:item.name??null,lastModified:item.lastModified??null}}:item);}
  function fullDescriptor(value){if(value===undefined)return 'undefined';return JSON.stringify(value,(_,item)=>typeof root.Blob==='function'&&item instanceof root.Blob?
    {sentlogImmutableBlob:{size:item.size,type:item.type,name:item.name??null,lastModified:item.lastModified??null}}:item);}
  function* retainedBlobs(value){const seen=new Set(),stack=[value];let nodes=0;
    while(stack.length){const item=stack.pop();if(!item||typeof item!=='object')continue;
      if(typeof root.Blob==='function'&&item instanceof root.Blob){yield item;continue;}
      if(item instanceof ArrayBuffer||ArrayBuffer.isView(item)||seen.has(item))continue;seen.add(item);
      insist(++nodes<1000000,'PURGE_TOO_LARGE','一つの履歴が大きすぎるため、安全に整理できませんでした。');
      if(item instanceof Map)for(const [key,child]of item)stack.push(key,child);
      else if(item instanceof Set)for(const child of item)stack.push(child);
      else for(const key in item)if(own(item,key))stack.push(item[key]);
    }
  }
  function scopeKey(scope){return JSON.stringify([scope.ownerId,scope.projectId]);}
  function decodeScope(key,migration=false){
    try{const values=JSON.parse(migration?key?.[0]:key);if(!Array.isArray(values)||values.length<3||!values.slice(0,3).every(id))return null;
      return {ownerId:values[0],projectId:values[1],deviceId:values[2]};}catch{return null;}
  }
  function blobCounts(value){
    let files=0,bytes=0,nodes=0;const seen=new Set(),stack=[value];
    while(stack.length){const v=stack.pop();if(!v||typeof v!=='object')continue;
      if(typeof root.Blob==='function'&&v instanceof root.Blob){files++;bytes+=v.size;continue;}
      if(v instanceof ArrayBuffer||ArrayBuffer.isView(v)){files++;bytes+=v.byteLength;continue;}
      if(seen.has(v))continue;seen.add(v);
      insist(++nodes<1000000,'PURGE_TOO_LARGE','一つの履歴が大きすぎるため、安全に整理できませんでした。');
      if(v instanceof Map)for(const [k,x]of v){stack.push(k,x);}
      else if(v instanceof Set)for(const x of v)stack.push(x);
      else for(const k in v)if(own(v,k))stack.push(v[k]);
    }
    insist(Number.isSafeInteger(bytes),'PURGE_SIZE','削除対象のサイズを確認できません。');return {files,bytes};
  }
  function create(options={}){
    const factory=options.indexedDB||root.indexedDB,range=options.IDBKeyRange||root.IDBKeyRange;
    const storage=options.localStorage||root.localStorage,locks=options.locks||root.navigator?.locks,now=options.now||Date.now;
    const idleTimeoutMs=Number.isFinite(options.idleTimeoutMs)&&options.idleTimeoutMs>0?options.idleTimeoutMs:45000;
    const clock=()=>typeof root.performance?.now==='function'?root.performance.now():Date.now();
    let busy=false,operation=null;
    function cancelled(){return fail('PURGE_CANCELLED','処理を停止しました。完了した分は保存されています。同じ案件を選ぶと続きから再開できます。');}
    function active(){if(operation?.stopReason)throw operation.stopReason;if(operation?.signal?.aborted)throw cancelled();}
    function stalled(){return fail('PURGE_STALLED','端末の保存先から応答がないため、処理を停止しました。同じ案件の状態を確認して再開してください。');}
    // Abort the native transaction before releasing the operation/locks. A
    // timeout must never leave a write running behind the stopped screen.
    function guardTransaction(tx,resolve,reject){
      const context=operation,signal=context?.signal;let settled=false,timer,stopReason=null;
      function finish(error,value){if(settled)return;
        // A transaction already committing cannot be aborted. Only its terminal
        // complete event permits the committed batch to be checkpointed, after
        // which active() stops before any subsequent transaction is opened.
        if(stopReason){if(!error&&tx.mode==='readwrite'&&context)context.stopReason=stopReason;else error=stopReason;}
        settled=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);
        if(error)reject(error);else resolve(value);}
      function abort(error){if(settled||stopReason)return;stopReason=error;clearTimeout(timer);
        try{tx.abort();}catch{/* A committing transaction must retain the locks until its terminal event. */}}
      function stop(){abort(cancelled());}
      function touch(){if(settled||stopReason)return;clearTimeout(timer);timer=setTimeout(()=>abort(stalled()),idleTimeoutMs);}
      signal?.addEventListener('abort',stop,{once:true});touch();
      tx.onerror=()=>{};
      return {finish,abort,touch,get settled(){return settled||!!stopReason;}};
    }
    const storeLabels={files:'図面・写真',photos:'元の写真',meta:'元の写真の管理情報',items:'同期用の写真の控え',
      sessions:'同期用の管理情報',assets:'同期用の写真',replicas:'同期用の記録',[LOG]:'書き込み・写真の保存履歴',[CONTROL]:'保存履歴の管理情報'};
    function reportScan(stage,storeName,count,phaseProcessed){
      if(!operation?.report)return;const label=storeLabels[storeName]||'保存データ';
      const message=operation.phase==='preflight'?'削除対象を確認しています（'+label+'）。':
        operation.phase==='verify'?'削除結果を確認しています（'+label+'）。':label+'を整理しています。';
      operation.report(stage,message,count,phaseProcessed);
    }
    function marks(){
      const raw=storage?.getItem(MARK);if(raw===null||raw===undefined)return {version:1,projects:{}};
      const value=parse(raw,'端末の削除履歴');
      insist([1,2].includes(value?.version)&&object(value.projects),'PURGE_MARKER','端末の削除履歴の形式が不正です。');
      for(const [key,p]of Object.entries(value.projects))insist(id(key)&&object(p)&&p.localProjectId===key&&typeof p.name==='string'&&
        ['deleting','deleted'].includes(p.status)&&Array.isArray(p.drawingIds)&&p.drawingIds.every(id),'PURGE_MARKER','端末の削除対象を確認できません。');
      return value;
    }
    function saveMark(mark){const all=marks();all.version=2;all.projects[mark.localProjectId]=mark;const raw=JSON.stringify(all);
      storage.setItem(MARK,raw);insist(storage.getItem(MARK)===raw,'PURGE_MARKER','削除履歴を保存できないため、データを削除しません。');}
    async function locked(action,context={}){
      insist(!busy,'PURGE_BUSY','この画面で別の削除確認を実行しています。');
      insist(typeof factory?.open==='function'&&typeof range?.lowerBound==='function'&&typeof storage?.getItem==='function',
        'PURGE_UNAVAILABLE','端末の保存先を確認できません。');
      insist(typeof locks?.request==='function','PURGE_LOCK_UNAVAILABLE','このブラウザでは他の画面との同時操作を安全に止められません。OSとブラウザを更新してから操作してください。');
      busy=true;operation=context;
      try{active();return await locks.request('sentlog-record-writer-v130',{mode:'exclusive',ifAvailable:true},async lock=>{
        insist(lock,'PURGE_EDITOR_OPEN','セントログのほかの画面が開いています。保存完了後にほかの画面を閉じて、もう一度お試しください。');
        return locks.request('sentlog-original-photo-export-source-v1',{mode:'exclusive',ifAvailable:true},async original=>{
          insist(original,'PURGE_EXPORT_ACTIVE','元写真の書き出し中です。書き出しが終わってから操作してください。');return action();});
      });}finally{busy=false;operation=null;}
    }
    function openExisting(config){return new Promise((resolve,reject)=>{
      const signal=operation?.signal;let request,missing=false,settled=false,timer;
      function finish(error,value){if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);
        if(error)reject(error);else resolve(value);}
      function stop(){try{request?.transaction?.abort();}catch{}finish(cancelled());}
      try{active();request=factory.open(config.name);}catch(error){finish(error);return;}
      signal?.addEventListener('abort',stop,{once:true});timer=setTimeout(()=>{try{request.transaction?.abort();}catch{}finish(stalled());},idleTimeoutMs);
      request.onupgradeneeded=()=>{missing=true;request.transaction.abort();};
      request.onerror=()=>{if(missing)finish(null,null);else finish(request.error||fail('PURGE_OPEN','保存先を開けません。'));};
      request.onblocked=()=>finish(fail('PURGE_BLOCKED','ほかの画面が保存先を変更中です。ほかの画面を閉じてから操作してください。'));
      request.onsuccess=()=>{const db=request.result;if(settled){db.close();return;}
        const stores=[...db.objectStoreNames];
        if(db.version!==config.version||stores.length!==config.stores.length||!config.stores.every(x=>stores.includes(x))){db.close();finish(fail('PURGE_SCHEMA','保存先の形式が変わっています。データを保持して停止しました。'));return;}
        db.onversionchange=()=>db.close();finish(null,db);};
    });}
    async function withDatabases(action){const dbs=new Map();try{for(const config of DATABASES)dbs.set(config.name,await openExisting(config));return await action(dbs);}finally{for(const db of dbs.values())db?.close();}}
    function get(db,store,key){active();if(!db)return Promise.resolve(undefined);return new Promise((resolve,reject)=>{
      const tx=db.transaction(store,'readonly'),guard=guardTransaction(tx,resolve,reject),q=tx.objectStore(store).get(key);let value;
      q.onsuccess=()=>{if(guard.settled)return;value=q.result;guard.touch();};tx.oncomplete=()=>guard.finish(null,value);
      tx.onabort=()=>guard.finish(tx.error||fail('PURGE_READ','保存内容を読み取れません。'));});}
    function mutate(db,stores,action){active();return new Promise((resolve,reject)=>{
      let tx;try{tx=db.transaction(stores,'readwrite',{durability:'strict'});}catch(error){if(error.name!=='TypeError'){reject(error);return;}tx=db.transaction(stores,'readwrite');}
      const guard=guardTransaction(tx,resolve,reject);let error=null;
      tx.oncomplete=()=>guard.finish(null);tx.onabort=()=>guard.finish(error||tx.error||fail('PURGE_TRANSACTION','削除処理が中断されました。再開できます。'));
      try{action(tx,guard);}catch(e){error=e;guard.abort(e);}
    });}
    function readBlobPart(blob,detail={}){active();return new Promise((resolve,reject)=>{
      const signal=operation?.signal;let settled=false,timer;
      function finish(error,value){if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);if(error)reject(error);else resolve(value);}
      function stop(){finish(cancelled());}
      signal?.addEventListener('abort',stop,{once:true});timer=setTimeout(()=>finish(stalled()),idleTimeoutMs);
      // Blob reads are read-only and may be uncancellable, but never retain a
      // write transaction or perform a later mutation after this promise ends.
      const unreadable=cause=>Object.assign(fail('PURGE_RETAINED_READ','残す案件の写真を確認できないため、削除を停止しました。保存履歴の控えを保持しています。'),
        {stage:detail.stage||'history-verify',rowSeq:operation?.rowSeq,blobSize:detail.blobSize??blob.size,blobOffset:detail.blobOffset||0,
          causeName:cause?.name||'UnexpectedByteLength',causeMessage:cause?.message||'Read length differs from Blob size'});
      Promise.resolve().then(()=>blob.arrayBuffer()).then(value=>finish(value.byteLength===blob.size?null:unreadable(),value),error=>finish(unreadable(error)));
    });}
    async function verifyBlobAccess(value,stage='history-verify'){for(const blob of retainedBlobs(value)){
      await readBlobPart(blob.slice(0,Math.min(blob.size,65536)),{stage,blobSize:blob.size});
      if(blob.size>65536){const start=Math.max(65536,blob.size-65536);await readBlobPart(blob.slice(start,blob.size),{stage,blobSize:blob.size,blobOffset:start});}
      active();
    }}
    async function freshRetained(value,stage){
      // A new Blob([oldBlob]) still aliases the old IndexedDB backing file.
      // Reconstruct only the retained mixed row from actual byte chunks. Each
      // source read is <= 1 MiB; the resulting Blobs can retain a row's worth of
      // data, so this does not claim a constant-memory bound for an entire row.
      const seen=new Map();let nodes=0;
      async function clone(item){active();if(!item||typeof item!=='object')return item;if(seen.has(item))return seen.get(item);
        insist(++nodes<1000000,'PURGE_TOO_LARGE','一つの履歴が大きすぎるため、安全に整理できませんでした。');
        if(typeof root.Blob==='function'&&item instanceof root.Blob){
          const parts=[];
          for(let start=0;start<item.size;start+=1048576){
            const buffer=await readBlobPart(item.slice(start,Math.min(item.size,start+1048576)),{stage,blobSize:item.size,blobOffset:start});
            active();parts.push(new root.Blob([buffer]));
            operation?.report?.(stage,'残す案件の写真を保管しています。',0,0);active();
          }
          let copy;if(typeof item.name==='string'){
            insist(typeof root.File==='function','PURGE_BLOB_TYPE','元写真のファイル情報を保ったまま保存できません。データを保持して停止しました。');
            copy=new root.File(parts,item.name,{type:item.type,lastModified:item.lastModified});
          }else copy=new root.Blob(parts,{type:item.type});
          insist(copy.size===item.size,'PURGE_BLOB_SIZE','残す写真のサイズが一致しません。データを保持して停止しました。');seen.set(item,copy);return copy;
        }
        if(item instanceof ArrayBuffer){const copy=item.slice(0);seen.set(item,copy);return copy;}
        if(ArrayBuffer.isView(item)){const buffer=await clone(item.buffer),copy=item instanceof DataView?new DataView(buffer,item.byteOffset,item.byteLength):new item.constructor(buffer,item.byteOffset,item.length);seen.set(item,copy);return copy;}
        if(item instanceof Date){const copy=new Date(item.getTime());seen.set(item,copy);return copy;}
        if(item instanceof RegExp){const copy=new RegExp(item.source,item.flags);copy.lastIndex=item.lastIndex;seen.set(item,copy);return copy;}
        if(item instanceof Map){const copy=new Map();seen.set(item,copy);for(const [key,child]of item)copy.set(await clone(key),await clone(child));return copy;}
        if(item instanceof Set){const copy=new Set();seen.set(item,copy);for(const child of item)copy.add(await clone(child));return copy;}
        const copy=Array.isArray(item)?new Array(item.length):Object.create(Object.getPrototypeOf(item)===null?null:Object.prototype);seen.set(item,copy);
        for(const key of Object.keys(item))Object.defineProperty(copy,key,{value:await clone(item[key]),writable:true,configurable:true,enumerable:true});return copy;
      }
      const copy=await clone(value);insist(fullDescriptor(copy)===fullDescriptor(value),'PURGE_BLOB_METADATA','残す写真の情報が一致しません。データを保持して停止しました。');return copy;
    }
    async function walk(db,storeName,mode,visit,checkpoint,scan={}){
      active();if(!db)return;let after,done=false,phaseProcessed=0;
      const firstStore=Array.isArray(storeName)?storeName[0]:storeName;
      const stage=scan.stage||(operation?.phase||'read')+':'+db.name+'/'+firstStore;
      reportScan(stage,firstStore,0,0);
      active();
      while(!done){const outcome=await new Promise((resolve,reject)=>{
        let tx;try{tx=db.transaction(storeName,mode,{durability:'strict'});}catch(error){if(error.name!=='TypeError'){reject(error);return;}tx=db.transaction(storeName,mode);}
        const guard=guardTransaction(tx,resolve,reject),store=tx.objectStore(firstStore),started=clock();let count=0,last=after,complete=true,error=null;
        const keys=scan.keys===true||typeof scan.readValue==='function';
        const q=keys?store.openKeyCursor(after===undefined?undefined:range.lowerBound(after,true)):store.openCursor(after===undefined?undefined:range.lowerBound(after,true));
        function next(cursor){count++;guard.touch();if(count>=256||clock()-started>=100){complete=false;return;}cursor.continue();}
        function apply(cursor,value){if(guard.settled)return;try{
          const handle=keys?{key:cursor.key,primaryKey:cursor.primaryKey,delete:()=>store.delete(cursor.primaryKey),
            update:value=>store.keyPath===null?store.put(value,cursor.primaryKey):store.put(value)}:cursor;
          visit(value,cursor.key,handle,store,tx);next(cursor);
        }catch(e){error=e;guard.abort(e);}}
        q.onsuccess=()=>{if(guard.settled)return;guard.touch();const cursor=q.result;if(!cursor)return;
          try{last=cursor.key;
            if(!keys){apply(cursor,cursor.value);return;}
            if(scan.keys===true){apply(cursor,undefined);return;}
            if(!scan.readValue(cursor.key)){next(cursor);return;}
            const valueRequest=store.get(cursor.primaryKey);valueRequest.onsuccess=()=>{guard.touch();apply(cursor,valueRequest.result);};
          }catch(e){error=e;guard.abort(e);}};
        tx.oncomplete=()=>guard.finish(null,{last,done:complete,count});tx.onabort=()=>guard.finish(error||tx.error||fail('PURGE_TRANSACTION','削除処理が中断されました。再開できます。'));
      });after=outcome.last;done=outcome.done;if(checkpoint)await checkpoint(outcome);phaseProcessed+=outcome.count;
        reportScan(stage,firstStore,outcome.count,phaseProcessed);active();if(!done)await new Promise(resolve=>setTimeout(resolve,0));active();}
    }
    function ownRaw(key,plan){return typeof key==='string'&&(key===SYNC+plan.localProjectId||
      key.startsWith(DRAW)&&plan.ids.has(key.slice(DRAW.length))||
      key.startsWith('sentlogReplaceBackupV1:')&&plan.ids.has(key.slice('sentlogReplaceBackupV1:'.length))||
      key.startsWith('sentlogSyncMergeCheckpointV1:'+plan.localProjectId+':'));}
    function ownFile(key,plan){const drawing=drawingFromFile(key);return !!drawing&&plan.ids.has(drawing);}
    function pruneWorkspace(raw,plan){if(raw===null||raw===undefined)return raw;const ws=workspace(raw);if(!ws.projects.some(p=>p?.id===plan.localProjectId))return raw;
      return JSON.stringify({...ws,projects:ws.projects.filter(p=>p?.id!==plan.localProjectId)});}
    function pruneEntries(entries,plan){if(!Array.isArray(entries))return {value:entries,changed:false};let changed=false;const value=[];
      for(const entry of entries){insist(Array.isArray(entry)&&entry.length===2,'PURGE_FORMAT','保存履歴の形式を確認できません。');const [k,v]=entry;
        if(ownRaw(k,plan)){changed=true;continue;}const next=k===WS?pruneWorkspace(v,plan):v;changed=changed||next!==v;value.push(next===v?entry:[k,next]);}
      return {value,changed};}
    function ownScope(scope,plan){return object(scope)&&plan.scopes.some(x=>scopesEqual(x,scope));}
    function countRemoved(value,result){const sum=blobCounts(value);result.removedFiles+=sum.files;result.removedBytes+=sum.bytes;}
    function pruneJournal(row,plan){
      if(!object(row))return {value:row,changed:false};
      const projects=Array.isArray(row.projectIds)?row.projectIds:[],ids=Array.isArray(row.drawingIds)?row.drawingIds:[];
      const workspaces=[row.workspaceBefore,row.workspaceAfter,...(row.changes||[]).filter(x=>x?.key===WS).flatMap(x=>[x.before,x.after])].filter(x=>typeof x==='string').map(workspace);
      const containsProject=workspaces.some(ws=>ws.projects.some(p=>p?.id===plan.localProjectId));
      const own=projects.includes(plan.localProjectId)||ids.some(x=>plan.ids.has(x))||(row.files||[]).some(x=>ownFile(x?.key,plan))||(row.changes||[]).some(x=>ownRaw(x?.key,plan))||containsProject;
      if(!own)return {value:row,changed:false};
      insist(['sentlog-app-intent','sentlog-file-retention'].includes(row.kind),'PURGE_JOURNAL','対象の履歴の種類を確認できません。');
      const other=projects.some(x=>x!==plan.localProjectId)||ids.some(x=>!plan.ids.has(x))||(row.files||[]).some(x=>!ownFile(x?.key,plan))||
        (row.changes||[]).some(x=>x?.key!==WS&&!ownRaw(x?.key,plan))||workspaces.some(ws=>ws.projects.some(p=>p?.id!==plan.localProjectId));
      if(!other)return {value:null,changed:true,removed:row};
      const value={...row,projectIds:projects.filter(x=>x!==plan.localProjectId),drawingIds:ids.filter(x=>!plan.ids.has(x))},removed=[];
      if(Array.isArray(row.files))value.files=row.files.filter(x=>{if(ownFile(x?.key,plan)){removed.push(x);return false;}return true;});
      if(Array.isArray(row.changes))value.changes=row.changes.flatMap(x=>{
        if(ownRaw(x?.key,plan)){removed.push(x);return [];}
        if(x?.key===WS)return [{...x,before:pruneWorkspace(x.before,plan),after:pruneWorkspace(x.after,plan)}];return [x];});
      for(const k of ['workspaceBefore','workspaceAfter'])if(typeof row[k]==='string')value[k]=pruneWorkspace(row[k],plan);
      if(Array.isArray(row.resolvedProjectIds))value.resolvedProjectIds=row.resolvedProjectIds.filter(x=>x!==plan.localProjectId);
      if(Array.isArray(row.proofs))value.proofs=row.proofs.filter(x=>x?.localProjectId!==plan.localProjectId);
      if(Array.isArray(row.contexts))value.contexts=row.contexts.filter(x=>!([x?.context?.localProjectId,x?.context?.projectId].includes(plan.localProjectId)));
      return {value,changed:true,removed};
    }
    function validatePin(plan,key,pin,current,receipt){
      insist(pin?.version===1&&pin.kind===PIN_KIND&&pin.localProjectId===plan.localProjectId&&Number.isSafeInteger(pin.seq)&&pin.seq>=0&&id(pin.rowId)&&
        key===PIN_PREFIX+plan.localProjectId+':'+pin.seq&&object(pin.retained)&&pin.retained.seq===pin.seq&&pin.retained.id===pin.rowId&&
        ['sentlog-app-intent','sentlog-file-retention'].includes(pin.retained.kind)&&typeof pin.beforeDescriptor==='string'&&
        typeof pin.retainedDescriptor==='string'&&pin.retainedDescriptor===fullDescriptor(pin.retained)&&!pruneJournal(pin.retained,plan).changed&&
        typeof pin.receiptBeforeDescriptor==='string'&&typeof pin.receiptAfterDescriptor==='string'&&
        pin.receiptAfterDescriptor===fullDescriptor(pin.receiptAfter)&&object(pin.removedStats)&&
        ['files','bytes'].every(name=>Number.isSafeInteger(pin.removedStats[name])&&pin.removedStats[name]>=0),
        'PURGE_PIN_FORMAT','残す写真の一時保管情報が一致しません。データを保持して停止しました。');
      const before=fullDescriptor(current)===pin.beforeDescriptor&&fullDescriptor(receipt)===pin.receiptBeforeDescriptor;
      const after=fullDescriptor(current)===pin.retainedDescriptor&&fullDescriptor(receipt)===pin.receiptAfterDescriptor;
      insist((before||after)&&current?.seq===pin.seq&&current?.id===pin.rowId,'PURGE_PIN_CONFLICT','中断後に保存履歴が変わっています。上書きせず停止しました。');
      if(before){const expected=plan.receiptRepairs.has(pin.seq)?plan.receiptRepairs.get(pin.seq):receipt;
        insist(fullDescriptor(expected===null?undefined:expected)===pin.receiptAfterDescriptor,'PURGE_PIN_CONFLICT','残す案件の保存証明が一致しません。上書きせず停止しました。');}
      return {before,after};
    }
    async function preflight(dbs,localProjectId,expectedName){
      const all=marks(),saved=all.projects[localProjectId],main=dbs.get('surveyFieldNoteDB');
      insist(main,'PURGE_MISSING','端末の案件データを確認できません。');
      const raw=await get(main,'files',PREFIX+WS),meta=await get(main,'files',META);
      insist(typeof raw==='string'&&object(meta)&&Number.isSafeInteger(Number(meta.revision))&&Number(meta.revision)>=0,'PURGE_FORMAT','案件の管理情報を確認できません。');
      const ws=workspace(raw),matches=ws.projects.filter(p=>p?.id===localProjectId);
      insist(matches.length<=1,'PURGE_DUPLICATE','同じ案件番号が複数あります。削除せず停止しました。');
      const p=matches[0];insist(p||saved,'PURGE_MISSING','この端末に対象の案件がありません。');
      const name=p?.name??saved.name;
      insist(typeof name==='string'&&typeof expectedName==='string'&&name===expectedName&&(!saved||saved.name===expectedName),'PURGE_NAME','入力した案件名が一致しません。削除していません。');
      const owners=new Map(),scopeOwners=new Map(),claims=new Set(),receipts=new Map(),plan={localProjectId,name,ids:new Set(saved?.drawingIds||[]),scopes:[],saved,raw,meta,retainedSharedMetadata:0,receiptRepairs:new Map(),pins:[],blobRewriteKeys:[]};
      function ownership(projectId,drawingId){if(!id(projectId)||!id(drawingId))return;let ownersForId=owners.get(drawingId);if(!ownersForId){ownersForId=new Set();owners.set(drawingId,ownersForId);}ownersForId.add(projectId);if(projectId===localProjectId)plan.ids.add(drawingId);}
      function addProject(project){if(!object(project)||!id(project.id))return;for(const d of drawings(project))ownership(project.id,d);}
      function addWorkspace(text){if(typeof text==='string')for(const project of workspace(text).projects)addProject(project);}
      function addEntries(entries){if(!Array.isArray(entries))return;for(const pair of entries)if(Array.isArray(pair)&&pair[0]===WS)addWorkspace(pair[1]);}
      function addScope(projectId,scope){if(!id(projectId)||!object(scope)||!id(scope.ownerId)||!id(scope.projectId))return;
        const key=scopeKey(scope);if(!scopeOwners.has(key))scopeOwners.set(key,new Set());scopeOwners.get(key).add(projectId);
        if(projectId===localProjectId&&!plan.scopes.some(x=>scopesEqual(x,scope)))plan.scopes.push({ownerId:scope.ownerId,projectId:scope.projectId});}
      if(saved?.ownerId&&saved?.cloudProjectId)addScope(localProjectId,{ownerId:saved.ownerId,projectId:saved.cloudProjectId});
      for(const scope of saved?.scopes||[])addScope(localProjectId,scope);
      ws.projects.forEach(addProject);
      const archive=await get(main,'files',ARCHIVE);addEntries(archive?.entries);
      const legacyWorkspace=storage.getItem(WS);if(legacyWorkspace)addWorkspace(legacyWorkspace);
      await walk(main,CONTROL,'readonly',(row,key)=>{
        if(!object(row))return;
        if(row.kind===PIN_KIND||typeof key==='string'&&key.startsWith(PIN_PREFIX)){
          insist(row.kind===PIN_KIND&&row.version===1&&row.localProjectId===localProjectId,'PURGE_PIN_CONFLICT','中断した別案件の保存履歴を先に確認してください。データを保持して停止しました。');
          insist(plan.pins.length===0,'PURGE_PIN_CONFLICT','中断した保存履歴が複数あります。データを保持して停止しました。');plan.pins.push({key,pin:row});
        }
        addScope(row.localProjectId,row.scope);addProject(row.cutoff?.snapshot?.project);addEntries(row.cutoff?.rawEntries);
        for(const f of row.cutoff?.files||[])ownership(row.localProjectId,drawingFromFile(f?.key));
        ownership(row.localProjectId,drawingFromFile(row.key));
        if(row.localProjectId!==localProjectId&&row.kind==='claim')for(const key of row.rowIds||[])claims.add(key);
        if(row.kind==='retention-receipt'&&Number.isSafeInteger(row.seq))receipts.set(row.seq,row);
      });
      await walk(main,LOG,'readonly',(row)=>{if(!object(row))return;
        addWorkspace(row.workspaceBefore);addWorkspace(row.workspaceAfter);
        for(const change of row.changes||[])if(change?.key===WS){addWorkspace(change.before);addWorkspace(change.after);}
        if(Array.isArray(row.projectIds)&&row.projectIds.length===1)for(const drawingId of row.drawingIds||[])ownership(row.projectIds[0],drawingId);
      });
      await walk(dbs.get('sentlog-original-photos-v1'),'meta','readonly',(row,key)=>{if(!object(row))return;
        if(id(row.projectId)&&id(row.drawingId))ownership(row.projectId,row.drawingId);
        if(row.projectId===localProjectId)insist(typeof row.key==='string'&&row.key===key&&row.key.startsWith(row.drawingId+':'),'PURGE_ORIGINAL','原本写真の案件情報が一致しません。');
      });
      await walk(dbs.get('sentlog-delta-migration-v1'),'sessions','readonly',(row,key)=>{
        if(!object(row))return;addScope(row.localProjectId,row.scope);
        if(row.localProjectId===localProjectId){insist(fullScopeEqual(decodeScope(key,true),row.scope),'PURGE_SCOPE','移行控えの保存先が一致しません。');
          for(const entry of row.manifest||[]){let file;try{file=JSON.parse(entry.key)?.[1];}catch{}ownership(localProjectId,drawingFromFile(file));}}
      });
      await walk(dbs.get('sentlog-delta-v1'),'replicas','readonly',(row,key)=>{
        if(!object(row))return;const local=row.provenance?.source?.localProjectId||row.provenance?.baseline?.clientProjectId;addScope(local,row.scope);
        if(local===localProjectId){insist(fullScopeEqual(decodeScope(key),row.scope),'PURGE_SCOPE','差分記録の保存先が一致しません。');
          for(const drawingId of row.provenance?.baseline?.drawingIds||[])ownership(localProjectId,drawingId);}
      });
      await walk(dbs.get('sentlog-delta-assets-v1'),'assets','readonly',(row,key)=>{
        if(!object(row))return;
        if(plan.ids.has(row.reference?.drawingId))insist(ownScope(row.scope,plan),'PURGE_SCOPE','対象図面の同期写真と案件の接続を確認できません。');
        if(ownScope(row.scope,plan)||ownScope(decodeScope(key),plan)){insist(fullScopeEqual(decodeScope(key),row.scope)&&scopesEqual(row.reference,row.scope),'PURGE_SCOPE','同期写真の保存先が一致しません。');ownership(localProjectId,row.reference?.drawingId);}
      });
      for(const drawingId of plan.ids)insist(!owners.get(drawingId)||[...owners.get(drawingId)].every(x=>x===localProjectId),'PURGE_SHARED_DRAWING','別の案件と図面番号が重複しています。両方のデータを保持して停止しました。');
      for(const scope of plan.scopes)insist([...scopeOwners.get(scopeKey(scope))||[]].every(x=>x===localProjectId),'PURGE_SHARED_SCOPE','別の端末内案件が同じ共有先を使っています。削除せず停止しました。');
      await walk(dbs.get('sentlog-delta-v1'),'replicas','readonly',(row,key)=>{if(ownScope(row?.scope,plan)||ownScope(decodeScope(key),plan))
        insist(fullScopeEqual(decodeScope(key),row?.scope)&&(!row.state?.scope||fullScopeEqual(row.state.scope,row.scope)),'PURGE_SCOPE','差分記録の保存先が一致しません。');});
      await walk(dbs.get('sentlog-delta-migration-v1'),'sessions','readonly',(row,key)=>{if(ownScope(row?.scope,plan)||ownScope(decodeScope(key,true),plan))
        insist(fullScopeEqual(decodeScope(key,true),row?.scope)&&row.localProjectId===localProjectId,'PURGE_SCOPE','移行控えに別案件の情報が混在しています。');});
      await walk(dbs.get('sentlog-original-photos-v1'),'meta','readonly',(row,key)=>{if(plan.ids.has(row?.drawingId)||row?.projectId===localProjectId)
        insist(typeof row.key==='string'&&row.key===key&&row.key.startsWith(row.drawingId+':'),'PURGE_ORIGINAL','原本写真の保存位置が一致しません。');});
      // Validate every transformation before the exclusion marker is written.
      pruneEntries(archive?.entries,plan);
      await walk(main,LOG,'readonly',(row,key)=>{const result=pruneJournal(row,plan);if(!result.changed)return;
        insist(!claims.has(row?.id),'PURGE_OTHER_PENDING','ほかの案件の送信待ち記録と履歴が重なっています。先に送信を完了してください。');
        if(result.value&&!retainedBlobs(result.value).next().done){insist(Number.isSafeInteger(key)&&row.seq===key&&id(row.id),'PURGE_PIN_FORMAT','写真を残す保存履歴の識別情報を確認できません。');plan.blobRewriteKeys.push(key);}
        const receipt=receipts.get(row.seq);if(!receipt)return;
        const otherProjects=(receipt.resolvedProjectIds||[]).filter(x=>x!==localProjectId);
        if(!otherProjects.length){plan.receiptRepairs.set(row.seq,null);return;}
        const proofs=(receipt.proofs||[]).filter(x=>x?.localProjectId!==localProjectId);
        insist(result.value&&receipt.version===1&&receipt.rowId===row.id&&receipt.descriptor===retentionDescriptor(row)&&
          row.projectIds?.length===0&&otherProjects.length===proofs.length&&new Set(otherProjects).size===otherProjects.length&&
          proofs.every(p=>otherProjects.includes(p.localProjectId)&&Array.isArray(p.drawingIds)&&p.drawingIds.every(d=>!plan.ids.has(d)&&result.value.drawingIds.includes(d)))&&
          result.value.drawingIds.every(d=>proofs.some(p=>p.drawingIds.includes(d))),
          'PURGE_SHARED_RECEIPT','別案件と共通する保存証明を安全に分離できません。削除せず停止しました。');
        plan.receiptRepairs.set(row.seq,{...receipt,descriptor:retentionDescriptor(result.value),resolvedProjectIds:otherProjects,proofs});
      });
      const intentRaw=storage.getItem('sentlogPhotoCaptureIntentV1');if(intentRaw!==null)pruneCaptureIntent(intentRaw,plan);
      for(const item of plan.pins)validatePin(plan,item.key,item.pin,await get(main,LOG,item.pin.seq),await get(main,CONTROL,'retention-receipt:'+item.pin.seq));
      const pending=saved?.pendingHistoryVerification||[];
      insist(Array.isArray(pending)&&pending.length<=1&&pending.every(x=>object(x)&&Number.isSafeInteger(x.seq)&&id(x.rowId)),
        'PURGE_MARKER','中断した写真の確認情報を読み取れません。');
      for(const item of pending){const row=await get(main,LOG,item.seq);
        insist(row?.id===item.rowId&&row.seq===item.seq&&!pruneJournal(row,plan).changed,'PURGE_PIN_CONFLICT','中断した写真の保存履歴が一致しません。データを保持して停止しました。');}
      return plan;
    }
    function pruneCaptureIntent(raw,plan){const value=parse(raw,'撮影待ち情報');
      insist(value?.version===1&&object(value.entries)&&object(value.operations)&&object(value.inputs||{}),'PURGE_CAPTURE','撮影待ち情報の形式を確認できません。');
      const selected=x=>x?.target?.projectId===plan.localProjectId||x?.projectId===plan.localProjectId||plan.ids.has(x?.target?.drawingId)||plan.ids.has(x?.drawingId)||plan.ids.has(x?.storageDrawingId);
      const removedEntries=new Set(Object.entries(value.entries).filter(([,v])=>selected(v)).map(([k])=>k));
      const removedOperations=new Set(Object.entries(value.operations).filter(([,v])=>selected(v)).map(([k])=>k));
      const entries=Object.fromEntries(Object.entries(value.entries).filter(([k])=>!removedEntries.has(k)));
      const operations=Object.fromEntries(Object.entries(value.operations).filter(([k])=>!removedOperations.has(k)).map(([k,v])=>
        [k,Array.isArray(v?.photoIds)&&v.photoIds.some(x=>removedEntries.has(x))?{...v,photoIds:v.photoIds.filter(x=>!removedEntries.has(x))}:v]));
      const inputs=Object.fromEntries(Object.entries(value.inputs||{}).filter(([,v])=>!removedOperations.has(v)));
      return JSON.stringify({...value,entries,operations,inputs});
    }
    async function inspect(input={}){return locked(()=>withDatabases(async dbs=>{
      const all=marks(),main=dbs.get('surveyFieldNoteDB');if(!main)return {projects:[],pending:Object.keys(all.projects).filter(k=>all.projects[k].status==='deleting')};
      const raw=await get(main,'files',PREFIX+WS);insist(typeof raw==='string','PURGE_FORMAT','端末の案件一覧を確認できません。');const ws=workspace(raw),seen=new Set(),projects=[];
      for(const p of ws.projects){insist(id(p?.id)&&!seen.has(p.id)&&typeof p.name==='string','PURGE_FORMAT','案件の識別情報を確認できません。');seen.add(p.id);
        projects.push({id:p.id,localProjectId:p.id,name:p.name,drawingCount:new Set(drawings(p)).size,status:all.projects[p.id]?.status||'available'});}
      for(const p of Object.values(all.projects))if(p.status==='deleting'&&!seen.has(p.localProjectId))projects.push({id:p.localProjectId,localProjectId:p.localProjectId,name:p.name,drawingCount:p.drawingIds.length,status:p.status});
      return {projects,pending:projects.filter(p=>p.status==='deleting').map(p=>p.localProjectId)};
    }),{signal:input.signal});}
    async function inspectProject(localProjectId){const value=await inspect();return value.projects.find(p=>p.localProjectId===localProjectId)||null;}
    async function purge(input={}){
      insist(id(input.localProjectId)&&input.confirmed===true&&typeof input.expectedName==='string','PURGE_CONFIRM','対象案件と削除の確認が必要です。');
      let processedTotal=0;
      const result={projectId:input.localProjectId,completed:false,status:'deleting',removedFiles:0,removedBytes:0,removedHistoryEntries:0,retainedSharedFiles:0,retainedSharedMetadata:0};
      function progress(stage,message,count=0,phaseProcessed=0){processedTotal+=count;
        try{input.onProgress?.({stage,message,processed:processedTotal,phaseProcessed,removedBytes:result.removedBytes});}catch{/* Rendering cannot interrupt committed storage work. */}}
      const context={signal:input.signal,phase:'preflight',report:progress};
      return locked(()=>withDatabases(async dbs=>{
        progress('preflight:prepare','削除する案件と保存履歴を確認しています。');
        active();
        const plan=await preflight(dbs,input.localProjectId,input.expectedName),main=dbs.get('surveyFieldNoteDB');
        if(object(plan.saved?.totals))for(const k of ['removedFiles','removedBytes','removedHistoryEntries'])if(Number.isSafeInteger(plan.saved.totals[k])&&plan.saved.totals[k]>=0)result[k]=plan.saved.totals[k];
        const mark={localProjectId:plan.localProjectId,name:plan.name,status:'deleting',startedAt:plan.saved?.startedAt||new Date(now()).toISOString(),drawingIds:[...plan.ids],scopes:plan.scopes,
          accountedHistorySeqs:[...(plan.saved?.accountedHistorySeqs||[])],pendingHistoryVerification:[...(plan.saved?.pendingHistoryVerification||[])],
          ...(plan.scopes.length===1?{ownerId:plan.scopes[0].ownerId,cloudProjectId:plan.scopes[0].projectId}:{})};
        insist(Array.isArray(mark.accountedHistorySeqs)&&mark.accountedHistorySeqs.every(Number.isSafeInteger),'PURGE_MARKER','保存履歴の削除件数を確認できません。');
        async function checkpoint(stage,outcome){mark.totals={removedFiles:result.removedFiles,removedBytes:result.removedBytes,removedHistoryEntries:result.removedHistoryEntries};saveMark(mark);
          await options.onCheckpoint?.({stage,...result,...(Number.isSafeInteger(outcome?.rowSeq)?{rowSeq:outcome.rowSeq}:{})});}
        active();saveMark(mark);context.phase='delete';progress('prepared','削除対象を確認しました。端末内の整理を開始します。');
        async function verifySavedHistory(item,stage='history-verify'){
          context.rowSeq=item.seq;
          const row=await get(main,LOG,item.seq);
          insist(row?.seq===item.seq&&row.id===item.rowId&&!pruneJournal(row,plan).changed,'PURGE_PIN_CONFLICT','残す案件の保存履歴が一致しません。データを保持して停止しました。');
          await verifyBlobAccess(row,stage);active();
        }
        // A mixed history row can retain another project's Blob. WebKit may
        // invalidate that backing file when the same row is overwritten. Keep
        // a separately committed, retained-only record and rewrite using the
        // Blobs reread from that record, never the soon-to-be-overwritten row.
        async function protectHistory(seq,recovering=false){
          context.rowSeq=seq;
          const pinKey=PIN_PREFIX+plan.localProjectId+':'+seq,receiptKey='retention-receipt:'+seq;
          let pin=await get(main,CONTROL,pinKey);
          if(!pin){
            insist(!recovering,'PURGE_PIN_CONFLICT','中断した写真の一時保管が見つかりません。データを保持して停止しました。');
            const row=await get(main,LOG,seq),next=pruneJournal(row,plan);
            if(!next.changed)return;
            insist(next.value&&!retainedBlobs(next.value).next().done,'PURGE_PIN_FORMAT','残す写真の保存履歴を確認できません。');
            const receipt=await get(main,CONTROL,receiptKey),repair=plan.receiptRepairs.has(seq)?plan.receiptRepairs.get(seq):receipt;
            const retained=await freshRetained(next.value,'history-copy-pin');active();
            pin={version:1,kind:PIN_KIND,localProjectId:plan.localProjectId,rowId:row.id,seq,
              beforeDescriptor:fullDescriptor(row),retainedDescriptor:fullDescriptor(next.value),retained,
              receiptBeforeDescriptor:fullDescriptor(receipt),receiptAfterDescriptor:fullDescriptor(repair===null?undefined:repair),
              receiptAfter:repair===null?undefined:repair,removedStats:blobCounts(next.removed)};
            validatePin(plan,pinKey,pin,row,receipt);
            await mutate(main,CONTROL,tx=>tx.objectStore(CONTROL).add(pin,pinKey));
            await checkpoint('history-pin',{rowSeq:seq});active();
          }
          // Materialize again from the durable pin. Persisting its DB-backed
          // Blob object directly would only move the same file-lifetime hazard
          // to pin removal; the replacement must have independent byte backing.
          pin=await get(main,CONTROL,pinKey);
          validatePin(plan,pinKey,pin,await get(main,LOG,seq),await get(main,CONTROL,receiptKey));
          progress('history-pin','残す案件の写真を確認しています。');const replacement=await freshRetained(pin.retained,'history-copy-journal');active();
          await mutate(main,[LOG,CONTROL],(tx,guard)=>{
            const journal=tx.objectStore(LOG),control=tx.objectStore(CONTROL),requests=[journal.get(seq),control.get(receiptKey),control.get(pinKey)];let remaining=3;
            for(const request of requests)request.onsuccess=()=>{if(guard.settled)return;guard.touch();if(--remaining)return;
              try{const latestPin=requests[2].result;
                insist(fullDescriptor(latestPin)===fullDescriptor(pin),'PURGE_PIN_CONFLICT','残す写真の一時保管が変わっています。上書きせず停止しました。');
                validatePin(plan,pinKey,latestPin,requests[0].result,requests[1].result);
                journal.put(replacement,seq);if(pin.receiptAfter===undefined)control.delete(receiptKey);else control.put(pin.receiptAfter,receiptKey);
              }catch(error){guard.abort(error);}};
          });
          if(!mark.accountedHistorySeqs.includes(seq)){
            result.removedFiles+=pin.removedStats.files;result.removedBytes+=pin.removedStats.bytes;result.removedHistoryEntries++;
            mark.accountedHistorySeqs.push(seq);
          }
          mark.pendingHistoryVerification=[{seq,rowId:pin.rowId}];
          await checkpoint('history-rewrite',{rowSeq:seq});active();
          const rewritten=await get(main,LOG,seq),receipt=await get(main,CONTROL,receiptKey);
          insist(fullDescriptor(rewritten)===pin.retainedDescriptor&&fullDescriptor(receipt)===pin.receiptAfterDescriptor,
            'PURGE_PIN_VERIFY','残す案件の保存結果を確認できません。一時保管を残して停止しました。');
          await verifySavedHistory({seq,rowId:pin.rowId},'history-before-pin-remove');
          await checkpoint('history-verified',{rowSeq:seq});active();
          await mutate(main,CONTROL,(tx,guard)=>{const control=tx.objectStore(CONTROL),request=control.get(pinKey);
            request.onsuccess=()=>{if(guard.settled)return;try{
              insist(fullDescriptor(request.result)===fullDescriptor(pin),'PURGE_PIN_CONFLICT','残す写真の一時保管が変わっています。データを保持して停止しました。');control.delete(pinKey);
            }catch(error){guard.abort(error);}};});
          await checkpoint('history-pin-removed',{rowSeq:seq});active();
          // Do not mark the project deleted until the surviving journal Blob
          // remains readable after removing its temporary record as well.
          await verifySavedHistory({seq,rowId:pin.rowId},'history-after-pin-remove');
          mark.pendingHistoryVerification=[];await checkpoint('history-stable',{rowSeq:seq});active();
        }
        for(const item of plan.pins)await protectHistory(item.pin.seq,true);
        for(const item of [...mark.pendingHistoryVerification]){await verifySavedHistory(item);mark.pendingHistoryVerification=[];await checkpoint('history-stable',{rowSeq:item.seq});active();}
        const selectedScope=key=>ownScope(decodeScope(key),plan),selectedMigration=key=>ownScope(decodeScope(key,true),plan);
        for(const [name,store,selected]of [
          ['sentlog-delta-migration-v1','items',(_,key)=>selectedMigration(key)],
          ['sentlog-delta-migration-v1','sessions',(row,key)=>selectedMigration(key)&&row?.localProjectId===plan.localProjectId],
          ['sentlog-delta-assets-v1','assets',(row,key)=>selectedScope(key)&&ownScope(row?.scope,plan)],
          ['sentlog-delta-v1','replicas',(row,key)=>selectedScope(key)&&ownScope(row?.scope,plan)],
          ['sentlog-original-photos-v1','photos',(_,key)=>typeof key==='string'&&plan.ids.has(key.split(':')[0])],
          ['sentlog-original-photos-v1','meta',(row)=>row?.projectId===plan.localProjectId||plan.ids.has(row?.drawingId)]
        ])await walk(dbs.get(name),store,'readwrite',(row,key,cursor)=>{if(selected(row,key)){countRemoved(row,result);cursor.delete();result.removedHistoryEntries++;}},outcome=>checkpoint(name+'/'+store,outcome),
          {stage:name+'/'+store,...(['items','photos'].includes(store)?{readValue:key=>selected(undefined,key)}:{})});
        for(const seq of plan.blobRewriteKeys)await protectHistory(seq);
        await walk(main,[LOG,CONTROL],'readwrite',(row,key,cursor,store,tx)=>{const next=pruneJournal(row,plan);if(!next.changed)return;
          insist(!next.value||retainedBlobs(next.value).next().done,'PURGE_PIN_REQUIRED','残す写真の保存が完了していません。データを保持して停止しました。');
          countRemoved(next.removed,result);if(next.value===null)cursor.delete();else cursor.update(next.value);result.removedHistoryEntries++;
          if(plan.receiptRepairs.has(row.seq)){const receipt=plan.receiptRepairs.get(row.seq),control=tx.objectStore(CONTROL),key='retention-receipt:'+row.seq;
            if(receipt===null)control.delete(key);else control.put(receipt,key);}
        },outcome=>checkpoint('history',outcome),{stage:'history'});
        await walk(main,CONTROL,'readwrite',(row,key,cursor)=>{
          insist(row?.kind!==PIN_KIND&&!(typeof key==='string'&&key.startsWith(PIN_PREFIX)),'PURGE_PIN_PENDING','写真の一時保管が残っています。同じ案件の削除を再開してください。');
          const ownProject=object(row)&&row.localProjectId===plan.localProjectId;
          const ownFileState=typeof key==='string'&&key.startsWith('file:')&&ownFile(key.slice(5),plan);
          const receipt=object(row)&&row.kind==='retention-receipt'&&(row.resolvedProjectIds||[]).length>0&&(row.resolvedProjectIds||[]).every(x=>x===plan.localProjectId);
          if(ownProject||ownFileState||receipt){countRemoved(row,result);cursor.delete();result.removedHistoryEntries++;}
          else if(object(row)&&row.kind==='binding'&&Array.isArray(row.cutoff?.rawEntries)){
            // A different project's certified cutoff is immutable. Its small
            // historical workspace metadata must not invalidate that proof.
            if(row.cutoff.rawEntries.some(([k,v])=>k===WS&&typeof v==='string'&&workspace(v).projects.some(p=>p?.id===plan.localProjectId)))result.retainedSharedMetadata++;
          }
        },outcome=>checkpoint('control',outcome),{stage:'control'});
        await walk(main,'files','readwrite',(row,key,cursor)=>{
          if(typeof key!=='string')return;
          if(ownFile(key,plan)||key.startsWith(PREFIX)&&ownRaw(key.slice(PREFIX.length),plan)||ownRaw(key,plan)){
            countRemoved(row,result);cursor.delete();result.removedHistoryEntries++;return;}
          if(key===ARCHIVE){const next=pruneEntries(row?.entries,plan);if(next.changed){cursor.update({...row,entries:next.value});result.removedHistoryEntries++;}return;}
          if(key===PREFIX+WS||key===WS){const next=pruneWorkspace(row,plan);if(next!==row)cursor.update(next);return;}
          if(key===META){insist(object(row)&&Number.isSafeInteger(Number(row.revision)),'PURGE_FORMAT','案件の管理情報を確認できません。');cursor.update({...row,revision:Number(row.revision)+1,updatedAt:new Date(now()).toISOString()});}
        },outcome=>checkpoint('files',outcome),{stage:'files',readValue:key=>typeof key==='string'&&(
          ownFile(key,plan)||key.startsWith(PREFIX)&&ownRaw(key.slice(PREFIX.length),plan)||ownRaw(key,plan)||
          [ARCHIVE,PREFIX+WS,WS,META].includes(key))});
        const legacyKeys=[];for(let i=0;i<storage.length;i++)legacyKeys.push(storage.key(i));
        for(const key of legacyKeys){if(ownRaw(key,plan))storage.removeItem(key);else if(key===WS){const old=storage.getItem(key),next=pruneWorkspace(old,plan);if(next!==old)storage.setItem(key,next);}}
        const intentRaw=storage.getItem('sentlogPhotoCaptureIntentV1');if(intentRaw!==null){const next=pruneCaptureIntent(intentRaw,plan);if(next!==intentRaw)storage.setItem('sentlogPhotoCaptureIntentV1',next);}
        // Confirm all current file references and independent scoped copies are
        // gone. The exclusion marker stays 'deleting' if verification fails.
        context.phase='verify';progress('verify:prepare','削除結果を確認しています。');active();
        const final=workspace(await get(main,'files',PREFIX+WS));insist(!final.projects.some(p=>p?.id===plan.localProjectId),'PURGE_VERIFY','案件一覧の削除結果を確認できません。再開してください。');
        await walk(main,'files','readonly',(row,key)=>{insist(!(ownFile(key,plan)||typeof key==='string'&&key.startsWith(PREFIX)&&ownRaw(key.slice(PREFIX.length),plan)),
          'PURGE_VERIFY','端末内に対象ファイルが残っています。再開してください。');},null,{keys:true});
        await walk(main,LOG,'readonly',row=>insist(!pruneJournal(row,plan).changed,'PURGE_VERIFY','対象の編集履歴が残っています。再開してください。'));
        await walk(main,CONTROL,'readonly',(row,key)=>insist(!(object(row)&&row.localProjectId===plan.localProjectId||typeof key==='string'&&key.startsWith('file:')&&ownFile(key.slice(5),plan)),
          'PURGE_VERIFY','対象の保存控えが残っています。再開してください。'));
        for(const [name,store,selected]of [
          ['sentlog-delta-migration-v1','items',(_,key)=>selectedMigration(key)],
          ['sentlog-delta-migration-v1','sessions',(row,key)=>selectedMigration(key)||row?.localProjectId===plan.localProjectId],
          ['sentlog-delta-assets-v1','assets',(row,key)=>selectedScope(key)||ownScope(row?.scope,plan)],
          ['sentlog-delta-v1','replicas',(row,key)=>selectedScope(key)||ownScope(row?.scope,plan)],
          ['sentlog-original-photos-v1','photos',(_,key)=>typeof key==='string'&&plan.ids.has(key.split(':')[0])],
          ['sentlog-original-photos-v1','meta',(row)=>row?.projectId===plan.localProjectId||plan.ids.has(row?.drawingId)]
        ])await walk(dbs.get(name),store,'readonly',(row,key)=>insist(!selected(row,key),'PURGE_VERIFY','対象の写真・同期用控えが残っています。再開してください。'),null,
          ['items','photos'].includes(store)?{keys:true}:{});
        mark.status='deleted';mark.completedAt=new Date(now()).toISOString();mark.totals={removedFiles:result.removedFiles,removedBytes:result.removedBytes,removedHistoryEntries:result.removedHistoryEntries};saveMark(mark);
        result.completed=true;result.status='deleted';progress('complete','この端末からの削除が完了しました。');return result;
      }),context);
    }
    return Object.freeze({progressVersion:2,inspect,inspectProject,purge,get busy(){return busy;}});
  }
  const defaults=create();return Object.freeze({version:1,progressVersion:2,markerKey:MARK,create,inspect:(...x)=>defaults.inspect(...x),inspectProject:(...x)=>defaults.inspectProject(...x),purge:(...x)=>defaults.purge(...x)});
});
