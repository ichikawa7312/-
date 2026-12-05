/* Shared-photo bridge: immutable delta bytes -> guarded legacy file mirror ->
 * server receipt. The caller supplies the exact record snapshot token and the
 * current authenticated scope. Merely loading this module does no work.
 */
(function(root){
 'use strict';
 const A=root.SentlogDeltaAssets||(typeof module==='object'&&module.exports?require('./delta-sync-assets.js'):null);
 const T=root.SentlogDeltaAssetTransport||(typeof module==='object'&&module.exports?require('./delta-sync-asset-transport.js'):null);
 const D=root.SentlogDeltaSyncCore||(typeof module==='object'&&module.exports?require('./delta-sync-core.js'):null);
 const SCOPE=['ownerId','projectId','deviceId'];
 const MIME=new Set(['image/jpeg','image/png','image/webp','image/heic','image/heif']);
 const valid=x=>typeof x==='string'&&x.length>0&&x.length<=512;
 const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x),copy=x=>root.structuredClone(x);
 const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
 const sameScope=(a,b)=>object(a)&&object(b)&&SCOPE.every(k=>a[k]===b[k]);
 const target=x=>JSON.stringify([x.drawingId,x.photoId]),fileKey=x=>'photo:'+x.drawingId+':'+x.photoId;
 function error(code,message){return Object.assign(Error(message),{code});}
 function insist(ok,code,message){if(!ok)throw error(code,message);}
 function collectPhotos(input){
  insist(D&&object(input)&&object(input.scope),'ASSET_SNAPSHOT','共有写真の記録を確認できません');
  // Validate while the caller still owns the snapshot. Only fresh scalar
  // descriptors escape this synchronous traversal.
  const snapshot=input;D.validateState(snapshot,snapshot.scope,true);
  const photos=new Map(),keys=new Map();
  function observe(drawingId,record,value){
   insist(object(value)&&valid(value.id),'ASSET_PHOTO_METADATA','写真の識別情報を確認できません');
   insist(!value.variant||value.variant==='shared','ASSET_ORIGINAL_NOT_REQUESTED','原本写真は通常の共有写真同期に含められません');
   const photo={drawingId,photoId:value.id,variant:'shared',recordId:record.id};
   if(valid(value.name))photo.name=value.name;
   if(Number.isSafeInteger(value.createdAt)&&value.createdAt>0)photo.capturedAt=value.createdAt;
   if(valid(record.autoLabel))photo.recordLabel=record.autoLabel;
   if(own(value,'sha256')){
    insist(typeof value.sha256==='string'&&/^[0-9a-f]{64}$/i.test(value.sha256),'ASSET_PHOTO_METADATA','写真の照合情報を確認できません');
    photo.sha256=value.sha256.toLowerCase();
   }
   for(const field of ['size','byte_size'])if(own(value,field)){
    const size=value[field];insist(Number.isSafeInteger(size)&&size>0,'ASSET_PHOTO_METADATA','写真のサイズを確認できません');
    insist(!own(photo,'size')||photo.size===size,'ASSET_COLLISION','同じ写真に異なるサイズの情報があります');photo.size=size;
   }
   for(const field of ['type','mimeType','mime_type'])if(value[field]!==undefined&&value[field]!==''){
    const mime=String(value[field]).toLowerCase();insist(MIME.has(mime),'ASSET_PHOTO_METADATA','共有写真の形式を確認できません');
    insist(!photo.mimeType||photo.mimeType===mime,'ASSET_COLLISION','同じ写真に異なる形式の情報があります');photo.mimeType=mime;
   }
   const id=target(photo),key=fileKey(photo),existing=photos.get(id);
   insist(!keys.has(key)||keys.get(key)===id,'ASSET_COLLISION','別の写真が同じ端末保存先を参照しています');keys.set(key,id);
   if(existing){
    for(const field of ['sha256','size','mimeType']){
     insist(!own(existing,field)||!own(photo,field)||existing[field]===photo[field],
      'ASSET_COLLISION','同じ写真IDに異なる内容の履歴があります。写真と履歴を保持しています');
     if(!own(existing,field)&&own(photo,field))existing[field]=photo[field];
    }
   }else photos.set(id,photo);
  }
  for(const [key,record]of Object.entries(snapshot.records)){
   const [drawingId]=JSON.parse(key);
   for(const photo of record.photos||[])observe(drawingId,record,photo);
   for(const [photoId,entry]of Object.entries(record.collab?.photos||{})){
    insist(object(entry)&&Array.isArray(entry.revisions),'ASSET_PHOTO_METADATA','写真の変更履歴を確認できません');
    for(const revision of entry.revisions){
     insist(revision?.value?.id===photoId,'ASSET_PHOTO_METADATA','写真と変更履歴の識別情報が一致しません');
     // Deleted photo and record history remains part of delivery. No bytes or
     // receipts are erased merely because the current projection hides them.
     observe(drawingId,record,revision.value);
    }
   }
  }
  return [...photos.values()].sort((a,b)=>target(a).localeCompare(target(b)));
 }
 function createRuntime({scope:inputScope,transport,store,localFiles,currentScope,currentSnapshotToken,
  authGeneration,subscribeAuth,onPhotoReceived=()=>{},recoverShared=null,timeoutMs=30000,maxBytes=22*1024*1024,allowArchivedRestore=false}={}){
  const scope=Object.freeze(Object.fromEntries(SCOPE.map(k=>[k,inputScope?.[k]])));
  const capabilities=localFiles?.getCapabilities?.();
  insist(A&&T&&SCOPE.every(k=>valid(scope[k]))&&sameScope(scope,transport?.getScope?.())&&sameScope(scope,store?.getScope?.())&&
   ['online','listPhotos','uploadPhoto','download','acknowledge'].every(k=>typeof transport?.[k]==='function')&&
   ['ensure','read','received','acknowledged'].every(k=>typeof store?.[k]==='function')&&
   ['read','write','withLock','getCapabilities','assertExclusive'].every(k=>typeof localFiles?.[k]==='function')&&
   [currentScope,currentSnapshotToken,authGeneration,subscribeAuth,onPhotoReceived].every(f=>typeof f==='function')&&
   (recoverShared===null||typeof recoverShared==='function')&&
   capabilities?.guarded===true&&capabilities.onlyIfMissing===true&&Number.isSafeInteger(timeoutMs)&&timeoutMs>0&&Number.isSafeInteger(maxBytes)&&maxBytes>0&&typeof allowArchivedRestore==='boolean',
   'ASSET_RUNTIME_CONFIG','写真の保存・認証・表示対象の確認方法が不足しています');
  // Resume the bounded cursor after an iOS page reload or after the delta
  // coordinator parks this idle project. Store only a small scoped ordinal,
  // never an original Blob, photo identifier list, or archive receipt.
  const recoveryCursorKey='sentlogSharedPhotoRecoveryCursorV1:'+scope.ownerId+':'+scope.projectId+':'+scope.deviceId;
  let recoveryCursor=0;
  try{
    const saved=Number(root.localStorage?.getItem(recoveryCursorKey));
    if(Number.isSafeInteger(saved)&&saved>=0)recoveryCursor=saved;
  }catch{}
  // Limit only iOS photo/file work. Full record and metadata sync still runs.
  const ua=String(root.navigator?.userAgent||'');
  const mobile=/iPhone|iPad|iPod/.test(ua)||/Macintosh/.test(ua)&&Number(root.navigator?.maxTouchPoints)>1;
  const photoBatchLimit=mobile?(/iPad/.test(ua)||/Macintosh/.test(ua)?24:12):Infinity;
  const batchCursorKey='sentlogSharedPhotoBatchCursorV226:'+scope.ownerId+':'+scope.projectId+':'+scope.deviceId;
  let batchCursor=0,verifiedToken=null;
  const verifiedRefs=new Map();
  if(mobile)try{const saved=Number(root.localStorage?.getItem(batchCursorKey));
    if(Number.isSafeInteger(saved)&&saved>=0)batchCursor=saved;}catch{}
  let closed=false,pump=null,pumpToken=null,active=null;
  function alive(){
   insist(!closed,'ASSET_CLOSED','共有写真の同期を終了しました');
   insist(sameScope(scope,currentScope()),'ASSET_SCOPE','写真同期中に利用者・案件・端末が変わりました');
  }
  function cancel(code){if(active){active.reason=active.reason||error(code,'写真の対象が変わったため処理を中止しました。保存済みの内容を保持しています');active.controller.abort();active.queue?.close();}}
  const unsubscribe=subscribeAuth(()=>cancel('ASSET_AUTH_CHANGED'));
  const globalFailure=e=>['ASSET_CLOSED','ASSET_SCOPE','ASSET_AUTH_CHANGED','ASSET_SNAPSHOT_CHANGED','ASSET_ABORTED',
   'ASSET_LOGIN_REQUIRED','ASSET_PROJECT_FORBIDDEN','ASSET_DEVICE_FORBIDDEN','ASSET_FORBIDDEN','REAUTH_REQUIRED','AUTH_RETRY_LATER','SESSION_CHANGED'].includes(e?.code);
  async function run(allDescriptors,snapshotToken,signal){
   alive();const ctx={snapshotToken,controller:new AbortController(),queue:null,reason:null,generation:authGeneration()};active=ctx;
   const external=()=>cancel('ASSET_ABORTED');signal?.addEventListener('abort',external,{once:true});
   function checkFile(item){
    const exclusive=localFiles.assertExclusive(fileKey(item));
    if(exclusive&&typeof exclusive.then==='function')Promise.resolve(exclusive).catch(()=>{});
    insist(exclusive===true,'ASSET_LEGACY_WRITER_ACTIVE','旧同期の写真保存・再試行が残っています。写真を保持して切替を待っています');
   }
   function check(item=currentItem){
    alive();if(ctx.reason)throw ctx.reason;
    insist(!ctx.controller.signal.aborted&&!signal?.aborted,'ASSET_ABORTED','写真の同期を中止しました');
    insist(Number.isSafeInteger(ctx.generation)&&authGeneration()===ctx.generation,'ASSET_AUTH_CHANGED','写真同期中にログイン情報が変わりました');
    insist(object(snapshotToken)&&currentSnapshotToken()===snapshotToken,'ASSET_SNAPSHOT_CHANGED','写真同期中に記録が変わりました。現在の記録を再確認します');
    if(item)checkFile(item);
   }
   // Each byte operation owns only its current photo. Re-scanning every
   // unrelated photo at every network/IDB await makes a batch quadratic.
   // Fence all files at entry/completion; fence the active file at every await.
   // Other files are checked before their own work and their final readback.
   function checkAll(){check(null);for(const item of descriptors)checkFile(item);}
   const options={signal:ctx.controller.signal,validate:check};
   const issues=[],refs=[];let descriptors=[],currentItem=null,originalRecoveries=0;
   let batchStart=0;
   function issue(item,e){issues.push({drawingId:item?.drawingId||null,photoId:item?.photoId||null,
    code:typeof e?.code==='string'?e.code:e?.name==='QuotaExceededError'?'ASSET_QUOTA':'ASSET_LOCAL_FAILURE',
    message:typeof e?.code==='string'?String(e.message):'写真の保存・照合を完了できません。元の写真は保持しています'});}
   async function local(ref,allowMissing=true){
    check(ref);const value=await localFiles.read(fileKey(ref));check(ref);
    if(value===undefined&&allowMissing)return undefined;
    insist(value instanceof root.Blob,'ASSET_LOCAL_COLLISION','写真の端末保存先に別の内容があります。上書きを止めました');
    await A.verifyBlob(value,ref,{validate:()=>check(ref),signal:ctx.controller.signal});check(ref);return value;
   }
   async function mirror(ref,blob){
    const validate=()=>check(ref);let wrote=false;
    await A.verifyBlob(blob,ref,{validate,signal:ctx.controller.signal});validate();
    await localFiles.withLock(fileKey(ref),async()=>{
     validate();let value=await local(ref);
     if(value===undefined){
      const saved=await localFiles.write(fileKey(ref),blob,{validate,onlyIfMissing:true,signal:ctx.controller.signal});validate();
      insist(object(saved)&&typeof saved.written==='boolean'&&saved.value instanceof root.Blob,
       'ASSET_LOCAL_COLLISION','端末へ保存された写真を確認できません');
      await A.verifyBlob(saved.value,ref,{validate,signal:ctx.controller.signal});validate();
      wrote=saved.written===true;
     }
     await local(ref,false);validate();
    });validate();return wrote;
   }
   const linked={online:()=>transport.online(),
    async download(ref,request){
     const validate=()=>check(ref);validate();let value;
     await localFiles.withLock(fileKey(ref),async()=>{value=await local(ref);});validate();
     return value===undefined?transport.download(ref,{...request,validate}):value;
    },
    async acknowledge(ref,request){
     const validate=()=>check(ref);validate();const row=await store.read(ref);validate();
     insist(row?.phase==='received'||row?.phase==='acknowledged','ASSET_NOT_DURABLE','受信した写真の保存を確認できません');
     await mirror(ref,row.blob);validate();
     const proof=await transport.acknowledge(ref,{...request,validate});validate();
     // A clear/import or another writer may have raced the network receipt.
     // Never promote that old result into a new local file state.
     await localFiles.withLock(fileKey(ref),()=>local(ref,false));validate();return proof;
    }};
   try{
    ctx.queue=A.createQueue({scope,store,transport:linked,currentScope,assertCurrent:check,timeoutMs,maxBytes,allowOriginals:false,allowArchivedRestore});
    check();
    const total=allDescriptors.length;
    batchStart=total?batchCursor%total:0;
    descriptors=Number.isFinite(photoBatchLimit)&&total>photoBatchLimit?
      Array.from({length:photoBatchLimit},(_,i)=>allDescriptors[(batchStart+i)%total]):allDescriptors;
    checkAll();let assets=[];
    // Do not retry the same first three missing photos indefinitely if one
    // original is absent or its re-encoding differs. Rotate the bounded
    // recovery window over the entire immutable snapshot, then wrap around.
    const recoveryStart=descriptors.length?recoveryCursor%descriptors.length:0;
    if(descriptors.length){
      recoveryCursor=(recoveryStart+3)%descriptors.length;
      try{root.localStorage?.setItem(recoveryCursorKey,String(recoveryCursor));}
      catch{} // Storage quota cannot invalidate or erase a photo.
    }
    if(descriptors.length){
     try{
      // The file work is bounded on iOS; its network inventory must be too.
      // A full-project asset scan here still loaded thousands of photo rows
      // even when the actual batch processed only twelve photographs.
      const clientKeys=descriptors.map(item=>'photo:'+item.drawingId+':'+item.photoId);
      assets=await transport.listPhotos(mobile?{...options,clientKeys}:options);check();
     }
     catch(e){check();if(globalFailure(e))throw e;issue(null,e);}
    }
    const byTarget=new Map();
    if(mobile&&verifiedToken!==snapshotToken){
      // The immutable record snapshot changed; never carry a previous
      // version's receipt across different record histories.
      verifiedToken=snapshotToken;verifiedRefs.clear();
    }
    for(const asset of assets){
     const ref=T.referenceFromAsset(asset,scope),id=target(ref);
     insist(!byTarget.has(id),'ASSET_COLLISION','同じ共有写真に複数の登録があります。写真を保持して確認を待っています');
     if(mobile){
      const prior=verifiedRefs.get(id);
      if(prior&&(prior.assetId!==ref.assetId||prior.sha256!==ref.sha256||
       prior.size!==ref.size||prior.mimeType!==ref.mimeType))verifiedRefs.delete(id);
     }
     byTarget.set(id,ref);
    }
    for(let index=0;index<descriptors.length;index++){
     root.sentlogYieldToManualMerge?.();
     const item=descriptors[index];currentItem=item;
     check();try{
      let ref=byTarget.get(target(item));
      if(ref){
       for(const field of ['sha256','size','mimeType'])insist(!own(item,field)||item[field]===ref[field],
        'ASSET_COLLISION','記録とサーバーで同じ写真IDの内容が異なります。両方を保持しています');
      }else{
       let blob;await localFiles.withLock(fileKey(item),async()=>{check();blob=await localFiles.read(fileKey(item));check();});check();
       if(blob===undefined&&recoverShared){
         // An original can rebuild a missing *shared* JPEG only if its exact
         // historical hash and size match. Never replace a mismatched file.
         // Cap expensive image decodes per cycle to protect iOS memory.
         const turn=(index-recoveryStart+descriptors.length)%descriptors.length;
         insist(turn<3&&originalRecoveries++<3,'ASSET_ORIGINAL_RECOVERY_BATCH',
           '元写真の再照合を分割しています。ほかの写真も順次確認します。元データは端末に保持します');
         const rebuilt=await recoverShared({...item},{scope:copy(scope),validate:()=>check(item),signal:ctx.controller.signal});check(item);
         if(rebuilt!==undefined){
           insist(rebuilt instanceof root.Blob&&typeof item.sha256==='string'&&Number.isSafeInteger(item.size),
             'ASSET_ORIGINAL_RECOVERY_INVALID','元写真からの確認用画像を照合できません。元の写真は保持しています');
           await A.verifyBlob(rebuilt,item,{validate:()=>check(item),signal:ctx.controller.signal});check(item);
           // Reuse the only-if-missing, writer-owned journal path and verify the
           // committed bytes before initiating any cloud file upload.
           await mirror(item,rebuilt);check(item);blob=rebuilt;
         }
       }
       insist(blob!==undefined,'ASSET_REFERENCE_MISSING','共有写真の本体またはサーバー登録を取得待ちです');
       insist(blob instanceof root.Blob,'ASSET_LOCAL_COLLISION','写真の端末保存先に別の内容があります。上書きを止めました');
       const uploaded=await transport.uploadPhoto(item,blob,{...options,validate:()=>check(item)});check();ref=T.referenceFromAsset(uploaded.asset,scope);
       insist(target(ref)===target(item),'ASSET_BINDING','送信した写真と登録された対象が一致しません');
       for(const field of ['sha256','size','mimeType'])insist(!own(item,field)||item[field]===ref[field],
        'ASSET_COLLISION','送信した写真と登録された内容が異なります');
       await A.verifyBlob(blob,ref,{validate:()=>check(),signal:ctx.controller.signal});check();
      }
      refs.push(ref);
     }catch(e){check();if(globalFailure(e))throw e;issue(item,e);}
     finally{currentItem=null;}
    }
    refs.sort((a,b)=>a.assetId.localeCompare(b.assetId));
    await ctx.queue.ensure(refs);check();
    for(const ref of refs){
     root.sentlogYieldToManualMerge?.();
     currentItem=ref;
     check();try{
      const row=await store.read(ref);check();
      const restored=row?.phase!=='waiting'&&row?.blob?await mirror(ref,row.blob):false;
      await ctx.queue.sync([ref]);check();
      const persisted=await store.read(ref);check();
      if(persisted?.phase==='acknowledged'){
       await localFiles.withLock(fileKey(ref),()=>local(ref,false));check();
       // Avoid repeatedly decoding/re-rendering an already-ACKed intact
       // photograph on every automatic pass. Newly ACKed or restored
       // bytes still notify the user interface after durable verification.
       if(row?.phase!=='acknowledged'||restored)
        try{onPhotoReceived({scope:copy(scope),snapshotToken,reference:copy(ref),key:fileKey(ref)});}catch{}
       check();
      }
     }catch(e){check();if(globalFailure(e))throw e;issue(ref,e);}
     finally{currentItem=null;}
    }
    const photoStatus=await ctx.queue.status(refs);check();
    // Recheck every mirror after the whole batch, including receipts restored
    // from a previous session. A cached receipt alone cannot certify this UI.
    for(const ref of refs){
     root.sentlogYieldToManualMerge?.();
     currentItem=ref;
     try{const row=await store.read(ref);check();
       if(row?.phase==='acknowledged'){
         await localFiles.withLock(fileKey(ref),()=>local(ref,false));check();
         if(mobile)verifiedRefs.set(target(ref),copy(ref));
       }else if(mobile)verifiedRefs.delete(target(ref));
     }
     catch(e){check();if(globalFailure(e))throw e;issue(ref,e);}
     finally{currentItem=null;}
    }
    // Unvisited photographs never certify a complete photo receipt. A
    // positive result requires every small batch to be checked against the
    // same immutable replica token, server catalog, and the local file bytes.
    const allTargets=new Set(allDescriptors.map(target));
    if(mobile)for(const item of descriptors)if(!refs.some(ref=>target(ref)===target(item)))
      verifiedRefs.delete(target(item));
    if(mobile)for(const key of [...verifiedRefs.keys()])if(!allTargets.has(key))verifiedRefs.delete(key);
    const verifiedCount=mobile?verifiedRefs.size:refs.length;
    const unresolved=mobile?allDescriptors.length-verifiedCount:descriptors.length-refs.length;
    const issueTargets=new Set(issues.map(x=>JSON.stringify([x.drawingId,x.photoId])));
    const complete=unresolved===0&&issues.length===0&&photoStatus.complete;
    const pending=mobile?Math.max(unresolved,issueTargets.size):Math.max(photoStatus.pending+unresolved,issueTargets.size);
    const allVerified=mobile&&complete?
      [...verifiedRefs.values()].sort((a,b)=>a.assetId<b.assetId?-1:a.assetId>b.assetId?1:0):null;
    // Existing combinedStatus requires all authenticated references sorted
    // with the exact identity fields, not the successful subset's signature.
    const fullSignature=allVerified?JSON.stringify(allVerified):photoStatus.referenceSignature;
    const delivered={...photoStatus,scope:copy(scope),snapshotToken,total:allDescriptors.length,pending,complete,sharedOnly:true,
      ...(mobile?{acknowledged:verifiedCount,untracked:unresolved,referenceSignature:fullSignature}:{}),
      message:complete?'共有写真の保存・受領確認が完了しました':'共有写真 '+pending+' 件を受信・確認待ちです'};
    const result={...delivered,references:copy(allVerified||refs),photoStatus:delivered,queueStatus:photoStatus,issues};
    checkAll();
    if(mobile&&allDescriptors.length>photoBatchLimit){
      // A small, scoped position only. No records, photo bytes, receipts,
      // or user data are changed or removed when scheduling the next page.
      batchCursor=(batchStart+descriptors.length)%allDescriptors.length;
      try{root.localStorage?.setItem(batchCursorKey,String(batchCursor));}catch{}
    }
    return result;
   }finally{
    ctx.queue?.close();signal?.removeEventListener('abort',external);if(active===ctx)active=null;
   }
  }
  return {
   getScope:()=>copy(scope),
   sync({snapshot,snapshotToken,signal,finishPages=false}={}){
    alive();insist(sameScope(snapshot?.scope,scope),'ASSET_SCOPE','写真と記録の対象案件・端末が一致しません');
    insist(signal===undefined||typeof signal?.addEventListener==='function'&&typeof signal?.removeEventListener==='function'&&typeof signal.aborted==='boolean',
     'ASSET_RUNTIME_CONFIG','写真同期の中断通知を確認できません');
    if(pump){
     if(pumpToken===snapshotToken)return pump;
     cancel('ASSET_SNAPSHOT_CHANGED');return Promise.reject(error('ASSET_SNAPSHOT_CHANGED','記録が更新されました。前の写真処理が終わってから再確認します'));
    }
    // Keep only immutable photo descriptors between pages. The coordinator
    // owns the record snapshot and fences any edit or account change.
    pumpToken=snapshotToken;
    pump=(async()=>{
     const descriptors=collectPhotos(snapshot);
     const pages=finishPages&&mobile?Math.max(1,Math.ceil(descriptors.length/photoBatchLimit)):1;
     let result;
     for(let index=0;index<pages;index++){
      if(index)await new Promise(resolve=>setTimeout(resolve,0));
      result=await run(descriptors,snapshotToken,signal);
      if(result.complete||result.issues.length||root.document?.hidden||root.navigator?.onLine===false)break;
     }
     return result;
    })().finally(()=>{pump=null;pumpToken=null;});return pump;
   },
   close(){if(closed)return;closed=true;cancel('ASSET_CLOSED');if(typeof unsubscribe==='function')unsubscribe();}
  };
 }
 const api={version:1,createRuntime,collectPhotos};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogDeltaAssetRuntime=api;
})(typeof window!=='undefined'?window:globalThis);
