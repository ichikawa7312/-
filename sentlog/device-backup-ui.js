/* Standalone user-driven rescue: launches only a worker; app/sync is not loaded. */
(function(root){
'use strict';
if(!root.document)return;
const doc=root.document,$=id=>doc.getElementById(id);

let job=null,done=null,downloaded=false;
const start=$('start'),stop=$('stop'),save=$('download'),confirm=$('confirm'),status=$('status'),details=$('details');
const text=n=>new Intl.NumberFormat('ja-JP').format(n);
const bytes=n=>Number.isFinite(n)?(n/1024/1024).toFixed(1)+' MiB':'未確認';
const STREAM_BASE='./device-backup-download/';
// On iOS an app-launched target=_blank download can move to Safari, which has a
// different PWA service-worker/storage partition. The ZIP producer then waits
// indefinitely for a consumer. Use the existing OPFS staging writer instead.
// iPadOS desktop UA is MacIntel with touch input.
function isAppleMobile(){
 const nav=root.navigator||{};
 return /iPhone|iPad|iPod/i.test(String(nav.userAgent||''))||
   (nav.platform==='MacIntel'&&Number(nav.maxTouchPoints)>1);
}
let scopedWorker=null;
async function readyScopedWorker(){
 if(!root.isSecureContext||!root.navigator?.serviceWorker)return null;
 if(scopedWorker)return scopedWorker;
 scopedWorker=(async()=>{
  const registration=await root.navigator.serviceWorker.register(STREAM_BASE+'sw.js',
   {scope:STREAM_BASE,updateViaCache:'none'});
  if(registration.active)return registration.active;
  return new Promise((resolve,reject)=>{
   let finished=false;
   const timer=setTimeout(()=>end(null),15000);
   function end(worker){if(finished)return;finished=true;clearTimeout(timer);
    worker?resolve(worker):reject(Error('ZIP保存用のブラウザー機能を起動できません')); }
   const worker=registration.installing||registration.waiting;
   if(!worker){end(null);return;}
   worker.addEventListener('statechange',()=>{if(registration.active)end(registration.active);else if(worker.state==='redundant')end(null);});
   if(registration.active)end(registration.active);
  });
 })().catch(()=>null);
 return scopedWorker;
}
// Keep desktop pre-registration for immediate streamed downloads, but never
// register the cross-context ZIP worker on an Apple mobile device.
let swInit=isAppleMobile()?null:readyScopedWorker();
async function streamDownload(fileName){
 const worker=await (swInit||(swInit=readyScopedWorker()));
 if(!worker)return null;
 const token=root.crypto?.randomUUID?.();
 if(!token)throw Error('ダウンロードの識別番号を生成できません');
 const control=new MessageChannel(),stream=new MessageChannel();
 try{
  const acknowledgement=new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('ZIP保存先の準備を確認できません')),10000);
   control.port1.onmessage=event=>{clearTimeout(timer);
    event.data?.type==='ready'?resolve():reject(Error('ZIP保存先の準備に失敗しました'));};
   control.port1.start();
  });
  worker.postMessage({type:'sentlog-zip-open',token,filename:fileName},
   [control.port2,stream.port1]);
  await acknowledgement;
  const link=doc.createElement('a');
  link.href=STREAM_BASE+'receive.html?token='+encodeURIComponent(token);
  // Do NOT set HTML 'download': Chromium/WebKit can bypass Service Worker
  // fetch interception for download-attributed anchors. Content-Disposition
  // on the streamed Response supplies the ZIP filename.
  // A separate browsing context keeps the source page and worker alive.
  link.target='_blank';link.rel='noopener';
  link.style.display='none';
  doc.body.append(link);link.click();link.remove();
  return stream.port2;
 }catch(error){stream.port2.close();throw error;}
 finally{control.port1.close();}
}

function localSnapshot(){
 const list=[];let excluded=0;
 try{
  for(let i=0;i<root.localStorage.length;i++){
   const key=root.localStorage.key(i);
   if(typeof key!=='string')continue;
   if(root.SentlogDeviceBackupCore?.allowedLocalKey?.(key))list.push({key,value:root.localStorage.getItem(key)});
   else excluded++;
  }
 }catch(error){throw Error('ローカル保存領域を読み取れません：'+error.message);}
 return {list,excluded};
}
function cleanupUrl(){
 if(done?.url)URL.revokeObjectURL(done.url);
 done=null;downloaded=false;save.hidden=true;confirm.hidden=true;save.removeAttribute('href');
}
function failed(message){
 status.textContent='ZIP作成を完了できませんでした：'+message+'\n元データは削除・変更していません。';
 start.disabled=false;stop.hidden=true;stop.disabled=false;
}
function workerMessage(msg){
 if((job?.worker||done?.worker)!==msg.currentTarget)return;
 const data=msg.data||{};
 if(data.type==='progress'){
  status.textContent=data.stage+'\n記録 '+text(data.records||0)+' 件、ファイル '+text(data.binaries||0)+' 件、データ '+bytes(data.bytes||0);
 }
 else if(data.type==='failed'){
  const w=job.worker;job=null;w.terminate();failed(data.message||'不明なエラー');
 }
 else if(data.type==='ready'){
  done={worker:job.worker,method:data.method,file:data.file,url:null};
  job=null;start.disabled=true;stop.hidden=true;
  const found=data.discoveryComplete?'保存領域の一覧を取得':'一部の保存領域は一覧化できず';
  const limited=data.method==='memory'?'（OPFS非対応のため24MiB以内の小容量バックアップ）':'';
  
  details.textContent='記録 '+text(data.records)+' 件、ファイル '+text(data.binaries)+' 件、ZIP '+bytes(data.archiveBytes)+'。'+found+'。'+limited+' 復元検証は未実施。';
  if(data.method==='stream'){
   downloaded=true;
   confirm.hidden=false;confirm.disabled=false;
   status.textContent='1つのZIPデータをブラウザーへ送信しました。保存先にZIPが完成しているか確認してください。元データは変更していません。';
  }else if((data.method==='opfs'||data.method==='memory')&&data.file){
   done.url=URL.createObjectURL(data.file);
   const safe=String($('device').value||'端末').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,40);
   save.download='セントログ_'+safe+'_端末保全_'+new Date().toISOString().replace(/[:.]/g,'-')+'.zip';
   save.href=done.url;save.hidden=false;confirm.hidden=false;confirm.disabled=true;
   status.textContent='ZIPの作成は完了しました。「ZIPをこの端末に保存」を選び、保存先でファイルを確認してください。端末初期化はまだ禁止です。';
  }else{
   status.textContent='選択した保存先へZIPを書き込みました。ファイルの存在と容量を確認してください。端末初期化はまだ禁止です。';
   confirm.hidden=false;confirm.disabled=false;
  }
 }
 else if(data.type==='removed'){
  const w=done?.worker;cleanupUrl();w?.terminate();start.disabled=false;
  status.textContent='作業用ZIPを整理しました。元の記録・写真・同期履歴には触れていません。端末初期化はまだ禁止です。';
 }
}
async function begin(){
 if(job||done)return;
 let worker=null;
 try{
  if(typeof root.Worker!=='function'||!root.indexedDB)throw Error('この端末では独立したZIP作成を利用できません');
  // Read only the known functional keys; never include sessions or authentication tokens.
  if(!root.SentlogDeviceBackupCore)throw Error('救出機能が揃っていません');
  const snap=localSnapshot(),label=$('device').value;
  let saveHandle=null,streamPort=null;
  const safe=String(label||'端末').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,40);
  const filename='セントログ_'+safe+'_端末保全_'+new Date().toISOString().replace(/[:.]/g,'-')+'.zip';
  const ios=isAppleMobile();
  if(!ios&&typeof root.showSaveFilePicker==='function'){
   try{saveHandle=await root.showSaveFilePicker({suggestedName:filename,types:[{description:'ZIP',accept:{'application/zip':['.zip']}}]});}
   catch(error){if(error?.name==='AbortError')return;throw error;}
  }else if(!ios){
   // Desktop streaming does not rely on iOS cross-PWA new-window downloads.
   streamPort=await streamDownload(filename);
  }
  // iOS uses the worker's bounded OPFS staging path (or a strictly size-limited
  // memory fallback when OPFS is unavailable). Never reintroduce multiple ZIPs,
  // discard the originals or silently retry via a different PWA storage scope.
  cleanupUrl();start.disabled=true;stop.hidden=false;stop.disabled=false;details.textContent='';
  status.textContent=ios?'iPhone/iPadの保存領域から1つのZIPを準備しています。完成後、ZIPの保存を確認してください。':'読み取りを開始します。';
  worker=new Worker('./device-backup-worker.js',{name:'sentlog-device-backup'});
  job={worker};worker.addEventListener('message',workerMessage);
  worker.onerror=()=>{if(job?.worker===worker){job=null;worker.terminate();failed('バックアップ用処理を実行できませんでした');}};
  worker.postMessage({type:'start',deviceLabel:label,saveHandle,streamPort,
   localStorage:snap.list,excludedLocalCount:snap.excluded},streamPort?[streamPort]:[]);
 }catch(error){worker?.terminate();job=null;failed(error?.message||String(error));}
}
start.addEventListener('click',begin);
stop.addEventListener('click',()=>{if(!job)return;stop.disabled=true;status.textContent='中止しています。元データは残します。';job.worker.postMessage({type:'stop'});});
save.addEventListener('click',()=>{downloaded=true;confirm.disabled=false;status.textContent='保存したZIPが「ファイル」等の保存先に存在することを確認してください。確認前に作業用ZIPを整理しないでください。';});
confirm.addEventListener('click',()=>{
 if(!done||(done.method==='opfs'||done.method==='memory')&&!downloaded)return;
 if(!root.confirm('ZIPを別の場所に保存できたことを確認しましたか？\nこの操作は作業用ZIPのみを整理します。元データは削除しません。'))return;
 if(done.method==='opfs'||done.method==='memory'){confirm.disabled=true;done.worker.postMessage({type:'remove'});}
 else{const w=done.worker;cleanupUrl();w.terminate();start.disabled=false;status.textContent='保存先への書き出しを確認しました。端末初期化はまだ禁止です。';}
});

/* Read-only inspection of ONLY the backup worker's own temporary ZIP folder.
 * No IndexedDB reads/writes, no create:true, no removeEntry, no source data access.
 * A failed archive can have a valid central directory: NEVER auto-delete it.
 */
const tempScan=$('tempScan'),tempResult=$('tempResult');
if(tempScan&&tempResult){
 const tempBytes=n=>n>=1024*1024*1024?(n/1024**3).toFixed(2)+' GiB':
   n>=1024*1024?(n/1024**2).toFixed(1)+' MiB':
   n>=1024?(n/1024).toFixed(1)+' KiB':n+' B';
 const archiveFolder=/^backup-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
 tempScan.addEventListener('click',async()=>{
  tempScan.disabled=true;tempResult.textContent='バックアップ専用の一時保存先を確認中（削除しません）';
  try{
   const storage=root.navigator?.storage;
   if(typeof storage?.getDirectory!=='function')throw Error('この環境では一時保存領域を読み取れません');
   let estimate=null;
   try{estimate=await storage.estimate?.()||null;}catch{}
   const localRoot=await storage.getDirectory();
   let directory=null;
   try{directory=await localRoot.getDirectoryHandle('sentlog-device-backup-temp-v1');}
   catch(error){if(error?.name!=='NotFoundError')throw error;}
   let found=0,total=0,uncertain=0,folders=0;
   if(directory){
    if(typeof directory.entries!=='function')throw Error('一時保存先の一覧取得に未対応です');
    for await(const [name,entry] of directory.entries()){
     if(!archiveFolder.test(name)||entry.kind!=='directory')continue;
     if(++folders>500)throw Error('一時保存フォルダが多すぎるため、安全のため確認を停止しました');
     try{
      const item=await entry.getFileHandle('snapshot.zip');
      const file=await item.getFile(); // Metadata only: do NOT read bytes.
      if(!Number.isSafeInteger(file.size)||file.size<0)throw Error('ファイル容量の形式が不正です');
      found++;total+=file.size;
     }catch(error){if(error?.name!=='NotFoundError')uncertain++;}
    }
   }
   const quota=Number.isFinite(estimate?.quota)?' / 保存上限の見積り '+tempBytes(estimate.quota):'';
   const usage=Number.isFinite(estimate?.usage)?'ブラウザ保存使用量の見積り '+tempBytes(estimate.usage)+quota+'。':'ブラウザ保存使用量は未確認。';
   const note=uncertain?' 読み取れない一時フォルダが '+uncertain+' 件あり、総量は確定できません。':'';
   tempResult.textContent='バックアップ専用の一時ZIP：'+text(found)+' 件、合計 '+tempBytes(total)+'。'+note+'\n'+usage+
    '\nこの結果はiPhone全体のシステムデータ量ではありません。元データ・作業用ZIPとも削除していません。';
  }catch(error){tempResult.textContent='残存容量は未確認：'+String(error?.message||error)+'。元データは削除していません。';}
  finally{tempScan.disabled=false;}
 });
}
})(typeof globalThis!=='undefined'?globalThis:window);
