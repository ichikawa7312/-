/* Only a requested base PDF or a pending company-PC delivery uses the binary relay. */
(function(root){
 'use strict';
 const PART=4*1024*1024;
 const insist=(ok,msg)=>{if(!ok)throw Error(msg);};
 const digest=(blob,validate)=>root.SentlogBlobSha256.digest(blob,{crypto:root.crypto,validate});
 async function fingerprint(value,validate){return digest(new Blob([JSON.stringify(value)]),validate);}
 async function relay(ctx,target,info,upload){
   const {kind,sha256,size,mime,id}=info;
   insist(Number.isSafeInteger(size)&&size>0&&/^[0-9a-f]{64}$/.test(sha256),'ファイル照合情報が不正です。');
   const token=await fingerprint([target.drawingId,id||'',sha256],ctx.validate);
   const path=[ctx.owner,target.projectId,kind,token,sha256].join('/');
   const endpoint='/storage/v1/object/',bucket='sentlog-pc-originals/',pieces=[];
   for(let start=0,i=0;start<size;start+=PART,i++){
     ctx.validate();const item=bucket+path+'/'+i,length=Math.min(PART,size-start);
     if(upload){
       const piece=upload.slice(start,start+length,'application/octet-stream');
       const reply=await ctx.request(endpoint+item,{method:'POST',headers:{'Content-Type':'application/octet-stream','x-upsert':'false'},body:piece});
       if(reply.ok)continue;
       const detail=await reply.json().catch(()=>({}));
       insist([400,409].includes(reply.status)&&[detail.code,detail.error,detail.message].some(x=>['Duplicate','ResourceAlreadyExists','The resource already exists'].includes(x)),
        'ファイルを送信できません。端末に保持して再試行します。');
       /* On retry a previous POST may already be durable. Compare just our own chunk. */
       const r=await ctx.request(endpoint+'authenticated/'+item);
       insist(r.ok,'送信済みの部分を確認できません。');
       const saved=await r.blob();ctx.validate();
       insist(saved.size===length&&await digest(saved,ctx.validate)===await digest(piece,ctx.validate),'保存済みファイルの内容が異なります。');
     }else{
       const reply=await ctx.request(endpoint+'authenticated/'+item);
       insist(reply.ok,'元ファイルの受信が完了していません。');
       const piece=await reply.blob();ctx.validate();insist(piece.size===length,'受信サイズが一致しません。');pieces.push(piece);
     }
   }
   if(upload)return;
   const file=new Blob(pieces,{type:mime});insist(await digest(file,ctx.validate)===sha256,'受信ファイルの内容が一致しません。');ctx.validate();return file;
 }
 async function local(key){
   const db=await root.SentlogRecords.openFilesDatabase();
   try{return await new Promise((resolve,reject)=>{
     const q=db.transaction('files','readonly').objectStore('files').get(key);
     q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
   });}finally{db.close();}
 }
 async function verify(blob,info,validate){
   insist(blob instanceof Blob&&blob.size===info.size&&await digest(blob,validate)===info.sha256,'端末にあるファイルが原本と一致しません。');
   validate();return blob;
 }
 async function putOnce(key,info,obtain,validate){
   const old=await local(key);validate();if(old)return verify(old,info,validate);
   const blob=await verify(await obtain(),info,validate);
   const stored=await root.SentlogRecords.writeFile(key,blob,{onlyIfMissing:true,validate});
   await verify(stored.value,info,validate);return verify(await local(key),info,validate);
 }
 async function folder(){
   const db=await new Promise((resolve,reject)=>{
     const q=root.indexedDB.open('sentlog-pc-sync',1);
     q.onupgradeneeded=()=>{if(!q.result.objectStoreNames.contains('kv'))q.result.createObjectStore('kv');};
     q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
   });
   try{
     const handle=await new Promise((resolve,reject)=>{const q=db.transaction('kv').objectStore('kv').get('root');q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
     insist(await handle?.queryPermission({mode:'readwrite'})==='granted','会社PCの保存先フォルダの許可を確認してください。');return handle;
   }finally{db.close();}
 }
 async function diskPhoto(target,info,blob,validate){
   try{await saveDiskPhoto(target,info,blob,validate);}
   catch(error){
     validate();
     if(error.name==='NotFoundError')throw Error('会社PCで写真ファイルまたは保存先フォルダーを開けません。元の保存先に接続できるか確認してください。');
     throw error;
   }
 }
 async function saveDiskPhoto(target,info,blob,validate){
   let dir=await folder();
   const drawing=await fingerprint(target.drawingId,validate),photo=await fingerprint(info.id,validate);
   for(const name of ['現場端末から受信',target.projectId,drawing]){validate();dir=await dir.getDirectoryHandle(name,{create:true});}
   const ext={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/heic':'heic','image/heif':'heif','image/gif':'gif','image/avif':'avif','image/tiff':'tif','image/bmp':'bmp'}[info.mime]||'bin';
   const name=photo+'-'+info.sha256+'.'+ext;validate();
   const file=await dir.getFileHandle(name,{create:true}),existing=await file.getFile();
   if(!existing.size){
     validate();const stream=await file.createWritable();
     try{validate();await stream.write(blob);validate();await stream.close();}catch(e){await stream.abort().catch(()=>{});throw e;}
   }
   await verify(await file.getFile(),info,validate);
 }
 const api={digest,fingerprint,relay,local,verify,putOnce,folder,diskPhoto};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogPcIntakeFiles=api;
})(typeof window==='undefined'?globalThis:window);
