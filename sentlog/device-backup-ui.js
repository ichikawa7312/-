/* Standalone user-driven rescue: launches only a worker; app/sync is not loaded. */
(function(root){
'use strict';
if(!root.document)return;
const doc=root.document,$=id=>doc.getElementById(id);

let job=null,done=null,downloaded=false,preparing=false,peerUI=null,downloadFrame=null;
const start=$('start'),stop=$('stop'),save=$('download'),confirm=$('confirm'),status=$('status'),details=$('details');
const direct=$('direct-save'),directHelp=$('direct-help');
const text=n=>new Intl.NumberFormat('ja-JP').format(n);
const bytes=n=>Number.isFinite(n)?(n/1024/1024).toFixed(1)+' MiB':'未確認';
const STREAM_BASE='./device-backup-download/';
// On iOS an app-launched target=_blank download can move to Safari, which has a
// different PWA service-worker/storage partition. The ZIP producer then waits
// indefinitely for a consumer. Keep the normal OPFS path, and offer an explicit
// same-document stream that never opens a second top-level window.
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
function refreshDirect(){
 if(direct)direct.disabled=!!(job||done||preparing||peerUI?.active());
}
function clearDownloadFrame(){
 if(downloadFrame){downloadFrame.remove();downloadFrame=null;}
}
async function streamDownload(fileName,sameContext=false){
 const worker=await (swInit||(swInit=readyScopedWorker()));
 if(!worker){scopedWorker=null;swInit=null;return null;}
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
  const url=STREAM_BASE+'receive.html?token='+encodeURIComponent(token);
  // The mobile opt-in stays inside the original PWA document. The fixed
  // same-origin path carries only a random one-use token; no record data.
  // Content-Disposition is provided by the existing narrowly scoped SW.
  if(sameContext){
   const frame=doc.createElement('iframe');
   frame.title='ZIP保存';frame.style.display='none';frame.src=url;
   downloadFrame=frame;doc.body.append(frame);
  }else{
   const link=doc.createElement('a');link.href=url;
   // No HTML download attribute: it can bypass SW fetch interception.
   link.target='_blank';link.rel='noopener';link.style.display='none';
   doc.body.append(link);link.click();link.remove();
  }
  return stream.port2;
 }catch(error){stream.port2.close();clearDownloadFrame();throw error;}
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
function sameLocalSnapshot(before,after){
 const sorted=items=>items.slice().sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
 return JSON.stringify(sorted(before.list))===JSON.stringify(sorted(after.list));
}
function cleanupUrl(){
 if(done?.url)URL.revokeObjectURL(done.url);
 done=null;downloaded=false;save.hidden=true;confirm.hidden=true;save.removeAttribute('href');
}
function failed(message){
 clearDownloadFrame();
 status.textContent='ZIP作成を完了できませんでした：'+message+'\n元データは削除・変更していません。';
 start.disabled=false;stop.hidden=true;stop.disabled=false;peerUI?.refresh();refreshDirect();
}
function workerMessage(msg){
 if((job?.worker||done?.worker)!==msg.currentTarget)return;
 const data=msg.data||{};
 if(data.type==='local-check'){
  if(!job)return;
  let stable=false;
  try{stable=sameLocalSnapshot(job.snap,localSnapshot());}catch{}
  job.worker.postMessage({type:'local-check-result',stable});
 }
 else if(data.type==='progress'){
  status.textContent=data.stage+'\n記録 '+text(data.records||0)+' 件、ファイル '+text(data.binaries||0)+' 件、データ '+bytes(data.bytes||0);
 }
 else if(data.type==='failed'){
  const w=job.worker,wasPeer=job.peer;job=null;w.terminate();if(wasPeer)peerUI?.fail();failed(data.message||'不明なエラー');
 }
 else if(data.type==='ready'){
  done={worker:job.worker,method:data.method,file:data.file,url:null,peer:job.peer};
  job=null;start.disabled=true;stop.hidden=true;
  if(done.peer)peerUI?.finish();
  const found=data.discoveryComplete?'保存領域の一覧を取得':'一部の保存領域は一覧化できず';
  const limited=data.method==='memory'?'（OPFS非対応のため24MiB以内の小容量バックアップ）':'';
  
  details.textContent='記録 '+text(data.records)+' 件、ファイル '+text(data.binaries)+' 件、ZIP '+bytes(data.archiveBytes)+'。'+found+'。'+limited+' 復元検証は未実施。';
  if(data.method==='stream'){
   downloaded=true;
   confirm.hidden=false;confirm.disabled=false;
   status.textContent=done.peer?'PC側の単一ZIP書き込みと受信容量の照合が完了しました。PCの保存ファイルを確認してください。全件の完全性は未確認です。':'1つのZIPデータをブラウザーへ送信しました。保存先にZIPが完成しているか確認してください。元データは変更していません。';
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
 else if(data.type==='cleanup-failed'){
  confirm.disabled=false;
  status.textContent=data.message;
 }
 else if(data.type==='removed'){
  const w=done?.worker;cleanupUrl();w?.terminate();start.disabled=false;
  status.textContent='作業用ZIPを整理しました。元の記録・写真・同期履歴には触れていません。端末初期化はまだ禁止です。';
  refreshDirect();
 }
}
async function begin(directMode=false){
 if(job||done||preparing)return;
 const peerMode=!!peerUI?.active();
 if(directMode&&(!isAppleMobile()||peerMode))return;
 preparing=true;start.disabled=true;refreshDirect();
 peerUI?.refresh();
 let worker=null,streamPort=null;
 try{
  if(typeof root.Worker!=='function'||!root.indexedDB)throw Error('この端末では独立したZIP作成を利用できません');
  // Read only the known functional keys; never include sessions or authentication tokens.
  if(!root.SentlogDeviceBackupCore)throw Error('救出機能が揃っていません');
  const snap=localSnapshot(),label=$('device').value;
  let saveHandle=null;
  const safe=String(label||'端末').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,40);
  const filename='セントログ_'+safe+'_端末保全_'+new Date().toISOString().replace(/[:.]/g,'-')+'.zip';
  const ios=isAppleMobile();
  if(peerMode){streamPort=peerUI.takePort();}
  else if(directMode){
   status.textContent='ZIPの直接保存先を準備しています。';
   streamPort=await streamDownload(filename,true);
   if(!streamPort)throw Error('直接保存を利用できません。作業用ZIPは作成していません');
  }
  else if(!ios&&typeof root.showSaveFilePicker==='function'){
   try{saveHandle=await root.showSaveFilePicker({suggestedName:filename,types:[{description:'ZIP',accept:{'application/zip':['.zip']}}]});}
   catch(error){if(error?.name==='AbortError'){start.disabled=false;return;}throw error;}
  }else if(!ios){
   // Desktop streaming does not rely on iOS cross-PWA new-window downloads.
   streamPort=await streamDownload(filename);
  }
  // The ordinary iOS path retains OPFS (or its bounded memory fallback).
  // The explicit direct path always has a stream or throws before starting.
  // Never reintroduce multiple ZIPs,
  // discard the originals or silently retry via a different PWA storage scope.
  cleanupUrl();start.disabled=true;stop.hidden=false;stop.disabled=false;details.textContent='';
  status.textContent=peerMode?'PCへの直接保存を開始します。端末内に作業用ZIPは作りません。':directMode?'一時ZIPを作らず、1つのZIPをブラウザーへ送信します。':ios?'iPhone/iPadの保存領域から1つのZIPを準備しています。完成後、ZIPの保存を確認してください。':'読み取りを開始します。';
  worker=new Worker('./device-backup-worker.js',{name:'sentlog-device-backup'});
  job={worker,snap,peer:peerMode};worker.addEventListener('message',workerMessage);
  worker.onerror=()=>{if(job?.worker===worker){job=null;worker.terminate();if(peerMode)peerUI?.fail();failed('バックアップ用処理を実行できませんでした');}};
  worker.postMessage({type:'start',deviceLabel:label,saveHandle,streamPort,
   localStorage:snap.list,excludedLocalCount:snap.excluded},streamPort?[streamPort]:[]);
 }catch(error){worker?.terminate();try{streamPort?.close();}catch{}job=null;if(peerMode)peerUI?.fail();failed(error?.message||String(error));}
 finally{preparing=false;peerUI?.refresh();refreshDirect();}
}
start.addEventListener('click',()=>void begin());
if(direct){direct.hidden=!isAppleMobile();direct.addEventListener('click',()=>void begin(true));}
if(directHelp)directHelp.hidden=!isAppleMobile();
stop.addEventListener('click',()=>{if(!job)return;stop.disabled=true;status.textContent='中止しています。元データは残します。';job.worker.postMessage({type:'stop'});});
save.addEventListener('click',()=>{downloaded=true;confirm.disabled=false;status.textContent='保存したZIPが「ファイル」等の保存先に存在することを確認してください。確認前に作業用ZIPを整理しないでください。';});
confirm.addEventListener('click',()=>{
 if(!done||(done.method==='opfs'||done.method==='memory')&&!downloaded)return;
 if(!root.confirm('ZIPを別の場所に保存できたことを確認しましたか？\nこの操作は作業用ZIPのみを整理します。元データは削除しません。'))return;
 if(done.method==='opfs'||done.method==='memory'){confirm.disabled=true;done.worker.postMessage({type:'remove'});}
 else{const w=done.worker;cleanupUrl();clearDownloadFrame();w.terminate();start.disabled=false;peerUI?.refresh();refreshDirect();status.textContent='保存先への書き出しを確認しました。端末初期化はまだ禁止です。';}
});
peerUI=root.SentlogBackupPeerUI?.init({available:()=>!job&&!done&&!preparing,enableStart:enabled=>{start.disabled=!enabled;refreshDirect();}})||null;
refreshDirect();
})(typeof globalThis!=='undefined'?globalThis:window);
