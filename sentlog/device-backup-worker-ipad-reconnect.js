/* Standalone, read-only, all-known-IDB archive. No app/sync or DB writer is imported.
 * This is an acquisition prototype, NOT a verified reset/restore utility.
 */
'use strict';
importScripts('./original-photo-zip.js','./blob-sha256.js','./device-backup-core.js');
const zip=self.SentlogOriginalPhotoZip,hash=self.SentlogBlobSha256,codec=self.SentlogDeviceBackupCore;
const KNOWN=['surveyFieldNoteDB','sentlog-original-photos-v1','sentlog-delta-migration-v1','sentlog-delta-assets-v1','sentlog-delta-v1','sentlogSyncTrafficV1','sentlog-pc-sync'];
const NS='sentlog-device-backup-temp-v1';
let current=null,completed=null;
const fault=(message,code='BACKUP_FAILED')=>Object.assign(Error(message),{code});
const check=job=>{if(job.cancel.signal.aborted)throw fault('バックアップを中止しました','BACKUP_CANCELLED');};
const notify=(stage,details={})=>self.postMessage({type:'progress',stage,...details});
const nameSafe=s=>String(s).replace(/[^a-z0-9_-]/ig,'_').slice(0,50);
async function existingDb(name){
 return new Promise((resolve,reject)=>{
  const req=indexedDB.open(name);let created=false;
  req.onupgradeneeded=()=>{created=true;try{req.transaction.abort();}catch{}};
  req.onerror=()=>{
   if(created||req.error?.name==='AbortError')resolve(null);
   else reject(req.error||fault('保存領域の確認に失敗しました'));
  };
  req.onblocked=()=>reject(fault('別の画面が保存領域を使用しています。変更せず停止しました'));
  req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>db.close();resolve(db);};
 });
}
async function listNames(){
 if(typeof indexedDB.databases!=='function')return {names:KNOWN,complete:false};
 const all=await indexedDB.databases();
 if(!Array.isArray(all))throw fault('保存領域の一覧を確認できません');
 const matches=all.map(x=>x.name).filter(n=>typeof n==='string'&&(KNOWN.includes(n)||n.startsWith('sentlog')||n.startsWith('surveyFieldNote')));
 return {names:[...new Set([...KNOWN,...matches])],complete:true};
}
// Capture the actual store/index definitions for isolated restoration, not
// just the data values. The next auto-increment counter is not exposed by
// IndexedDB and cannot be reconstructed exactly without a write.
function readSchema(db,name){
 const tx=db.transaction(name,'readonly'),store=tx.objectStore(name);
 return {keyPath:store.keyPath,autoIncrement:store.autoIncrement,
  nextAutoIncrementKeyKnown:false,
  indexes:Array.from(store.indexNames).map(indexName=>{
   const index=store.index(indexName);
   return {name:index.name,keyPath:index.keyPath,unique:index.unique,multiEntry:index.multiEntry};
  })};
}
function listKeys(db,storeName){
 return new Promise((resolve,reject)=>{
  const keys=[];let tx,done=false;
  try{
   tx=db.transaction(storeName,'readonly');
   const req=tx.objectStore(storeName).openKeyCursor();
   req.onsuccess=()=>{const c=req.result;if(c){keys.push(c.key);c.continue();}};
   req.onerror=()=>{done=true;reject(req.error||fault('記録キーを取得できません'));};
   tx.oncomplete=()=>{if(!done){done=true;resolve(keys);}};
   tx.onabort=()=>{if(!done){done=true;reject(tx.error||fault('記録キーの取得が中断されました'));}};
  }catch(error){reject(error);}
 });
}
function readValue(db,storeName,key){
 return new Promise((resolve,reject)=>{
  let tx,received,exists=0,finished=false;
  try{
   tx=db.transaction(storeName,'readonly');const store=tx.objectStore(storeName);
   store.get(key).onsuccess=e=>{
    received=e.target.result;
    // A browser folder permission is not portable. Preserve its description
    // in the relay inventory without transferring an OS capability.
    if(current?.relay&&db.name==='sentlog-pc-sync'&&storeName==='kv'&&key==='root'
       &&received?.kind==='directory'&&typeof received.getFileHandle==='function')
     received={directoryName:received.name,permissionMustBeSelectedAgain:true};
   };
   store.count(key).onsuccess=e=>{exists=e.target.result;};
   tx.oncomplete=()=>{if(!finished){finished=true;exists===1?resolve(received):reject(fault('バックアップ中に記録が変更されました','SOURCE_CHANGED'));}};
   tx.onabort=()=>{if(!finished){finished=true;reject(tx.error||fault('記録の取得が中断されました'));}};
  }catch(error){reject(error);}
 });
}

/* iPad-only recovery: reopen read-only IDB handles if WebKit closes them.
   A failed record is never skipped or certified. */
function retryableDbConnection(e){
 const m=String(e?.message||e||'');
 return /The database connection is closing|database connection (?:is )?closed|connection is closed|Indexed Database server/i.test(m)||
  (e?.name==='InvalidStateError'&&/database|transaction|connection/i.test(m));
}
async function retryReadOnly(job,state,action){
 for(let i=0;i<3;i++){
  check(job);
  try{return await action(state.db);}
  catch(error){
   if(!retryableDbConnection(error)||i===2)throw error;
   check(job);
   try{state.db?.close();}catch{}
   const reopened=await existingDb(state.name);
   if(!reopened)throw fault('再接続時に保存領域が見つかりません。元データには触れていません','SOURCE_CHANGED');
   if(reopened.version!==state.version||
      JSON.stringify(Array.from(reopened.objectStoreNames))!==JSON.stringify(state.stores)){
     reopened.close();throw fault('バックアップ中にDBの構造が変化しました。元データには触れていません','SOURCE_CHANGED');
   }
   state.db=reopened;
   notify('iPad保存接続を再接続しました',{database:state.name,attempt:i+1});
  }
 }
}

// Compare the serialized record without ZIP transport-only CRC fields. Binary
// payloads are rehashed in bounded chunks, never copied into another archive.
// A successful second read is not a cross-database atomic snapshot.
async function recordFingerprint(job,key,value,stem){
 let seq=0;
 const pack=async blob=>{
  check(job);
  return {path:stem+'-binary-'+String(++seq).padStart(3,'0')+'.bin',size:blob.size,
   sha256:await hash.digest(blob,{signal:job.cancel.signal,validate:()=>check(job)})};
 };
 const encoded={key:await codec.encode(key,pack),value:await codec.encode(value,pack)};
 return encodedFingerprint(job,encoded);
}
function encodedFingerprint(job,encoded){
 const json=JSON.stringify(encoded,(k,v)=>k==='crc32'?undefined:v);
 return hash.digest(new Blob([json],{type:'application/json;charset=utf-8'}),
  {signal:job.cancel.signal,validate:()=>check(job)});
}
async function verifyStoreValues(job,state,storeName,keys,base,fingerprints){
 for(let n=0;n<keys.length;n++){
  check(job);
  const key=keys[n],value=await retryReadOnly(job,state,db=>readValue(db,storeName,key));
  const stem=base+'/item-'+String(n+1).padStart(7,'0');
  if(await recordFingerprint(job,key,value,stem)!==fingerprints[n])
   throw fault('書き出し中に同じキーの記録内容が変更されました。ZIPは無効です','SOURCE_CHANGED');
 }
}
// Recheck all previously exported databases after the last store was read.
// This narrows the mixed-generation window without retaining source Blobs or
// blocking application writes. It still does NOT provide an atomic snapshot.
async function verifyExportSources(job,discovered,plans){
 const now=await listNames();
 const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
 const changed=()=>fault('書き出し中に保存領域の構成または記録が変更されました。ZIPは無効です','SOURCE_CHANGED');
 if(now.complete!==discovered.complete||!same([...now.names].sort(),[...discovered.names].sort()))throw changed();
 for(const plan of plans){
  check(job);
  const db=await existingDb(plan.info.name);
  let state=null;
  try{
   // An absent DB has no info.stores array. Check absence before accessing it.
   if(!plan.info.present){if(db)throw changed();continue;}
   if(!db||!Array.isArray(plan.info.stores))throw changed();
   const expectedStores=plan.info.stores.map(x=>x.name);
   if(db.version!==plan.info.version||!same(Array.from(db.objectStoreNames),expectedStores))throw changed();
   state={name:plan.info.name,db,version:plan.info.version,stores:expectedStores};
   for(const {meta,keys,base,fingerprints} of plan.stores){
    check(job);
    if(!same(await retryReadOnly(job,state,db=>readSchema(db,meta.name)),meta.schema))throw changed();
    await verifyStoreValues(job,state,meta.name,keys,base,fingerprints);
    meta.valuesStableOnSecondRead=true;
    const after=await retryReadOnly(job,state,db=>listKeys(db,meta.name));
    // Compare semantic IDB keys without another complete encoded inventory.
    meta.keysStable=keys.length===after.length&&keys.every((key,i)=>indexedDB.cmp(key,after[i])===0);
    if(!meta.keysStable)throw changed();
   }
  }finally{(state?.db||db)?.close();}
 }
 check(job);
}
async function makeSink(job,handle,streamPort){
 if(streamPort){
  // ZIP blocks are transferred one at a time only when the download stream
  // requests them. The archive is never accumulated in a giant Blob.
  let credit=0,waiting=null,failed=null,closed=false,position=0,ending=false,endAck=false;
  function notifyWaiter(){
   const pending=waiting;waiting=null;
   if(pending){if(failed)pending.reject(failed);else pending.resolve();}
  }
  streamPort.onmessage=event=>{
   const message=event.data||{};
   if(message.type==='next'){
    if(!closed&&!ending&&credit<1){credit=1;notifyWaiter();}
   }else if(message.type==='abort'){
    failed=fault('ZIPのダウンロードが中断されました','BACKUP_STREAM_ABORTED');
    notifyWaiter();
   }else if(message.type==='end-ack'&&ending&&!closed){
    if(message.bytes!==position)failed=fault('ZIP受信量の照合に失敗しました','BACKUP_STREAM_SIZE');
    else endAck=true;
    notifyWaiter();
   }
  };
  streamPort.start();
  async function awaitCredit(){
   check(job);if(failed)throw failed;
   if(credit)return;
   let timer;
   const signal=job.cancel.signal;
   const onCancel=()=>{failed=fault('バックアップを中止しました','BACKUP_CANCELLED');notifyWaiter();};
   try{
    await Promise.race([
     new Promise((resolve,reject)=>{waiting={resolve,reject};signal.addEventListener('abort',onCancel,{once:true});if(signal.aborted)onCancel();}),
     new Promise((_,reject)=>{timer=setTimeout(()=>reject(fault('ZIPの保存先が応答しません。元データは変更していません。','BACKUP_STREAM_TIMEOUT')),job.relay ? 180000 : 45000);})
    ]);
   }finally{clearTimeout(timer);waiting=null;signal.removeEventListener('abort',onCancel);}
   check(job);if(failed)throw failed;
   if(!credit)throw fault('ZIP保存先との通信を確認できません','BACKUP_STREAM_ABORTED');
  }
  return {kind:'stream',write:async bytes=>{
    await awaitCredit();credit=0;
    const block=bytes.slice();
    streamPort.postMessage({type:'chunk',buffer:block.buffer},[block.buffer]);
    position+=bytes.length;
    return bytes.length;
   },
   close:async()=>{
    // Require the bridge's byte-count ACK, not merely a successful postMessage.
    // This still does NOT certify that the browser/OS persisted the file.
    check(job);if(failed)throw failed;ending=true;
    let timer;const signal=job.cancel.signal;
    const onCancel=()=>{failed=fault('バックアップを中止しました','BACKUP_CANCELLED');notifyWaiter();};
    try{
     await new Promise((resolve,reject)=>{
      waiting={resolve,reject};signal.addEventListener('abort',onCancel,{once:true});
      timer=setTimeout(()=>reject(fault('ZIP受信完了を確認できません。保存済みと判定しません。','BACKUP_STREAM_TIMEOUT')),job.relay ? 180000 : 15000);
      if(signal.aborted){onCancel();return;}
      streamPort.postMessage({type:'end',bytes:position});
     });
     check(job);if(failed)throw failed;
     if(!endAck)throw fault('ZIP受信完了を確認できません','BACKUP_STREAM_ABORTED');
     closed=true;streamPort.close();
    }finally{clearTimeout(timer);waiting=null;signal.removeEventListener('abort',onCancel);}
   },
   abort:async()=>{closed=true;failed=fault('バックアップを中止しました');notifyWaiter();try{streamPort.postMessage({type:'abort'});}catch{}streamPort.close();},
   file:async()=>({size:position})
  };
 }

 if(handle){
  // A desktop picker can return an existing file. Never replace a nonempty
  // destination; request exclusive access where the browser implements it.
  // The second check is not an atomic filesystem compare-and-swap.
  const empty=async()=>{
   if((await handle.getFile()).size!==0)throw fault('既存のZIPやファイルには上書きしません。新しい保存先を指定してください。','BACKUP_DESTINATION_EXISTS');
   check(job);
  };
  await empty();
  const writer=await handle.createWritable({keepExistingData:false,mode:'exclusive'});
  let phase='open';
  return {kind:'direct',write:async bytes=>{
    check(job);if(phase!=='open')throw fault('ZIP保存先が閉じています');
    await writer.write(bytes);return bytes.length;
   },
   close:async()=>{
    await empty();if(phase!=='open')throw fault('ZIP保存先が閉じています');
    phase='closing';try{await writer.close();phase='closed';}catch(error){phase='failed';throw error;}
   },
   abort:async()=>{if(phase==='closed'||phase==='aborted')return;phase='aborted';await writer.abort();},
   file:async()=>{if(phase!=='closed')throw fault('ZIPの保存が完了していません');return handle.getFile();}
  };
 }
 if(!navigator.storage?.getDirectory){
  // WebKit without OPFS: a tightly bounded, in-memory archive for small
  // datasets only. Never allow a large iPhone backup to exhaust RAM.
  const LIMIT=24*1024*1024;
  let parts=[],size=0,closed=false;
  notify('このブラウザーには端末内ZIP一時保存機能がありません。少量の記録のみ確認します。');
  return {kind:'memory',
   write:async bytes=>{
    check(job);
    if(closed||size+bytes.byteLength>LIMIT)throw fault(
     'この端末では24MiBを超えるZIPを安全に作成できません。データは一切変更していません。元写真などは別途保全してください。',
     'BACKUP_MEMORY_LIMIT');
    parts.push(bytes.slice());
    size+=bytes.byteLength;
    return bytes.byteLength;
   },
   close:async()=>{closed=true;},
   abort:async()=>{parts=[];size=0;closed=true;},
   file:async()=>{if(!closed)throw fault('ZIPをまだ保存していません');return new Blob(parts,{type:'application/zip'});}
  };
 }
 // StorageManager estimates browser-origin quota, not physical free space.
 // Reserve headroom throughout staging, not just at startup. Estimate updates
 // may lag writes; account for our own bytes independently of reported usage.
 // This guard applies ONLY to the temporary OPFS ZIP, never to direct sinks.
 const RESERVE=64*1024*1024,RECHECK=8*1024*1024;
 let position=0,lastEstimateAt=0,initialUsage=null,allowedEnd=Infinity;
 const quotaError=()=>fault('ZIPの一時保存に十分な空き容量を確認できません。元データを変更せず停止しました。端末外への単一ZIP直接保存は未確認です。','BACKUP_QUOTA');
 async function refreshQuota(){
  const estimate=await navigator.storage?.estimate?.();
  check(job);
  lastEstimateAt=position;
  if(!Number.isFinite(estimate?.quota)||!Number.isFinite(estimate?.usage))return;
  if(initialUsage===null)initialUsage=Math.max(0,estimate.usage-position);
  // Never increase the staging budget during this attempt: a stale estimate
  // must not make an almost-full origin appear to have recovered free space.
  const maxUsage=Math.max(estimate.usage,initialUsage+position);
  allowedEnd=Math.min(allowedEnd,position+estimate.quota-maxUsage-RESERVE);
  if(position>allowedEnd)throw quotaError();
 }
 await refreshQuota();
 const root=await navigator.storage.getDirectory();
 const dir=await root.getDirectoryHandle(NS,{create:true});
 const id='backup-'+crypto.randomUUID();
 let folder,writer;
 try{
  folder=await dir.getDirectoryHandle(id,{create:true});
  const out=await folder.getFileHandle('snapshot.zip',{create:true});
  writer=await out.createSyncAccessHandle();
  check(job);
  return {kind:'opfs',dir,id,out,
   write:async bytes=>{
    check(job);
    if(position+bytes.length-lastEstimateAt>=RECHECK)await refreshQuota();
    if(position+bytes.length>allowedEnd)throw quotaError();
    let at=0;
    while(at<bytes.length){
     const n=writer.write(bytes.subarray(at),{at:position});
     if(!Number.isSafeInteger(n)||n<1||n>bytes.length-at)throw fault('ZIPを保存できません');
     position+=n;at+=n;
    }
    return bytes.length;
   },
   close:async()=>{writer.flush();writer.close();},abort:async()=>{try{writer.close();}catch{}},file:async()=>out.getFile()};
 }catch(error){
  try{writer?.close();}catch{}
  // Only this invocation's randomly named temporary ZIP directory is eligible.
  // Never scan or remove existing archives, original files or other namespaces.
  if(folder)await cleanupFailedAttempt({kind:'opfs',dir,id},error);
  throw error;
 }
}
async function removeStaging(sink){
 if(sink?.kind!=='opfs')return;
 try{await sink.dir.removeEntry(sink.id,{recursive:true});}
 catch(error){if(error?.name!=='NotFoundError')throw error;}
}
async function cleanupFailedAttempt(sink,error){
 try{await removeStaging(sink);}
 catch(cleanupError){
  throw fault(String(error?.message||error)+'。今回の作業用ZIPを整理できませんでした。元データには触れていません。再実行すると空き容量をさらに消費する可能性があります。','BACKUP_STAGING_CLEANUP');
 }
}
// localStorage is window-only. Ask the source UI to re-read its allowlisted
// keys before finalizing; an absent/unresponsive UI must not certify the ZIP.
async function verifyLocalSnapshot(job){
 check(job);
 const signal=job.cancel.signal;
 let timer,abort;
 try{
  await new Promise((resolve,reject)=>{
   abort=()=>reject(fault('バックアップを中止しました','BACKUP_CANCELLED'));
   job.localCheck=stable=>stable===true?resolve():reject(fault(
    '書き出し中に端末のローカル保存記録が変更されたか、再照合できませんでした。ZIPは無効です','SOURCE_CHANGED'));
   signal.addEventListener('abort',abort,{once:true});
   timer=setTimeout(()=>reject(fault('端末のローカル保存記録を再照合できません。ZIPは無効です','BACKUP_LOCAL_TIMEOUT')),15000);
   if(signal.aborted){abort();return;}
   self.postMessage({type:'local-check'});
  });
 }finally{
  clearTimeout(timer);signal.removeEventListener('abort',abort);job.localCheck=null;
 }
 check(job);
}
async function makeArchive(job,options){
 const started=job.relay ? new Date(options.relayStarted).toISOString() : new Date().toISOString();
 const discovered=await listNames();
 if(job.relay&&!options.streamPort)throw fault('クラウド退避の送信先がありません');
 // The fallback list is incomplete on older Safari. This limitation is explicit in manifest.
 const picked=options.saveHandle||null;
 let sink=null,plans=[],count=0,binaryCount=0,bytes=0,archiveBytes=0;
 try{
  sink=await makeSink(job,picked,options.streamPort);job.sink=sink;
  const zipWriter=zip.createWriter({signal:job.cancel.signal,write:sink.write});
  // Stable entry timestamps let an interrupted relay reuse acknowledged blocks.
  let sourceLabel='';
  const writer=job.relay ? {
   add(entry){
    options.streamPort.postMessage({type:'source',name:sourceLabel||entry.path});
    return zipWriter.add({...entry,modifiedAt:started});
   },
   close:()=>zipWriter.close()
  } : zipWriter;
  const manifest={format:'sentlog-device-raw-backup',version:1,exportedAt:started,
   backupSource:'read-only-indexeddb',deviceLabel:String(options.deviceLabel||'').slice(0,64),
   databaseDiscoveryComplete:discovered.complete,
   excludes:['Authentication credentials','Cache Storage','OPFS temporary archives','In-memory unsaved edits'],
   restorationVerified:false,resetAllowed:false,crossDatabaseAtomic:false,schemaCaptured:true,
   warning:'このZIPの保存だけで端末を初期化してはいけません。再読み込み照合・全端末突合・復元テストが必要です。',
   databases:[],localStorage:{includedKeys:[],excludedKeyCount:options.excludedLocalCount||0}};
  const log=[];
  async function blobEntry(blob,path){
   check(job);const sha256=await hash.digest(blob,{signal:job.cancel.signal,validate:()=>{check(job);}});
   const out=await writer.add({path,blob});
   if(out.size!==blob.size)throw fault('ファイルの読み取り量が違います','BACKUP_SIZE');
   binaryCount++;bytes+=blob.size;
   return {path:out.path,size:out.size,sha256,crc32:out.crc32};
  }
  const textBlob=text=>new Blob([text],{type:'application/json;charset=utf-8'});
  // Attach a human-readable comment inventory to the SAME one-file ZIP.
  // Keep all original shapes in the raw per-record JSON; these rows are
  // convenience output only and never a substitute for the raw state.
  let commentWorkspace=null;const commentDrawings=new Map(),idbDrawingKeys=new Set();
  const drawingPrefix='surveyFieldNoteDrawingV1:',recordPrefix='__sentlog_record__:';
  const readCommentSource=(dbName,storeName,key,value)=>{
   if(dbName!=='surveyFieldNoteDB'||storeName!=='files'||typeof key!=='string')return;
   // IndexedDB is the durable record source. Never substitute a possibly stale
   // local copy for an existing IndexedDB drawing, even if parsing fails.
   if(key.startsWith(recordPrefix+drawingPrefix))idbDrawingKeys.add(key.slice((recordPrefix+drawingPrefix).length));
   if(typeof value!=='string')return;
   try{
    if(key===recordPrefix+'surveyFieldNoteWorkspaceV1'){
      const w=JSON.parse(value);if(Array.isArray(w?.projects))commentWorkspace=w;
    }else if(key.startsWith(recordPrefix+drawingPrefix)){
      const d=JSON.parse(value);
      if(Array.isArray(d?.shapes))commentDrawings.set(key.slice((recordPrefix+drawingPrefix).length),d);
    }
   }catch{ /* Preserve the raw data unchanged, even if preview is malformed. */ }
  };
  const csvCell=value=>{
   let v=value===undefined||value===null?'':String(value);
   // Guard spreadsheet formula injection, including leading whitespace.
   if(/^\s*[=+@\-]/.test(v))v="'"+v;
   return '"'+v.replace(/"/g,'""')+'"';
  };
  const shapeComment=shape=>{
   const keys=['comment','comments','memo','note','notes','description','text','remarks','remark','detail','label'];
   const all=[];
   for(const key of keys)if(shape&&Object.prototype.hasOwnProperty.call(shape,key)){
    const v=shape[key];
    if(v!==null&&v!==undefined)all.push(key+': '+(typeof v==='object'?JSON.stringify(v):String(v)));
   }
   return all.join(' / ');
  };
  for(let di=0;di<discovered.names.length;di++){
   check(job);const name=discovered.names[di],db=await existingDb(name);
   if(!db){const info={name,present:false};manifest.databases.push(info);plans.push({info,stores:[]});continue;}
   const state={name,db,version:db.version,stores:Array.from(db.objectStoreNames)};
   try{
    const info={name,present:true,version:db.version,stores:[]};manifest.databases.push(info);
    const plan={info,stores:[]};plans.push(plan);
    const stores=state.stores;
    for(let si=0;si<stores.length;si++){
     check(job);const storeName=stores[si],base='databases/'+String(di).padStart(2,'0')+'/'+String(si).padStart(2,'0');
     const keys=await retryReadOnly(job,state,db=>listKeys(db,storeName));
     const schema=await retryReadOnly(job,state,db=>readSchema(db,storeName));
     const fingerprints=[],meta={name:storeName,schema,records:0,files:0,keysStable:null,valuesStableOnSecondRead:null,recordSha256:[]};
     info.stores.push(meta);
     for(let n=0;n<keys.length;n++){
      check(job);const key=keys[n],value=await retryReadOnly(job,state,db=>readValue(db,storeName,key)),stem=base+'/item-'+String(n+1).padStart(7,'0');
      if(job.relay){
       const context=[value?.projectName||value?.projectId,value?.drawingName||value?.drawingId,key]
        .filter(v=>typeof v==='string'||typeof v==='number').join(' / ');
       sourceLabel=(name+' / '+storeName+' / '+context).slice(0,180);
      }
      let file=0;
      const toBinary=blob=>blobEntry(blob,stem+'-binary-'+String(++file).padStart(3,'0')+'.bin');
      readCommentSource(name,storeName,key,value);
      const encodedKey=await codec.encode(key,toBinary),encodedValue=await codec.encode(value,toBinary);
      const encoded={key:encodedKey,value:encodedValue};
       fingerprints.push(await encodedFingerprint(job,encoded));
       const json=JSON.stringify(encoded);
      const digest=await hash.digest(textBlob(json),{signal:job.cancel.signal,validate:()=>{check(job);}});
      const item=await writer.add({path:stem+'.json',blob:textBlob(json)});
      meta.recordSha256.push({path:item.path,sha256:digest});
      meta.records++;meta.files+=file;count++;
      if(count%10===0)notify('保存中',{records:count,binaries:binaryCount,bytes});
     }
     plan.stores.push({meta,keys,base,fingerprints});
    }
   }finally{state.db?.close();}
  }
  notify('全保存領域の記録内容を再照合中',{records:count,binaries:binaryCount,bytes});
  await verifyExportSources(job,discovered,plans);
  plans=[];sourceLabel='';
  const local=Array.isArray(options.localStorage)?options.localStorage:[];
  if(job.relay&&!count&&!local.some(item=>/^surveyFieldNote/.test(item.key)))throw fault('この起動元には退避できる記録が見つかりません。普段記録に使うセントログから開いてください');
  if(local.length){
   for(const item of local){
    if(typeof item?.key!=='string'||!codec.allowedLocalKey(item.key)||typeof item.value!=='string')
     throw fault('端末内の保存項目の確認に失敗しました','BACKUP_LOCAL_KEY');
   }
   const text=JSON.stringify(local);
   const output=await writer.add({path:'local-storage.json',blob:textBlob(text)});
   manifest.localStorage.includedKeys=local.map(x=>x.key);
   manifest.localStorage.sha256=await hash.digest(textBlob(text),{signal:job.cancel.signal,validate:()=>{check(job);}});
   manifest.localStorage.path=output.path;
  }
  // One ZIP including both machine-readable originals and Excel-compatible comments.
  // Local-only active drawing records are already in local-storage.json,
  // but must also be visible in the Excel inventory. Do not merge shapes
  // across generations or replace an existing IndexedDB record. Preserve
  // conflicting raw copies separately in the same ZIP.
  const legacyDrawingIds=new Set();let legacyWorkspace=null;
  for(const {key,value} of local){
   try{
    if(key==='surveyFieldNoteWorkspaceV1'){
     const w=JSON.parse(value);if(Array.isArray(w?.projects))legacyWorkspace=w;
    }else if(key.startsWith(drawingPrefix)){
     const id=key.slice(drawingPrefix.length);
     if(!id||idbDrawingKeys.has(id))continue;
     const state=JSON.parse(value);
     if(Array.isArray(state?.shapes)){commentDrawings.set(id,state);legacyDrawingIds.add(id);}
    }
   }catch{ /* Raw local records remain in the ZIP even if preview parsing fails. */ }
  }
  function workspaceRefs(workspace){
   const refs=new Map();
   for(const project of workspace?.projects||[]){
    for(const drawing of Array.isArray(project?.drawings)?project.drawings:[]){
     if(typeof drawing?.id!=='string'||!drawing.id)continue;
     refs.set(drawing.id,{projectId:project.id||'',projectName:project.name||'',drawingName:drawing.name||''});
    }
   }
   return refs;
  }
  const refs=workspaceRefs(commentWorkspace),legacyRefs=workspaceRefs(legacyWorkspace);
  const csvHead=['案件名','案件ID','図面名','図面ID','順番','記録ID','損傷名称（参考）','コメント候補（参考）','ひび割れ幅候補（参考）','記録全文JSON'];
  const csvRows=[csvHead.map(csvCell).join(',')];let totalComments=0;
  for(const [drawingId,state] of commentDrawings){
   const ref=(legacyDrawingIds.has(drawingId)
     ?legacyRefs.get(drawingId)||refs.get(drawingId)
     :refs.get(drawingId)||(!commentWorkspace?legacyRefs.get(drawingId):null))||{};
   let i=0;
   for(const shape of state.shapes){
    ++i;
    csvRows.push([
     ref.projectName||'',ref.projectId||'',ref.drawingName||'',drawingId,i,
     shape?.id||'',shape?.name||shape?.damageName||shape?.type||'',
     shapeComment(shape),shape?.crackWidth??shape?.width??'',JSON.stringify(shape)
    ].map(csvCell).join(','));
    totalComments++;
   }
  }
  const commentCSV=new Blob(['\uFEFF',csvRows.join('\r\n'),'\r\n'],
    {type:'text/csv;charset=utf-8'});
  const csvRef=await writer.add({path:'コメント・損傷一覧.csv',blob:commentCSV});
  manifest.commentsCSV={path:csvRef.path,rows:totalComments,legacyLocalDrawingCount:legacyDrawingIds.size,
    sha256:await hash.digest(commentCSV,{signal:job.cancel.signal,validate:()=>{check(job);}}),
    note:'参考一覧。IndexedDBの図面記録を優先し、そこにない旧ローカル図面も掲載。異なる世代の図形は統合しない。元情報はdatabases/以下のJSONとlocal-storage.jsonに保存。'};
  const readme='セントログ 端末記録の救出（試作）\n元データを削除していません。端末の初期化・再インストールは禁止。\n認証情報・ブラウザーキャッシュ・OPFS一時ファイル・未保存メモリは含まれません。\nZIPは端末ごとに別名で保存し、復元検証まで原本端末を保持してください。\n';
  await writer.add({path:'必ず読んでください.txt',blob:new Blob([readme],{type:'text/plain;charset=utf-8'})});
  await verifyLocalSnapshot(job);
  manifest.localStorage.valuesStableOnSecondRead=true;
  const manifestData=textBlob(JSON.stringify(manifest,null,2));
  const manifestSha256=await hash.digest(manifestData,{signal:job.cancel.signal,validate:()=>{check(job);}});
  await writer.add({path:'manifest.json',blob:manifestData});
  check(job);
  const stats=await writer.close();archiveBytes=Number(stats.byteLength);
  await sink.close();const file=await sink.file();
  if(file.size!==archiveBytes)throw fault('出力されたZIPの容量照合に失敗しました','BACKUP_WRITTEN_SIZE');
  job.sink=null;
  completed=sink.kind==='opfs'?sink:null;
  self.postMessage({type:'ready',file:sink.kind==='opfs'||sink.kind==='memory'?file:null,method:sink.kind,archiveBytes,
   records:count,binaries:binaryCount,binaryBytes:bytes,discoveryComplete:discovered.complete,manifestSha256});
 }catch(error){
  try{await sink?.abort();}catch{}
  await cleanupFailedAttempt(sink,error);
  throw error;
 }
}
self.onmessage=async e=>{
 const data=e.data||{};
 if(data.type==='stop'){current?.cancel.abort();return;}
 if(data.type==='local-check-result'){current?.localCheck?.(data.stable);return;}
 if(data.type==='remove'){
  if(current)return;
  try{await removeStaging(completed);completed=null;self.postMessage({type:'removed'});}
  catch(error){self.postMessage({type:'cleanup-failed',message:'作業用ZIPの整理に失敗しました。元データは変更していません。保存済みZIPを確認し、整理を再試行できます。'});}
  return;
 }
 if(data.type!=='start'||current)return;
 const job={cancel:new AbortController(),sink:null,relay:data.relayStarted!==undefined};current=job;
 try{
  if(completed)throw fault('前回のバックアップを保存確認してください');
  await makeArchive(job,data);
 }catch(error){self.postMessage({type:'failed',message:String(error?.message||error),code:error?.code||error?.name||'ERROR'});}
 finally{current=null;}
};
