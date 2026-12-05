/* Stage one device's drawings for its designated PC. An offer is visible to the
 * receiver only after its immutable manifest and referenced files are durable. */
(function(root){
 'use strict';
 const R=root.SentlogPcIntakeRecords,F=root.SentlogPcIntakeFiles,C=root.SentlogRecordCollaboration;
 const check=(ok,message)=>{if(!ok)throw Error(message);};
 const work=()=>root.SentlogRecords;
 const copy=value=>JSON.parse(JSON.stringify(value));
 const photos=()=>root.SentlogOriginalPhotos;
 const ref=(kind,id,blob,sha256)=>({kind,id,sha256,size:blob.size,mime:blob.type||'application/octet-stream'});
 const textFile=content=>new Blob([JSON.stringify(content)],{type:'application/json'});
 const localKey=(ctx,tail)=>'sentlogDeviceBatchV1:'+ctx.owner+':'+ctx.editorDevice+':'+tail;
 const manifestRef=(digest,bytes)=>({kind:'bulk-manifest',id:'',sha256:digest,size:Number(bytes),mime:'application/json'});
 function inventory(){
   return R.workspace().projects.filter(p=>!p.deletedAt).flatMap(p=>{
     const items=(p.drawings||[]).filter(d=>!d.deletedAt);
     return items.length?items.map(d=>[p.id,d.id]):[[p.id,'']];
   });
 }
 async function boundProject(ctx,key){
   const binding=await work().deltaJournal.readBindingState(key);ctx.validate();
   if(!binding)return {projectId:key,bindingId:null};
   if(!ctx.pc)R.fieldExportScope(binding,{projectKey:key,projectId:binding.scope.projectId},ctx);
   const rows=await ctx.findProject(key);
   check(rows.length===1,'以前の案件の登録先を確認できません。端末の記録は保持しています。');
   const target={projectKey:key,projectId:rows[0].id};
   if(ctx.pc)await R.binding(target,ctx.owner,ctx.editorDevice);
   else R.fieldExportScope(binding,target,ctx);
   ctx.validate();return {projectId:target.projectId,bindingId:binding.id};
 }
 async function location(ctx,projectKey,drawingId){
   return {projectId:await F.fingerprint(['device-batch',projectKey],ctx.validate),drawingId};
 }
 function fileMemo(ctx,pid,did){
   const key=localKey(ctx,JSON.stringify([pid,did]));
   let saved;try{saved=new Set(JSON.parse(localStorage.getItem(key)||'[]'));}catch{saved=new Set();}
   return {async upload(target,descriptor,blob){
     const token=JSON.stringify([descriptor.kind,descriptor.id,descriptor.sha256]);
     if(saved.has(token))return;
     await F.relay(ctx,target,descriptor,blob);ctx.validate();saved.add(token);
     // The storage bucket is insert-only. A full local cache only costs re-verification on retry.
     try{localStorage.setItem(key,JSON.stringify([...saved]));}catch{}
   }};
 }
 async function sendSheet(ctx,pid,did,progress){
   await work().settled();work().assertSafe();const source=await boundProject(ctx,pid);
   async function checkSource(){
     const saved=await work().deltaJournal.readBindingState(pid);
     const bindingId=R.fieldExportScope(saved,{projectKey:pid,projectId:source.projectId},ctx);
     check(bindingId===source.bindingId,'送信中に案件の登録が変わりました。もう一度送信してください。');
   }
   const p=R.workspace().projects.find(p=>p.id===pid&&!p.deletedAt);
   check(p,'案件が変更されました。もう一度一括送信してください。');
   const meta=did?p.drawings.find(d=>d.id===did&&!d.deletedAt):null;
   check(did?meta:!p.drawings.some(d=>!d.deletedAt),'図面の構成が変わりました。もう一度一括送信してください。');
   const head=await ctx.batch('head',{projectKey:pid,drawingId:did});
   const target=await location(ctx,pid,did),cache=fileMemo(ctx,pid,did);
   const packet={projectKey:pid,projectName:p.name,drawingId:did,meta:null,state:null,base:null,files:[],rasters:[],unavailable:[]};
   async function stage(kind,id,blob){
     const entry=ref(kind,id,blob,await F.digest(blob,ctx.validate));
     await checkSource();await cache.upload(target,entry,blob);return entry;
   }
   let raw;
   if(meta){
     await work().ensureDrawingLoaded(did);raw=work().getItem(R.prefix+did);check(raw,'図面の記録を読み込めません。');
     const state=JSON.parse(raw),records=R.records(state);
     check(new Set(records.map(r=>r.id)).size===records.length,'図面に重複した記録IDがあります。');
     packet.meta=copy(meta);packet.state={...state,shapes:(state.shapes||[]).map(R.cleanRecord),collabDeletedRecords:(state.collabDeletedRecords||[]).map(R.cleanRecord)};
     const base=await F.local('background:'+did);
     check(base||!state.sourceType,'元図面ファイルがこの端末にありません。送信を保留しました。');
     if(base)packet.base=await stage('bulk-base','',base);
     if(state.sourceType==='dxf'){
       const db=await work().openFilesDatabase(),prefix='dxf-raster:'+did+':';
       let keys;
       try{keys=await new Promise((resolve,reject)=>{
         const request=db.transaction('files').objectStore('files').getAllKeys(IDBKeyRange.bound(prefix,prefix+'\uffff'));
         request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
       });}finally{db.close();}
       for(const key of keys){
         const blob=await F.local(key);check(blob,'DXFの参照画像を確認できません。');
         packet.rasters.push(await stage('bulk-raster',key.slice(prefix.length),blob));
       }
     }
     const refs=new Map((state.autoTracePhotos||[]).map(photo=>[photo.id,photo]));
     for(const row of state.shapes||[])for(const photo of row.photos||[])refs.set(photo.id,photo);
     for(const [id,view] of refs){
       check(typeof id==='string'&&id,'写真IDを確認できません。');
       let shared=await F.local('photo:'+did+':'+id);
       if(!shared&&typeof view.data==='string'&&/^data:image\//i.test(view.data))shared=await (await fetch(view.data)).blob();
       const original=await photos()?.getOriginal(did,id);ctx.validate();
       if(!shared&&!original){packet.unavailable.push(id);continue;}
       progress('写真 '+(packet.files.length+1)+' ／ '+refs.size);
       const file={id,shared:shared?await stage('bulk-photo',id,shared):null,original:null};
       if(original){
         file.original=await stage('bulk-original',id,original);
         file.originalName=(await photos().getOriginalMeta(did,id))?.originalName||view.name||'photo';
       }
       packet.files.push(file);
     }
   }
   ctx.validate();
   if(meta)check(work().getItem(R.prefix+did)===raw,'送信中に図面が編集されました。次回、最新の内容を送信します。');
   const blob=textFile(packet),digest=await F.digest(blob,ctx.validate);
   await checkSource();
   if(head.digest!==digest){
     await cache.upload(target,manifestRef(digest,blob.size),blob);await checkSource();
     await ctx.batch('offer',{projectKey:pid,drawingId:did,projectName:p.name,drawingName:meta?.name||'',digest,bytes:blob.size,parent:head.seq});
   }
   return packet.unavailable.length;
 }
 function savedJob(ctx){
   const raw=localStorage.getItem(localKey(ctx,'job'));return raw?JSON.parse(raw):null;
 }
 function lastReport(ctx){
   ctx.validate();return localStorage.getItem(localKey(ctx,'lastReport'))||'';
 }
 function itemLabel(projects,[pid,did]){
   const p=projects.get(pid),d=p?.drawings.find(x=>x.id===did);
   return [p?.name||pid,d?.name||did].filter(Boolean).join(' ／ ');
 }
 async function sendAll(ctx,notify,resume=false){
   check(!ctx.pc,'現場端末で操作してください。');
   const key=localKey(ctx,'job');let job=savedJob(ctx);
   if(resume&&!job)return '';
   if(!resume){
     const todo=inventory();job={todo,done:0,missing:0,total:todo.length};localStorage.setItem(key,JSON.stringify(job));
   }
   const projects=new Map(R.workspace().projects.map(p=>[p.id,p]));
   const problems=new Map();job.photoGaps||=[];const todo=job.todo.slice();
   for(const entry of todo){
     const [pid,did]=entry,label=itemLabel(projects,entry);
     const progress=extra=>notify('一括送信 '+job.done+' ／ '+job.total+'　'+label+(extra?'　'+extra:''));
     try{
       ctx.validate();progress('');const missing=await sendSheet(ctx,pid,did,progress);job.missing+=missing;
       if(missing)job.photoGaps.push({label,count:missing});
       job.todo=job.todo.filter(x=>x[0]!==pid||x[1]!==did);job.done++;
     }catch(e){ctx.validate();problems.set(JSON.stringify(entry),e.message);if(!navigator.onLine)break;}
     finally{work().evictProject?.(pid);}
     ctx.validate();localStorage.setItem(key,JSON.stringify(job));
   }
   const message='会社PC向けの一括送信 '+job.done+' ／ '+job.total+'。'+(job.todo.length?' 保留 '+job.todo.length+'件。':' 送信が完了しました。会社PCで受信できます。')+
     (job.missing?' この端末に写真の実体がない参照 '+job.missing+'件。':'');
   const lines=job.todo.map(entry=>itemLabel(projects,entry)+'　'+(problems.get(JSON.stringify(entry))||'今回は未確認です。'));
   const gaps=job.photoGaps.map(({label,count})=>label+'　写真本体なし '+count+'件');
   const report=[message,...lines,...gaps].join('\n');
   localStorage.setItem(localKey(ctx,'lastReport'),report);
   if(!job.todo.length)localStorage.removeItem(key);
   const preview=[message,...lines.slice(0,5)].join('\n');
   notify(preview);return preview;
 }
 function presence(pid,did){
   const ws=R.workspace(),p=ws.projects.find(v=>v.id===pid);
   check(!p?.deletedAt,'PCで削除済みの案件です。');
   check(!did||!ws.projects.some(v=>v.id!==pid&&v.drawings?.some(d=>d.id===did)),'同じ図面IDが別案件にあります。');
   const d=did?p?.drawings?.find(x=>x.id===did):null;check(!d?.deletedAt,'PCで削除済みの図面です。');
   return did?!!d:!!p;
 }
 async function readPacket(ctx,t,digest,bytes){
   const blob=await F.relay(ctx,t,manifestRef(digest,bytes));
   const packet=JSON.parse(await blob.text());ctx.validate();
   check(packet.projectKey===t.projectKey&&packet.drawingId===t.drawingId,'送信元の案件・図面IDが一致しません。');
   return packet;
 }
 async function accept(ctx,e,approved,{progress=()=>{},pause=()=>false}={}){
   let stage='';
   const report=value=>{stage=value;progress(value);};
   try{return await receive(ctx,e,approved,report,pause);}
   catch(err){
     ctx.validate();
     if(err.name==='NotFoundError'||err.name==='NotReadableError')
       throw Error(stage+'でPC内のファイルを読み取れませんでした。受取確認は保留です。');
     throw err;
   }
 }
 async function receive(ctx,e,approved,progress,pause){
   check(ctx.pc,'会社PCで受け取ってください。');
   const pid=e.project_key,did=e.drawing_key,exists=presence(pid,did);
   if(!exists&&!approved)return false;
   progress('図面の記録を取得中');
   const storageTarget={...await location(ctx,pid,did),projectKey:pid};
   const packet=await readPacket(ctx,storageTarget,e.digest,e.bytes);
   progress('PCの保存記録と照合中');
   const target={projectId:(await boundProject(ctx,pid)).projectId,projectKey:pid,projectName:packet.projectName,drawingId:did};
   if(!did){if(!exists)await R.addEmpty(target,ctx);}
   else{
     check(packet.meta?.id===did&&packet.state,'受信図面を確認できません。');
     const state=packet.state;target.sheet={name:packet.meta.name,fileName:state.fileName,frame:R.frame(state)};
     if(exists){
       await work().ensureDrawingLoaded(did);const localState=JSON.parse(work().getItem(R.prefix+did)||'null');
       check(localState&&localState.sourceType===state.sourceType,'PCの図面形式が異なります。');
       R.checkFrame(localState,target.sheet);
       if(state.sourceType==='dxf')check(C.equal(localState.dxf,state.dxf),'DXFの基準がPCと異なります。');
     }
     const get=info=>F.relay(ctx,storageTarget,info),baseKey='background:'+did;
     if(packet.base){
       progress('元図面を確認中');
       check(packet.base.kind==='bulk-base'&&packet.base.id==='','元図面の識別情報が一致しません。');
       if(exists){await F.verify(await F.local(baseKey),packet.base,ctx.validate);}
       else await F.putOnce(baseKey,packet.base,()=>get(packet.base),ctx.validate);
     }else check(!state.sourceType&&!await F.local(baseKey),'元図面を照合できません。');
     const prior=e.prior_digest?await readPacket(ctx,storageTarget,e.prior_digest,e.prior_bytes):null;
     const old=new Map(R.records(prior?.state||{}).map(v=>[v.id,v]));
     const rows=R.records(state),seed={meta:packet.meta,state:{...state,shapes:[],collabDeletedRecords:[]}};
     progress('図面の書き込みを保存中');
     await R.commit(target,(dest,meta)=>{
       let changed=false;for(const record of rows)if(R.combine(dest,record,old.get(record.id)))changed=true;
       if(state.autoTracePhotos?.length){
         const album=dest.autoTracePhotos||[],byId=new Map(album.map(p=>[p.id,p]));
         for(const photo of state.autoTracePhotos){
           const saved=byId.get(photo.id);
           if(saved){check(C.equal(saved,photo),'同じ自動描写写真に異なる内容があります。');continue;}
           album.push(photo);byId.set(photo.id,photo);changed=true;
         }
         dest.autoTracePhotos=album;
       }
       if(changed)R.renumber(dest,meta);return changed;
     },ctx,{seed,requireExisting:!approved});
     for(const raster of packet.rasters||[]){
       check(raster.kind==='bulk-raster'&&typeof raster.id==='string'&&raster.id,'DXFの参照画像を確認できません。');
       await F.putOnce('dxf-raster:'+did+':'+raster.id,raster,()=>get(raster),ctx.validate);
     }
     for(const [index,f] of packet.files.entries()){
       if(pause())return false;
       progress('写真 '+(index+1)+' ／ '+packet.files.length+' を保存中');
       check(typeof f.id==='string'&&f.id,'写真IDを確認できません。');
       if(f.shared){
         check(f.shared.id===f.id&&f.shared.kind==='bulk-photo','共有写真の識別情報が異なります。');
         const key='photo:'+did+':'+f.id;
         const oldPreview=await F.local(key);
         let blob;
         if(oldPreview&&(oldPreview.size!==f.shared.size||await F.digest(oldPreview,ctx.validate)!==f.shared.sha256)){
           // An original-only delivery can already be the visible preview. Keep the
           // higher-resolution native copy and verify the arriving shared bytes separately.
           const original=await photos().getOriginal(did,f.id);
           check(original&&oldPreview.size===original.size&&await F.digest(oldPreview,ctx.validate)===await F.digest(original,ctx.validate),
             'PCの同じ写真IDに異なる内容があります。両方を保持しています。');
           blob=await get(f.shared);
         }else blob=await F.putOnce(key,f.shared,()=>get(f.shared),ctx.validate);
         await F.diskPhoto(target,f.shared,blob,ctx.validate);
       }
       if(f.original){
         check(f.original.id===f.id&&f.original.kind==='bulk-original','原本写真の識別情報が異なります。');
         let original=await photos().getOriginal(did,f.id);
         if(!original){
           const bytes=await get(f.original);ctx.validate();
           await photos().stageOriginal(did,f.id,bytes,{projectId:pid,projectName:packet.projectName,drawingName:packet.meta.name,originalName:f.originalName});
           original=await photos().getOriginal(did,f.id);
         }
         await F.verify(original,f.original,ctx.validate);await F.diskPhoto(target,f.original,original,ctx.validate);
         if(!f.shared&&!await F.local('photo:'+did+':'+f.id))await F.putOnce('photo:'+did+':'+f.id,f.original,()=>original,ctx.validate);
       }
     }
     root.sentlogSyncView?.photoReceived?.(did);
   }
   progress('PCでの保存完了を確認中');ctx.validate();await ctx.batch('ack',{seq:e.seq,digest:e.digest});return true;
 }
 async function inbox(ctx,apply,{progress=()=>{},pause=()=>false}={}){
   const waiting=[],errors=[];let received=0,after=0;
   for(;;){
     const rows=await ctx.batch('list',{after});check(Array.isArray(rows),'受信一覧を確認できません。');
     for(const e of rows){
       if(pause())return {waiting,received,errors,paused:true};
       check(Number.isSafeInteger(e.seq)&&e.seq>after,'受信順序が一致しません。');after=e.seq;
       try{
         if(!presence(e.project_key,e.drawing_key))waiting.push(e);
         else if(apply){
           const report=stage=>progress([e.project_name,e.drawing_name].filter(Boolean).join(' ／ ')+'　'+stage,received);
           if(await accept(ctx,e,false,{progress:report,pause}))received++;
         }
       }catch(err){ctx.validate();errors.push(e.project_name+' ／ '+e.drawing_name+'　'+err.message);}
     }
     if(rows.length<50)break;
   }
   return {waiting,received,errors};
 }
 const api={inventory,savedJob,lastReport,sendAll,accept,inbox};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogPcIntakeBatch=api;
})(typeof window==='undefined'?globalThis:window);
