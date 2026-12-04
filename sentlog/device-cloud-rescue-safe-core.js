/* User-initiated relay. Original records are only read by the existing backup
 * worker. All remote paths below are relative to one authenticated owner. */
(function(root){
'use strict';
const BLOCK=4*1024*1024, PAGE=256;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH=/^[0-9a-f]{64}$/;
const BASE='https://wiulvaqixphuobdielyy.supabase.co';
const KEY='sb_publishable_4pCeFn-wPsEYzFLhCMCINw_VEUfxz0-';
const BUCKET='sentlog-device-rescue-v1';
const encoder=new TextEncoder();
const jsonBytes=value=>encoder.encode(JSON.stringify(value));
async function digest(bytes){
 const result=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(result),b=>b.toString(16).padStart(2,'0')).join('');
}
function ensure(value,message){if(!value)throw Error(message);}
function guardSession(){return root.SentlogSessionGuard.create({key:'sentlogCloudSessionV1',baseUrl:BASE,apiKey:KEY});}
function storage(guard,owner,signal,onRetry){
 ensure(UUID.test(owner),'普段使うセントログでログインしてから開いてください。');
 function scope(){
  signal.throwIfAborted();
  ensure(!guard.required()&&guard.read()?.user?.id===owner,'ログイン中のアカウントが変わりました。処理を中断しました。');
 }
 const encodePath=path=>[owner,...path.split('/')].map(encodeURIComponent).join('/');
 async function request(route,{method='GET',body,type,kind='json',allowNotFound=false}={}){
  let last;
  // Only authenticated binary GET is retryable here. Avoid retries for writes/deletes.
  const retries=method==='GET'&&kind==='bytes'?10:3;
  for(let attempt=0;attempt<retries;attempt++){
   scope();const session=await guard.ensure();scope();
   ensure(session.user?.id===owner,'同じアカウントでセントログを開いてください。');
   const controller=new AbortController(),abort=()=>controller.abort();
   signal.addEventListener('abort',abort,{once:true});
   const timer=setTimeout(abort,method==='GET'&&kind==='bytes'?60000:30000);
   try{
    const response=await fetch(BASE+'/storage/v1/object/'+route,{method,body,signal:controller.signal,
     cache:'no-store',credentials:'omit',redirect:'error',headers:{apikey:KEY,Authorization:'Bearer '+session.access_token,...(type?{'Content-Type':type}:{})}});
    if(!response.ok){
     const data=await response.json().catch(()=>({}));
     // Supabase Storage's authenticated object-info endpoint returns HTTP 400
     // with "Object not found" for a missing part (not always HTTP 404).
     // Only treat this specific response as absent; do not hide other 400s.
     const missing=String(data.message||data.error||data.errorCode||data.code||'');
     if(allowNotFound&&(response.status===404||
       (response.status===400&&/^Object not found$/i.test(missing))))return null;
     const code=String(data.errorCode||data.code||data.error||'');
     const detail=response.status===403?'。同じアカウントの保存権限を確認してください':response.status===413?'。中継用の保存容量を確認してください':'';
     throw Object.assign(Error('クラウドへの通信が失敗しました（HTTP '+response.status+detail+'）'),{status:response.status,code});
    }
    const data=kind==='bytes'?new Uint8Array(await response.arrayBuffer()):await response.json();
    scope();return data;
   }catch(error){
    scope();last=error;
    if(error.status&&error.status<500&&error.status!==429&&error.status!==408)throw error;
    if(method==='GET'&&kind==='bytes'&&attempt+1<retries){
     const reason=error.name==='AbortError'?'取得タイムアウト':String(error.message||error);
     onRetry?.('クラウドのデータ取得を再試行中 ('+(attempt+2)+'/'+retries+')：'+reason+'。取得済み部分は維持します。');
    }
   }finally{clearTimeout(timer);signal.removeEventListener('abort',abort);}
   if(attempt<retries-1)await new Promise(resolve=>setTimeout(resolve,
    method==='GET'&&kind==='bytes'?Math.min(1000*Math.pow(2,attempt),10000):(attempt+1)*500));
  }
  throw last;
 }
 async function get(path){return request('authenticated/'+BUCKET+'/'+encodePath(path),{kind:'bytes'});}
 // Query one content-addressed block at a time. Listing tens of thousands of
 // existing blocks can time out before a resumed export even begins.
 async function blockExists(path,expectedSize){
  const info=await request('info/authenticated/'+BUCKET+'/'+encodePath(path),{allowNotFound:true});
  if(info===null)return false;
  const size=Number(info?.size??info?.metadata?.size);
  ensure(Number.isSafeInteger(size)&&size===expectedSize,'既存の中継データの容量が一致しません。上書きを中止しました。');
  return true;
 }
 async function put(path,bytes,type='application/octet-stream'){
  try{await request(BUCKET+'/'+encodePath(path),{method:'POST',type,body:bytes});}
  catch(error){
   if(error.status!==409&&!/duplicate|already.?exists|keyalreadyexists|resourcealreadyexists/i.test(error.code||''))throw error;
   const existing=await get(path);
   ensure(existing.length===bytes.length&&await digest(existing)===await digest(bytes),'同じ名前で異なる中継データがあります。上書きを中止しました。');
  }
 }
 async function list(prefix){
  const result=[];
  for(let offset=0;;offset+=100){
   const rows=await request('list/'+BUCKET,{method:'POST',type:'application/json',
    body:JSON.stringify({prefix:owner+'/'+prefix,limit:100,offset,sortBy:{column:'name',order:'asc'}})});
   ensure(Array.isArray(rows),'クラウドの一覧を確認できません。');
   result.push(...rows.filter(x=>x.id&&typeof x.name==='string'));
   if(rows.length<100)return result;
  }
 }
 async function remove(paths){
  for(let i=0;i<paths.length;i+=100)
   await request(BUCKET,{method:'DELETE',type:'application/json',body:JSON.stringify({prefixes:paths.slice(i,i+100).map(path=>owner+'/'+path)})});
 }
 return {get,put,list,remove,blockExists,scope};
}
const runDir=id=>{ensure(UUID.test(id),'退避番号が不正です。');return 'runs/'+id+'/';};
const readyPath=id=>'ready/'+id+'.json';
function validateReady(data){
 ensure(data?.format==='sentlog-cloud-rescue-1'&&UUID.test(data.id)&&typeof data.label==='string'&&
  typeof data.started==='string'&&Number.isFinite(Date.parse(data.started))&&Number.isSafeInteger(data.bytes)&&data.bytes>0&&
  Number.isSafeInteger(data.count)&&data.count===Math.ceil(data.bytes/BLOCK)&&Array.isArray(data.pages)&&
  data.pages.length===Math.ceil(data.count/PAGE)&&data.pages.every(h=>HASH.test(h))&&HASH.test(data.manifestHash),'退避一覧の内容が不正です。');
 return data;
}
async function ready(store,id){
 runDir(id);
 const data=validateReady(JSON.parse(new TextDecoder().decode(await store.get(readyPath(id)))));
 ensure(data.id===id,'退避番号が一致しません。');return data;
}
async function catalog(store){
 const archives=[],removing=new Set();
 for(const row of await store.list('cleanup')){
  const id=row.name.replace(/\.json$/,'');
  if(!UUID.test(id)||row.name!==id+'.json')continue;
  const data=validateReady(JSON.parse(new TextDecoder().decode(await store.get('cleanup/'+id+'.json'))));
  ensure(data.id===id,'整理対象が一致しません。');
  removing.add(id);archives.push({...data,cleaning:true});
 }
 for(const row of await store.list('ready')){
  const id=row.name.replace(/\.json$/,'');
  if(!removing.has(id)&&UUID.test(id)&&row.name===id+'.json')archives.push(await ready(store,id));
 }
 return archives.sort((a,b)=>b.started.localeCompare(a.started));
}
async function send(store,run,signal,progress){
 const dir=runDir(run.id);
 // Never enumerate the entire parts directory: large resumes previously timed out
 // during preparation. Look up only each deterministic SHA-256 path when reached.
 const entries=[];let block=new Uint8Array(BLOCK),used=0,total=0,credited=0,current='',first='',last='';
 async function flush(){
  if(!used)return;
  const bytes=block.subarray(0,used),hash=await digest(bytes),name=hash+'.bin';
  if(await store.blockExists(dir+'parts/'+name,used)){credited+=used;}
  else await store.put(dir+'parts/'+name,bytes);
  entries.push({hash,size:used,first,last});
  total+=used;used=0;first='';last='';
  progress('クラウド退避 '+mib(total)+' MiB（送信済みの再利用 '+mib(credited)+' MiB）');
 }
 async function append(bytes){
  for(let at=0;at<bytes.length;){
   const n=Math.min(BLOCK-used,bytes.length-at);
   if(!used)first=current;
   last=current;block.set(bytes.subarray(at,at+n),used);used+=n;at+=n;
   if(used===BLOCK)await flush();
  }
 }
 const snapshot=()=>Object.keys(localStorage).filter(k=>root.SentlogDeviceBackupCore.allowedLocalKey(k))
  .sort().map(key=>({key,value:localStorage.getItem(key)}));
 const local=snapshot(),excluded=localStorage.length-local.length;
 const worker=new Worker('./device-backup-worker.js'),channel=new MessageChannel();
 try{
  const summary=await new Promise((resolve,reject)=>{
   const abort=()=>reject(Error('退避を中断しました。再開時に送信済みの内容を再利用します。'));
   const finish=(fn,value)=>{signal.removeEventListener('abort',abort);fn(value);};
   signal.addEventListener('abort',abort,{once:true});
   if(signal.aborted){abort();return;}
   const fail=e=>finish(reject,e);
   worker.onerror=()=>fail(Error('端末の読み取り処理が停止しました。'));
   worker.onmessage=({data})=>{
    try{
     if(data.type==='local-check')worker.postMessage({type:'local-check-result',stable:JSON.stringify(local)===JSON.stringify(snapshot())});
     if(data.type==='progress'&&String(data.stage).includes('再照合'))progress('端末内の記録・原本を再照合中（'+mib(total)+' MiB 退避済み）');
     if(data.type==='failed')fail(Error(data.message));
     if(data.type==='ready')finish(resolve,data);
    }catch(error){fail(error);}
   };
   channel.port1.onmessage=async({data})=>{
    try{
     signal.throwIfAborted();
     if(data.type==='source'){current=String(data.name||'').slice(0,180);return;}
     if(data.type==='chunk'){await append(new Uint8Array(data.buffer));channel.port1.postMessage({type:'next'});}
     else if(data.type==='end'){await flush();ensure(total===data.bytes,'送信サイズが一致しません。');channel.port1.postMessage({type:'end-ack',bytes:total});}
     // The worker reports its detailed source/read error on its main channel.
    }catch(error){fail(error);}
   };
   worker.postMessage({type:'start',relayStarted:run.started,deviceLabel:run.label,streamPort:channel.port2,
    localStorage:local,excludedLocalCount:excluded},[channel.port2]);
   channel.port1.postMessage({type:'next'});
  });
  ensure(total===summary.archiveBytes&&HASH.test(summary.manifestSha256),'端末の出力サイズを確認できません。');
  const pages=[];
  for(let i=0;i<entries.length;i+=PAGE){
   const page=jsonBytes(entries.slice(i,i+PAGE)),h=await digest(page);
   await store.put(dir+'pages/'+h+'.json',page,'application/json');pages.push(h);
  }
  const inventory=validateReady({format:'sentlog-cloud-rescue-1',...run,bytes:total,count:entries.length,pages,
   records:summary.records,binaries:summary.binaries,manifestHash:summary.manifestSha256,discoveryComplete:summary.discoveryComplete});
  const bytes=jsonBytes(inventory);
  await store.put(readyPath(run.id),bytes,'application/json');
  ensure(await digest(await store.get(readyPath(run.id)))===await digest(bytes),'クラウドの完了記録を読み戻せません。');
  return inventory;
 }finally{channel.port1.close();worker.terminate();block=null;}
}
const mib=n=>(n/1048576).toFixed(1);
function describe(part){return [part.first,part.last].filter((v,i,a)=>v&&a.indexOf(v)===i).join(' ～ ');}
async function partsFor(store,archive){
 validateReady(archive);
 const dir=runDir(archive.id),entries=[];
 for(const hash of archive.pages){
  const data=await store.get(dir+'pages/'+hash+'.json');
  ensure(await digest(data)===hash,'転送一覧の照合に失敗しました。');
  const rows=JSON.parse(new TextDecoder().decode(data));
  ensure(Array.isArray(rows)&&rows.length>0&&rows.length<=PAGE,'転送一覧を確認できません。');
  entries.push(...rows);
 }
 ensure(entries.length===archive.count,'端末のデータ件数と受信一覧が一致しません。');
 let total=0;
 for(const part of entries){
  ensure(part&&HASH.test(part.hash)&&part.size===Math.min(BLOCK,archive.bytes-total)&&part.size>0,'受信一覧の容量が不正です。');
  total+=part.size;
 }
 ensure(total===archive.bytes,'退避サイズが一致しません。');return entries;
}
async function prefix(store,archive,entries,file,progress){
  let pos=0,i=0;
  while(pos<file.size){
   store.scope();const part=entries[i];
   ensure(part&&pos+part.size<=file.size&&await digest(await file.slice(pos,pos+part.size).arrayBuffer())===part.hash,
    '保存先の内容が端末と一致しません。別の新しいZIP名を選んでください。対象 '+(part?describe(part):'末尾'));
   pos+=part.size;i++;progress('PCの保存内容を照合中 '+mib(pos)+' / '+mib(archive.bytes)+' MiB');
  }
  return i;
 }
async function verifySaved(store,archive,handle,progress,entries){
 const file=await handle.getFile();
 ensure(file.size===archive.bytes,'PCに保存したZIPの容量が一致しません。');
 await prefix(store,archive,entries||await partsFor(store,archive),file,progress);store.scope();
 return {bytes:file.size,records:archive.records,binaries:archive.binaries};
}
async function save(store,archive,handle,progress){
 const entries=await partsFor(store,archive),dir=runDir(archive.id);
 const previous=await handle.getFile();
 ensure(previous.size<=archive.bytes,'異なる既存ファイルです。新しいZIP名を選んでください。');
 const start=await prefix(store,archive,entries,previous,progress);
 if(start<entries.length){
  const writer=await handle.createWritable({keepExistingData:previous.size>0,mode:'exclusive'});
  let pos=previous.size,writeFailed=false;
  async function unchanged(){
   const check=await handle.getFile();
   ensure(check.size===previous.size&&check.lastModified===previous.lastModified,'保存先が変更されました。上書きを中止します。');
  }
  try{
   await unchanged();
   await writer.seek(pos);
   for(let i=start;i<entries.length;i++){
    const part=entries[i];let data;
    try{
     data=await store.get(dir+'parts/'+part.hash+'.bin');
     ensure(data.length===part.size&&await digest(data)===part.hash,'クラウドの内容が端末と一致しません。');
    }catch(error){throw Error(String(error.message)+' 対象 '+describe(part));}
    store.scope();writeFailed=true;await writer.write(data);writeFailed=false;
    pos+=part.size;progress('PCに保存中 '+mib(pos)+' / '+mib(archive.bytes)+' MiB');
   }
   store.scope();
  }catch(error){
   // On a network interruption commit only fully verified new blocks. A
   // failing filesystem write may be partial, so discard that transaction.
   if(pos>previous.size&&!writeFailed){
    try{await unchanged();}catch(changed){await writer.abort();throw changed;}
    await writer.close();
   }else await writer.abort();
   throw error;
  }
  try{await unchanged();}catch(changed){await writer.abort();throw changed;}
  await writer.close();
 }
 return verifySaved(store,archive,handle,progress,entries);
}
async function clean(store,archive){
 const dir=runDir(archive.id),marker='cleanup/'+archive.id+'.json';
 // The durable marker allows a PC to finish an explicitly authorized cleanup
 // after a disconnect, even when part of the inventory was already removed.
 if(!archive.cleaning)await store.put(marker,jsonBytes(archive),'application/json');
 await store.remove([readyPath(archive.id)]);
 const paths=[];
 for(const folder of ['parts','pages']){
  const rows=await store.list(dir+folder);
  for(const row of rows){
   ensure(/^[0-9a-f]{64}\.(bin|json)$/.test(row.name),'不明な中継ファイルがあるため整理を停止しました。');
   paths.push(dir+folder+'/'+row.name);
  }
 }
 await store.remove(paths);await store.remove([marker]);
}
root.SentlogCloudRescue={guardSession,storage,send,catalog,ready,save,verifySaved,clean,mib};
})(globalThis);
