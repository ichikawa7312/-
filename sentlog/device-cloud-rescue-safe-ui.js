(function(){
'use strict';
const api=globalThis.SentlogCloudRescue,guard=api.guardSession();
const el=id=>document.getElementById(id);
const pc=typeof showDirectoryPicker==='function';
let active=null,archives=[],verified=null,listedOwner=null;
function status(message){el('status').textContent=message;}
function selected(){return archives.find(a=>a.id===el('archives').value);}
function render(){
 const busy=!!active;
 el('send').disabled=busy;el('device').disabled=busy;el('list').disabled=busy;
 el('save').disabled=busy;el('archives').disabled=busy;
 el('clean').hidden=!verified&&!selected()?.cleaning;el('clean').disabled=busy;
 el('clean').textContent=selected()?.cleaning?'中断したクラウド整理を完了':'照合済みZIPのクラウド中継分を整理';
 el('save').hidden=!selected()||!!selected().cleaning;
 el('stop').hidden=!busy||active?.cleaning;
 el('receive').hidden=!pc;
}
function clearList(){
 listedOwner=null;archives=[];verified=null;el('archives').replaceChildren();
 for(const id of ['choose-label','archives','save'])el(id).hidden=true;
 render();
}
guard.subscribe((_event,session)=>{
 if((listedOwner&&listedOwner!==session?.user?.id)||(active&&active.owner!==session?.user?.id)){
  active?.controller.abort();clearList();status('アカウントが変わりました。同じアカウントで一覧を開いてください。');
 }
});
async function operate(fn,cleaning=false){
 if(active)return;
 const owner=guard.read()?.user?.id;
 const controller=new AbortController();active={controller,owner,cleaning};render();
 try{await fn(api.storage(guard,owner,controller.signal,status),owner,controller.signal);}
 catch(error){status(error.name==='AbortError'?'中断しました。元データは保持されています。':String(error.message||error));}
 finally{controller.abort();active=null;render();}
}
function defaultName(){
 const ua=navigator.userAgent||'';
 return /iPad/.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1)?'iPad':/iPhone/.test(ua)?'iPhone':'PC';
}
el('device').value=defaultName();
el('send').onclick=()=>operate(async(store,owner,signal)=>{
 const key='deviceRescuePendingV1:'+owner;
 async function acquire(){
  let run=JSON.parse(localStorage.getItem(key)||'null');
  if(!run){
   run={id:crypto.randomUUID(),label:el('device').value.trim()||defaultName(),started:new Date().toISOString()};
   localStorage.setItem(key,JSON.stringify(run));
  }
  el('device').value=run.label;
  status('退避を準備中。以前の送信を確認しています。');
  const catalog=await store.list('ready');
  let archive;
  if(catalog.some(row=>row.name===run.id+'.json'))archive=await api.ready(store,run.id);
  else archive=await api.send(store,run,signal,status);
  store.scope();localStorage.removeItem(key);
  status(run.label+' のクラウド退避が完了しました（'+api.mib(archive.bytes)+' MiB）。会社PCで「受け取れるバックアップを表示」を押してください。');
 }
 if(!navigator.locks)throw Error('このブラウザーでは同時書き出しを防止できません。普段のセントログを対応OSで開いてください。');
 await navigator.locks.request('sentlog-device-rescue:'+owner,{ifAvailable:true},lock=>{
  if(!lock)throw Error('別の画面で退避中です。');return acquire();
 });
});
el('list').onclick=()=>operate(async(store,owner)=>{
 clearList();status('退避済みの端末を確認中…');
 archives=await api.catalog(store);listedOwner=owner;
 for(const archive of archives){
  const option=document.createElement('option');option.value=archive.id;
  option.textContent=(archive.cleaning?'整理中　':'')+archive.label+'　'+new Date(archive.started).toLocaleString('ja-JP')+'　'+api.mib(archive.bytes)+' MiB';
  el('archives').append(option);
 }
 for(const id of ['choose-label','archives','save'])el(id).hidden=!archives.length;
 status(archives.length?'保存する端末を選んでください。中断した場合は同じZIPを選ぶと保存済み部分を照合して再開します。':'このアカウントで送信が完了した端末はありません。');
});
el('archives').onchange=()=>{verified=null;render();};
el('save').onclick=()=>operate(async(store,owner)=>{
 const archive=archives.find(a=>a.id===el('archives').value);
 if(!archive||listedOwner!==owner)throw Error('退避一覧を読み直してください。');
 verified=null;render();
 // Select a folder, NOT an existing file with showSaveFilePicker.
 // That API can truncate an existing file before returning its handle.
 const folder=await showDirectoryPicker({mode:'readwrite',id:'sentlog-rescue-safe'});
 const name=archive.label.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,50);
 const filename='セントログ_'+name+'_'+archive.id+'.zip';
 let handle,wasPresent=true;
 try{handle=await folder.getFileHandle(filename,{create:false});}
 catch(error){
  if(error.name!=='NotFoundError')throw error;
  wasPresent=false;
  handle=await folder.getFileHandle(filename,{create:true});
 }
 const old=await handle.getFile();
 if(old.size>archive.bytes)throw Error('既存ZIPが退避の全容量を超えています。別のフォルダーを確認してください。');
 status((wasPresent?'既存ZIPを読み込み':'新しいZIPを作成')+'：'+filename+'（'+api.mib(old.size)+' MiB）\n保存済み部分を照合します。');
 if(!navigator.locks)throw Error('このブラウザーでは同時保存を防止できません。PC版Edgeをご利用ください。');
 await navigator.locks.request('sentlog-safe-receive:'+owner+':'+archive.id,{ifAvailable:true},async lock=>{
  if(!lock)throw Error('同じバックアップを別の画面で受信中です。');
  const result=await api.save(store,archive,handle,status);
  verified={archive,owner,handle};
  status('PCへの保存・全バイトの内容照合が完了しました。'+handle.name+'（'+api.mib(result.bytes)+' MiB／保存記録 '+result.records+' 件／バイナリ '+result.binaries+' 件）。復元は別途確認してください。');
 });
});
el('clean').onclick=()=>operate(async(store,owner)=>{
 const saved=verified;
 if(selected()?.cleaning&&listedOwner===owner){
  if(!confirm('以前に指示したクラウド中継分の整理を完了しますか？'))return;
  await api.clean(store,selected());clearList();status('中断していたクラウド整理が完了しました。');return;
 }
 if(!saved||saved.owner!==owner||saved.archive.id!==el('archives').value)throw Error('先にPCのZIPを照合してください。');
 if(!confirm('「'+saved.archive.label+'」のクラウド中継分を削除します。端末原本とPCのZIPは残ります。続けますか？'))return;
 // Recheck the file immediately before removing the cloud copy. Never
 // repair or rewrite a changed PC file as a side effect of cleanup.
 await api.verifySaved(store,saved.archive,saved.handle,status);
 await api.clean(store,saved.archive);clearList();status('照合済みZIPのクラウド中継分を整理しました。');
},true);
el('stop').onclick=()=>{active?.controller.abort();};
render();
})();
