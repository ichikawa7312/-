/* A single entry gate selects the legacy or company-PC protocol before starting any receiver. */
const origin='https://wiulvaqixphuobdielyy.supabase.co';
const key='sb_publishable_4pCeFn-wPsEYzFLhCMCINw_VEUfxz0-';
const guard=window.SentlogSessionGuard.create({baseUrl:origin,apiKey:key,key:'sentlogCloudSessionV1'});
const R=window.SentlogPcIntakeRecords,round=window.SentlogPcIntakeRound,batch=window.SentlogPcIntakeBatch;
const deviceKey='sentlogCloudDeviceV1',pcKey='sentlogPcWebDeviceV1';
const insist=(ok,message)=>{if(!ok)throw Error(message);};
let legacyOwner='',verifiedAt=0,retired=false,checking=null,flight=null,lastStart=0,lastResult=null,dialog,trigger,summary,toolsBox;
let selectedRequests=0,liveProgress=null;
window.sentlogPcIntakeLocalEdits=()=>{const owner=guard.read()?.user?.id;return !!owner&&!legacyOwner&&localStorage.getItem('sentlogPcIntakeMode:'+owner)==='1';};
function status(message){if(summary)summary.textContent=message;}
async function request(path,options={},validate=()=>{}){
 const session=await guard.ensure();validate();
 const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),30000);
 try{
   let response,value;
   try{
     response=await fetch(origin+path,{...options,signal:ctl.signal,cache:'no-store',
       headers:{apikey:key,Authorization:'Bearer '+session.access_token,...options.headers}});
     value=await response.blob();
   }catch(e){
     validate();
     if(ctl.signal.aborted)throw Error('通信が30秒以内に完了しませんでした。');
     if(e instanceof TypeError)throw Error('クラウドに接続できませんでした。');
     throw e;
   }
   validate();return new Response(value.size?value:null,{status:response.status,headers:response.headers});
 }finally{clearTimeout(timer);}
}
async function json(path,body,validate){
 const r=await request(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},validate);
 const data=await r.json().catch(()=>null);insist(r.ok,data?.message||'通信を確認できません。');return data;
}
async function inspect(){return json('/rest/v1/rpc/sentlog_pc_intake_receiver_v1',{p_action:'inspect'});}
async function current(receiver){
 const session=await guard.ensure(),owner=session.user.id,savedPC=localStorage.getItem(pcKey);
 const loginGeneration=guard.loginGeneration||guard.generation,generation=loginGeneration();
 const alive=()=>{
   insist(loginGeneration()===generation&&guard.read()?.user?.id===owner,'ログイン情報が切り替わりました。「閉じる」から同期を開き直してください。');
   insist(localStorage.getItem(pcKey)===savedPC,'会社PCの登録が切り替わりました。「閉じる」から同期を開き直してください。');
   insist(!window.sentlogImporting,'取り込み処理が終わってから、もう一度操作してください。');
   return true;
 };
 const mobile=/iPhone|iPod|iPad/i.test(navigator.userAgent)||/Mac/i.test(navigator.platform)&&navigator.maxTouchPoints>1;
 const pc=!mobile&&receiver===savedPC;
 insist(pc||mobile,'このPCは現場記録の受取先に指定されていません。');
 const register=async()=>{
   alive();let id=localStorage.getItem(deviceKey);
   if(!id){
     const type=mobile?(/iPhone|iPod/i.test(navigator.userAgent)?'iphone':'ipad'):'browser';
     id=await json('/rest/v1/rpc/sentlog_register_device',{p_device_type:type,p_device_name:mobile?'現場 セントログ':'ブラウザ セントログ'},alive);
     insist(typeof id==='string'&&id,'登録端末を確認できません。');alive();localStorage.setItem(deviceKey,id);
   }
   const row=await json('/rest/v1/sentlog_devices?id=eq.'+encodeURIComponent(id)+'&select=id,owner_id,active',undefined,alive);
   insist(row?.length===1&&row[0].owner_id===owner&&row[0].active,'保存時の端末登録を確認できません。元の記録を保持しています。');return id;
 };
 const editorDevice=navigator.locks?.request?await navigator.locks.request('sentlog-device-registration:'+owner,register):await register();
 const validate=()=>{alive();insist(localStorage.getItem(deviceKey)===editorDevice,'端末登録が変わりました。');return true;};
 const actor=pc?receiver:editorDevice;
 const receiverKey=pc?localStorage.getItem('sentlogPcIntakeReceiptKey:'+owner+':'+receiver):null;
 if(pc)insist(receiverKey,'このブラウザの受取確認情報がありません。会社PCの登録を確認してください。');
 window.SentlogCollaborationDevice={id:editorDevice,name:pc?'会社PC':(/iPhone/i.test(navigator.userAgent)?'iPhone':'iPad')};
 return {owner,pc,editorDevice,validate,request:(path,opts)=>request(path,opts,validate),
   batch:(action,data)=>json('/rest/v1/rpc/sentlog_pc_batch_v1',{p_action:action,p_device_id:actor,p_data:pc?{...data,receiverKey}:data},validate),
   rpc:(action,data)=>json('/rest/v1/rpc/sentlog_pc_intake_v1',{p_action:action,p_device_id:actor,p_data:pc?{...data,receiverKey}:data},validate),
   async savedPdf(t){
     insist(pc,'指定した会社PCの原本を確認してください。');
     const rows=await json('/rest/v1/sentlog_assets?project_id=eq.'+encodeURIComponent(t.projectId)+'&owner_id=eq.'+owner+
       '&client_key=eq.'+encodeURIComponent('drawing:'+t.drawingId)+'&kind=eq.drawing&select=id,sha256,byte_size,mime_type,metadata',undefined,validate);
     const row=rows?.length===1&&rows[0];insist(row?.mime_type==='application/pdf'&&row.metadata?.drawing_id===t.drawingId,'会社PCで選んだ図面に対応するPDF原本が見つかりません。');
     const receipts=await json('/rest/v1/sentlog_pc_receipts?asset_id=eq.'+row.id+'&owner_id=eq.'+owner+'&pc_device_id=eq.'+receiver+'&select=pc_path,byte_size,sha256',undefined,validate);
     const receipt=receipts?.find(v=>v.byte_size===row.byte_size&&v.sha256===row.sha256);
     insist(receipt,'このPCで保存を確認した元PDFが見つかりません。');
     const file=await window.SentlogActiveMediaRestore.readOriginal(await window.SentlogPcIntakeFiles.folder(),receipt);validate();
     return window.SentlogPcIntakeFiles.putOnce('background:'+t.drawingId,{size:row.byte_size,sha256:row.sha256},()=>file,validate);
   },
   findProject:id=>json('/rest/v1/sentlog_projects?client_key=eq.'+encodeURIComponent(id)+'&owner_id=eq.'+encodeURIComponent(owner)+'&select=id,client_key,status',undefined,validate),
   createProject:async p=>{
     const r=await request('/rest/v1/sentlog_projects',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({owner_id:owner,client_key:p.id,name:p.name,status:'active'})},validate);
     insist(r.ok||r.status===409,'会社PCの案件を登録できません。');
   }
 };
}
function button(host,label,fn){
 const b=document.createElement('button');b.type='button';b.textContent=label;
 b.onclick=async()=>{if(b.disabled)return;b.disabled=true;try{await fn();}catch(e){status(e.message);}finally{b.disabled=false;}};
 host.append(b);return b;
}
function createPanel(){
 trigger=button(document.querySelector('header'),'同期',()=>{dialog.showModal();void render().catch(e=>status(e.message));});
 trigger.id='sentlogCloudStatus';trigger.dataset.sentlogPcIntakeStatus='1';trigger.setAttribute('aria-haspopup','dialog');
 trigger.setAttribute('aria-controls','sentlogCloudModal');
 dialog=document.createElement('dialog');dialog.id='sentlogCloudModal';dialog.style.cssText='width:min(490px,92vw);max-height:85vh;border:1px solid #bbc5d0;border-radius:12px;padding:18px;color:#1f2937';
 const heading=document.createElement('h2');heading.textContent='セントログ同期';dialog.append(heading);
 summary=document.createElement('p');summary.setAttribute('role','status');summary.style.whiteSpace='pre-line';
 toolsBox=document.createElement('section');toolsBox.style.cssText='display:grid;gap:8px';
 dialog.append(summary,toolsBox);button(dialog,'閉じる',()=>dialog.close()).id='sentlogCloudClose';document.body.append(dialog);
}
async function route(){
 const owner=guard.read()?.user?.id;if(!owner)return {kind:'login'};
 const modeKey='sentlogPcIntakeMode:'+owner;
 const localMode=()=>guard.read()?.user?.id===owner&&localStorage.getItem(modeKey)==='legacy'?
   {kind:'legacy',owner,verified:false}:{kind:'offline'};
 if(!navigator.onLine)return localMode();
 let check;
 try{check=await inspect();}catch(error){
   const cached=localMode();if(cached.kind==='legacy')return cached;throw error;
 }
 insist(owner===guard.read()?.user?.id,'利用者が変わりました。');
 insist(check&&typeof check.active==='boolean'&&(check.receiver===null||typeof check.receiver==='string'),'同期先の応答を確認できません。');
 localStorage.setItem(modeKey,check.receiver?'1':'legacy');
 if(check.receiver)return check.active?{kind:'intake',receiver:check.receiver}:{kind:'disabled'};
 return {kind:'legacy',owner,verified:true};
}
function loginForm(){
 const email=document.createElement('input');email.type='email';email.autocomplete='username';email.placeholder='メールアドレス';
 const password=document.createElement('input');password.type='password';password.autocomplete='current-password';password.placeholder='パスワード';
 toolsBox.append(email,password);
 const auth=async create=>{
   const r=await fetch(origin+(create?'/auth/v1/signup':'/auth/v1/token?grant_type=password'),{method:'POST',
    headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify({email:email.value.trim(),password:password.value})});
   const data=await r.json();insist(r.ok,data.msg||data.message||'ログインできません。');
   if(!data.access_token){status('確認メールを確認してください。');return;}
   guard.set({...data,expires_at:Math.floor(Date.now()/1000)+(data.expires_in||3600)});password.value='';await start(true);
 };
 button(toolsBox,'ログイン',()=>auth(false));button(toolsBox,'新規登録',()=>auth(true));
}
async function runBatch(ctx,resume=false){
 const go=()=>batch.sendAll(ctx,status,resume);
 const message=navigator.locks?.request?await navigator.locks.request('sentlog-device-batch:'+ctx.owner+':'+ctx.editorDevice,go):await go();
 if(message){
   lastResult={owner:ctx.owner,message};status(message);
   const report=toolsBox?.querySelector('details[open] [data-batch-report]');
   if(report)report.textContent=batch.lastReport(ctx);
 }
 return message;
}
async function reviewList(ctx,box){
 const result=await batch.inbox(ctx,false);ctx.validate();box.replaceChildren();
 if(result.errors.length){const text=document.createElement('p');text.textContent=result.errors.join('／');box.append(text);}
 if(!result.waiting.length)return;
 const heading=document.createElement('h3');heading.textContent='PCに追加する案件・図面';box.append(heading);
 const seen=new Set(),choices=[];
 for(const item of result.waiting){
   const key=JSON.stringify([item.project_key,item.drawing_key]);if(seen.has(key))continue;seen.add(key);
   const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';
   label.style.display='block';label.append(input,document.createTextNode(item.project_name+' ／ '+(item.drawing_name||'図面のない案件')));
   box.append(label);choices.push({input,item});
 }
 button(box,'すべて選択',()=>{for(const c of choices)c.input.checked=true;});
 button(box,'選んだ案件・図面を追加',async()=>{
   ctx.validate();
   const chosen=choices.filter(c=>c.input.checked);insist(chosen.length,'追加する案件・図面を選んでください。');
   selectedRequests++;
   const show=message=>{liveProgress={owner:ctx.owner,message};status(message);};
   try{
     show('選んだ図面 '+chosen.length+'件を受け付けました。'+(flight?'現在の保存が終わると追加を開始します。':''));
     await exclusive(async()=>{
       ctx.validate();const errors=[];let count=0;
       for(const [index,{item}] of chosen.entries()){
         const name=[item.project_name,item.drawing_name].filter(Boolean).join(' ／ ');
         const report=stage=>show('選んだ図面 '+(index+1)+' ／ '+chosen.length+'　'+name+'　'+stage);
         try{if(await batch.accept(ctx,item,true,{progress:report}))count++;}
         catch(e){ctx.validate();errors.push(name+'　'+e.message);}
       }
       let message='会社PCに '+count+'件追加しました。'+(errors.length?'\n'+errors.join('\n'):'');
       status(message);
       try{await reviewList(ctx,box);}catch(e){ctx.validate();message+='\n追加候補一覧の更新　'+e.message;}
       lastResult={owner:ctx.owner,message};status(message);
     });
   }finally{selectedRequests--;if(!selectedRequests)liveProgress=null;}
 });
}
async function render(){
 toolsBox.replaceChildren();
 if(!guard.read()?.user?.id){status('ログインすると同期できます。');loginForm();return;}
 if(!navigator.onLine){status('オフラインです。端末に保存した書き込みは通信復帰後に送信します。');return;}
 const mode=await route();
 if(mode.kind==='legacy'){await legacy(mode.owner,mode.verified);return;}
 if(mode.kind!=='intake'){status('受取先の会社PC登録を確認してください。');return;}
 const ctx=await current(mode.receiver);status(liveProgress?.owner===ctx.owner?liveProgress.message:lastResult?.owner===ctx.owner?lastResult.message:(ctx.pc?'会社PCで現場端末から受信します。':'現場端末から会社PCへ送信します。'));
 const select=document.createElement('select'),review=document.createElement('section');
 if(!ctx.pc){
   button(toolsBox,'この端末の全案件を会社PCへ送信',()=>exclusive(()=>runBatch(ctx)));
   const details=document.createElement('details'),title=document.createElement('summary'),report=document.createElement('p');
   title.textContent='前回の一括送信結果';report.style.whiteSpace='pre-wrap';details.append(title,report);toolsBox.append(details);
   details.ontoggle=()=>{if(details.open)report.textContent=batch.lastReport(ctx)||'この端末の一括送信結果はまだありません。';};
   report.dataset.batchReport='1';
 }
 if(ctx.pc){
   for(const p of R.workspace().projects||[])for(const d of p.drawings||[]){
     if(p.deletedAt||d.deletedAt||d.sourceType!=='pdf'&&!/\.pdf$/i.test(d.fileName||''))continue;
     select.add(new Option(p.name+' ／ '+d.name,JSON.stringify([p.id,d.id])));
   }
   toolsBox.append(select);button(toolsBox,'この元PDFを現場端末用に登録',async()=>{
     insist(select.value,'会社PCに登録したPDFを選んでください。');
     await exclusive(async()=>{await round.publish(ctx,...JSON.parse(select.value));status('現場端末で選べる元PDFとして登録しました。');});
   });
 }else{
   const sheets=await round.catalog(ctx);
   for(const [i,t] of sheets.entries())select.add(new Option(t.projectName+' ／ '+t.sheet.name,String(i)));
   toolsBox.append(select);button(toolsBox,'選んだ元PDFをこの端末に保存',async()=>{
     insist(select.value!=='','会社PCで元PDFを登録してください。');
     await exclusive(async()=>{await round.openSheet(ctx,sheets[Number(select.value)]);status('元PDFを端末に保存しました。この図面の記録は会社PCに送信します。');});
   });
 }
 button(toolsBox,ctx.pc?'現場記録を受信':'この端末の記録を送信',async()=>{await start(true);if(ctx.pc)await reviewList(ctx,review);});
 if(ctx.pc){toolsBox.append(review);await reviewList(ctx,review);}
 button(toolsBox,'ログアウト',async()=>{guard.set(null);lastResult=null;await render();});
}
async function legacy(owner,verified){
 if(legacyOwner)return;
 legacyOwner=owner;verifiedAt=verified?Date.now():0;
 window.sentlogLegacyScopeAllowed=()=>!retired&&guard.read()?.user?.id===legacyOwner&&Date.now()-verifiedAt<120000;
 const recheck=async()=>{
   if(checking||retired||document.hidden||!navigator.onLine)return;
   checking=(async()=>{
     const mode=await route();
     if(mode.kind==='legacy'&&mode.owner===owner){
       const resume=!verifiedAt&&mode.verified;verifiedAt=mode.verified?Date.now():0;
       if(resume)void Promise.resolve(window.sentlogArchiveSync?.({force:true})).catch(()=>{});
       return;
     }
     if(mode.kind==='offline'){verifiedAt=0;return;}
     retired=true;
     const notice=document.createElement('p');notice.setAttribute('role','status');
     notice.textContent='同期先が変わりました。編集中の内容を保存してセントログを開き直してください。';
     document.querySelector('header')?.after(notice);
   })();
   try{await checking;}catch{verifiedAt=0;}finally{checking=null;}
 };
 guard.subscribe(()=>{void recheck();});
 window.addEventListener('focus',()=>{void recheck();});window.addEventListener('online',()=>{void recheck();});
 setInterval(()=>{void recheck();},60000);
 // Existing accounts retain their full editor and sync controls until they select a company PC.
 // A new receiver claim starts on the next launch, after the current editor has saved.
 trigger.removeAttribute('id');dialog.removeAttribute('id');dialog.querySelector('#sentlogCloudClose')?.removeAttribute('id');
 await import('./cloud-sync.js?v=20261205-merge-wait');
 await Promise.all([import('./pdf-recovery.js?v=20261127-pdf-save-failure-gate-211'),import('./peer-photo-recovery.js?v=20261129-iphone-sync-225'),import('./photo-recovery.js?v=20261129-iphone-sync-225')]);
 trigger.remove();dialog?.close();dialog?.remove();
}
async function exclusive(work){
 // A previous transfer may fail independently. Each queued command revalidates its own context.
 while(flight)await flight.catch(()=>{});
 const task=Promise.resolve().then(work);flight=task;
 try{return await task;}finally{if(flight===task)flight=null;}
}
async function start(manual=false){
 if(legacyOwner||!manual&&Date.now()-lastStart<30000)return;
 if(flight){if(manual)await flight;return;}
 lastStart=Date.now();
 await exclusive(async()=>{
   const mode=await route();
   if(mode.kind==='legacy')return legacy(mode.owner,mode.verified);
   if(mode.kind!=='intake'){lastResult=null;if(dialog.open)await render();return;}
   if(document.hidden||window.sentlogImporting)return;
   const ctx=await current(mode.receiver);
   const result=await round.run(ctx,msg=>status(msg));
   let message=(ctx.pc?'会社PCへ反映':'会社PCに向けて送信')+'　記録 '+result.records+'件、写真 '+result.photos+'件。'+
     (!result.sheets?'':!ctx.pc&&!result.matched?'　この端末には対象の元PDFがありません。':!ctx.pc?'　PCの受取確認待ち　記録 '+result.wait.records+'件、写真 '+result.wait.photos+'件。'+(result.unsentPhotos?'　次回送信する写真 '+result.unsentPhotos+'件。':''):'')+(result.issues.length?'\n確認待ち '+result.issues.length+'件\n'+result.issues.slice(0,4).join('\n'):'');
   if(ctx.pc){
     const progress=(name,count)=>{
       if(selectedRequests)return;
       const message='会社PCで受信中　'+name+'（この回で '+count+'件反映）';
       liveProgress={owner:ctx.owner,message};status(message);
     };
     let intake;
     try{intake=await batch.inbox(ctx,true,{progress,pause:()=>selectedRequests>0});}
     finally{if(!selectedRequests)liveProgress=null;}
     if(intake.paused)return;
     message+='　一括送信分 '+intake.received+'件反映、追加の確認待ち '+intake.waiting.length+'件。';
     if(intake.errors.length)message+='\n'+intake.errors.slice(0,5).join('\n');
   }else if(batch.savedJob(ctx)){message=await runBatch(ctx,true)||message;}
   lastResult={owner:ctx.owner,message};status(message);
 });
}
await window.sentlogAppReady;
createPanel();
const installedIdle=window.sentlogCloudIdle;
window.sentlogCloudIdle=async(...args)=>{await flight?.catch(()=>{});await installedIdle?.(...args);};
window.sentlogManagementSession=()=>guard.ensure();
const tick=()=>{void start().catch(e=>status(e.message));};
window.addEventListener('online',()=>{lastStart=0;tick();});document.addEventListener('visibilitychange',tick);
setInterval(tick,60000);tick();
