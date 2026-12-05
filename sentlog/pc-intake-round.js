/* The field route can inspect its own delivery receipts and the base sheet catalog.
 * Only the receiver route enumerates and applies incoming records and photographs. */
(function(root){
 'use strict';
 const R=root.SentlogPcIntakeRecords,F=root.SentlogPcIntakeFiles,C=root.SentlogRecordCollaboration;
 const insist=(ok,msg)=>{if(!ok)throw Error(msg);},photoTypes=['image/jpeg','image/png','image/webp','image/heic','image/heif'];
 const base=t=>({projectId:t.projectId,projectKey:t.projectKey,drawingId:t.drawingId,sheetHash:t.sheet.sha256});
 const pdf=t=>({kind:'pdf',sha256:t.sheet.sha256,size:t.sheet.size,mime:'application/pdf'});
 const identity=t=>JSON.stringify([t.projectId,t.drawingId]);
 const label=t=>t.projectName+' ／ '+t.sheet.name;
 async function catalog(ctx){
   const sheets=[];
   for(let offset=0;;offset+=100){
     const page=await ctx.rpc('catalog',{offset});insist(Array.isArray(page)&&page.length<=100,'原図一覧を確認できません。');
     sheets.push(...page);if(page.length<100)return sheets;
   }
 }
 async function ownerCheck(ctx,t){
   await R.binding(t,ctx.owner,ctx.editorDevice);ctx.validate();
 }
 const fileProof=new Map(),photoCursor=new Map();
 function rotated(items,after,key=x=>x){
   const pos=after?items.findIndex(v=>key(v)===after):-1;
   return pos<0?items:[...items.slice(pos+1),...items.slice(0,pos+1)];
 }
 async function verifiedPdf(ctx,t){
   const key='background:'+t.drawingId;
   const store=root.SentlogRecords,serial=async()=>(await store.readFileStates([key]))[0].sequence;
   const index=JSON.stringify([ctx.owner,t.projectId,key,t.sheet.sha256]),before=await serial();
   ctx.validate();insist(store.writerState(key).exclusive,'図面の保存中です。');
   if(fileProof.get(index)===before)return;
   const file=await F.local(key);await F.verify(file,pdf(t),ctx.validate);
   insist(before===await serial()&&store.writerState(key).exclusive,'確認中に元の図面が変わりました。');
   fileProof.set(index,before);
 }
 async function openSheet(ctx,t){
   await ownerCheck(ctx,t);
   const ws=R.workspace();
   insist(!ws.projects.some(p=>p.id!==t.projectKey&&p.drawings?.some(d=>d.id===t.drawingId)),'図面の所属案件が異なります。');
   const key='background:'+t.drawingId;
   await F.putOnce(key,pdf(t),()=>F.relay(ctx,t,pdf(t)),ctx.validate);
   await R.commit(t,()=>false,ctx);
 }
 async function publish(ctx,projectKey,drawingId){
   insist(ctx.pc,'会社PCで元図面を選んでください。');
   const store=root.SentlogRecords;
   await store.ensureDrawingLoaded(drawingId);ctx.validate();
   const project=R.workspace().projects.find(p=>p.id===projectKey&&!p.deletedAt);
   const meta=project?.drawings.find(d=>d.id===drawingId&&!d.deletedAt);
   insist(meta,'選択した元図面がありません。');
   const state=JSON.parse(store.getItem(R.prefix+drawingId)||'null'),frame=R.frame(state);
   let projects=await ctx.findProject(projectKey);
   if(!projects.length){
     const b=await store.deltaJournal.readBindingState(projectKey);
     insist(!b,'以前の共有案件が見つかりません。元の登録先を保持しています。');
     await ctx.createProject(project);projects=await ctx.findProject(projectKey);
   }
   insist(projects.length===1&&projects[0].status==='active'&&projects[0].client_key===projectKey,'有効な共有案件を確認できません。');
   const t={projectKey,projectId:projects[0].id,drawingId,projectName:project.name};
   await ownerCheck(ctx,t);
   const file=await F.local('background:'+drawingId)||await ctx.savedPdf(t);
   insist(file?.size>0,'このPCの図面に元PDFがありません。PCに保存した原本を確認してください。');
   const head=await file.slice(0,1024).text();insist(head.includes('%PDF-'),'元のPDF形式を確認できません。');
   const sha256=await F.digest(file,ctx.validate);
   t.sheet={name:meta.name,fileName:state.fileName||meta.fileName||meta.name+'.pdf',sha256,size:file.size,frame};
   await F.relay(ctx,t,pdf(t),file);
   await verifiedPdf(ctx,t);ctx.validate();
   await ctx.rpc('publish',{...base(t),sheet:t.sheet});
   return t;
 }
 async function prepare(ctx,t){
   const readScope=async()=>R.fieldExportScope(await root.SentlogRecords.deltaJournal.readBindingState(t.projectKey),t,ctx);
   const bindingId=ctx.pc?await ownerCheck(ctx,t):await readScope();
   const store=root.SentlogRecords;ctx.validate();
   const project=R.workspace().projects.find(p=>p.id===t.projectKey&&!p.deletedAt);
   if(!project?.drawings.some(d=>d.id===t.drawingId&&!d.deletedAt))return null;
   await store.ensureDrawingLoaded(t.drawingId);await verifiedPdf(ctx,t);
   const state=JSON.parse(store.getItem(R.prefix+t.drawingId)||'null');
   R.checkFrame(state,t.sheet);
   if(!ctx.pc)insist(await readScope()===bindingId,'読み込み中に案件の登録が変わりました。もう一度送信してください。');
   return state;
 }
 async function sendRecords(ctx,t,state,issue){
   const all=R.records(state);
   insist(new Set(all.map(x=>x.id)).size===all.length,'記録IDが重複しています。');
   let queued=0;
   for(let start=0;start<all.length;start+=100){
     const batch=all.slice(start,start+100),heads=await ctx.rpc('heads',{...base(t),keys:batch.map(r=>r.id)});
     for(const value of batch){
       try{
         const record=R.cleanRecord(value),digest=await F.fingerprint(C.canonical(record),ctx.validate);
         if(heads[record.id]?.digest===digest){if(!heads[record.id].received)ctx.wait.records++;continue;}
         await ctx.rpc('send',{...base(t),recordId:record.id,parent:heads[record.id]?.seq??null,digest,record});queued++;ctx.wait.records++;
       }catch(e){ctx.validate();issue(label(t)+' ／ 記録 '+value.id+'　'+e.message);}
     }
   }
   return queued;
 }
 async function sendPhotos(ctx,t,state,issue){
   const cursor=JSON.stringify([ctx.owner,ctx.editorDevice,t.projectId,t.drawingId]);
   const ids=rotated([...new Set((state.shapes||[]).flatMap(r=>(r.photos||[]).map(p=>p.id)))],photoCursor.get(cursor));
   let sent=0;
   for(let start=0;start<ids.length;start+=100){
     const batch=ids.slice(start,start+100),heads=await ctx.rpc('photoHeads',{...base(t),keys:batch});
     for(const id of batch){
       try{
         const key='photo:'+t.drawingId+':'+id,store=root.SentlogRecords;
         if(heads[id]&&!heads[id].received)ctx.wait.photos++;
         if(!heads[id]&&!ctx.photoBudget){ctx.unsentPhotos++;continue;}
         const serial=(await store.readFileStates([key]))[0].sequence;
         const proof=JSON.stringify([ctx.owner,t.projectId,key,heads[id]?.sha256]);
         if(heads[id]&&fileProof.get(proof)===serial&&store.writerState(key).exclusive)continue;
         const blob=await F.local(key);ctx.validate();
         // A legacy peer record can reference a photo held only on its original device.
         if(!blob&&heads[id])continue;
         insist(blob?.size>0,'この端末に写真本体がありません。');
         const sha256=await F.digest(blob,ctx.validate);
         if(heads[id]){
           insist(heads[id].sha256===sha256,'同じ写真IDの内容が異なります。');
           if(serial===(await store.readFileStates([key]))[0].sequence&&store.writerState(key).exclusive)fileProof.set(proof,serial);
           continue;
         }
         const info={kind:'photo',sha256,size:blob.size,mime:blob.type.toLowerCase(),id};
         insist(photoTypes.includes(info.mime),'写真の形式を確認できません。');
         ctx.photoBudget--;photoCursor.set(cursor,id);photoCursor.set(ctx.sheetCursor,identity(t));
         await F.relay(ctx,t,info,blob);await ctx.rpc('registerPhoto',{...base(t),photoId:id,sha256,size:info.size,mime:info.mime});sent++;ctx.wait.photos++;
       }catch(e){ctx.validate();issue(label(t)+' ／ 写真 '+id+'　'+e.message);}
     }
   }
   return sent;
 }
 async function accept(ctx,t,event){
   const state=await prepare(ctx,t);insist(state,'会社PCで元図面を開いてください。');
   const digest=await F.fingerprint(C.canonical(event.body),ctx.validate);
   insist(event.record_key===event.body?.id&&digest===event.digest,'受信記録の照合に失敗しました。');
   await R.commit(t,(saved,meta)=>{
     const changed=R.combine(saved,event.body,event.prior);if(changed)R.renumber(saved,meta);return changed;
   },ctx);
   /* The record store flush has completed. A navigation, failed write or conflicting edit never acknowledges. */
   await ctx.rpc('ack',{...base(t),seq:event.seq,recordId:event.record_key,digest});
 }
 async function acceptPhoto(ctx,t,event){
   const state=await prepare(ctx,t);insist(state,'会社PCで元の図面を確認してください。');
   const info={kind:'photo',id:event.photo_key,sha256:event.sha256,size:event.byte_size,mime:event.mime};
   insist(photoTypes.includes(info.mime),'写真形式を確認できません。');
   const blob=await F.putOnce('photo:'+t.drawingId+':'+info.id,info,()=>F.relay(ctx,t,info),ctx.validate);
   await F.diskPhoto(t,info,blob,ctx.validate);root.sentlogSyncView?.photoReceived?.(t.drawingId);
   await ctx.rpc('ackPhoto',{...base(t),photoId:info.id,sha256:info.sha256,size:info.size,mime:info.mime});
 }
 async function collect(ctx,sheets,photos,issue){
   insist(ctx.pc,'指定した会社PCで受信してください。');
   const index=new Map(sheets.map(t=>[identity(t),t]));
   const cursor=JSON.stringify([ctx.owner,ctx.editorDevice,'incoming-photos']);
   let after=photos?(photoCursor.get(cursor)||0):0,received=0;
   for(;;){
     const page=await ctx.rpc(photos?'pendingPhotos':'pending',{after});if(!page.length){if(photos)photoCursor.delete(cursor);break;}
     for(const event of page){
       insist(Number.isSafeInteger(event.seq)&&event.seq>after,'受信順序を確認できません。');
       after=event.seq;
       const t=index.get(identity({projectId:event.project_id,drawingId:event.drawing_key}));
       try{
         insist(t&&t.projectKey===event.client_key,'配布した原図の登録を確認できません。');
         if(photos)await acceptPhoto(ctx,t,event);else await accept(ctx,t,event);
         received++;
       }catch(e){ctx.validate();issue((t?label(t):'図面')+'　'+e.message);}
     }
     if(photos){photoCursor.set(cursor,page.length===8?after:0);break;}
     if(page.length<8)break;
   }
   return received;
 }
 async function run(ctx,notify){
   const sheets=await catalog(ctx),issues=new Set(),issue=x=>{issues.add(x);notify?.(x);};
   let records=0,photos=0,matched=0;
   ctx.wait={records:0,photos:0};ctx.photoBudget=6;ctx.unsentPhotos=0;ctx.sheetCursor=JSON.stringify([ctx.owner,ctx.editorDevice,'outgoing-photos']);
   if(ctx.pc){
     records=await collect(ctx,sheets,false,issue);photos=await collect(ctx,sheets,true,issue);
   }else{
     // Finish the drawing record pass for all onboarded sheets before sending any photograph.
     for(const files of [false,true]){
       for(const t of files?rotated(sheets,photoCursor.get(ctx.sheetCursor),identity):sheets){
         const p=R.workspace().projects.find(p=>p.id===t.projectKey);
         if(!p?.drawings.some(d=>d.id===t.drawingId&&!d.deletedAt))continue;
         try{
           const state=await prepare(ctx,t);if(!state)continue;
           if(files)photos+=await sendPhotos(ctx,t,state,issue);else{matched++;records+=await sendRecords(ctx,t,state,issue);}
         }catch(e){ctx.validate();issue(label(t)+'　'+e.message);}
         finally{root.SentlogRecords.evictProject?.(t.projectKey);}
       }
     }
   }
   return {records,photos,issues:[...issues],sheets:sheets.length,matched,wait:ctx.wait,unsentPhotos:ctx.unsentPhotos};
 }
 const api={catalog,openSheet,publish,prepare,run,collect,sendRecords,sendPhotos};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogPcIntakeRound=api;
})(typeof window==='undefined'?globalThis:window);
