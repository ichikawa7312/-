(function(){
'use strict';
const result=document.getElementById('result'),button=document.getElementById('run');
const output=s=>{result.textContent+=s+'\n';};
const error=e=>String(e?.name||'Error')+': '+String(e?.message||e).slice(0,180);
const mib=n=>Number.isFinite(n)?(n/1048576).toFixed(1)+' MiB':'不明';
async function deadline(p,ms){
 let timer;
 try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('応答がありません（'+ms/1000+'秒）')),ms);})]);}
 finally{clearTimeout(timer);}
}
function openExisting(name){
 return new Promise((resolve,reject)=>{
  let done=false,req;
  function fail(e){if(!done){done=true;reject(e);}}
  try{
   req=indexedDB.open(name);
   req.onupgradeneeded=()=>{try{req.transaction.abort();}catch{}fail(Error('DBの新規作成は許可しません'));};
   req.onerror=()=>fail(req.error||Error('DB接続失敗'));
   req.onblocked=()=>fail(Error('他の画面がDBを使用しています'));
   req.onsuccess=()=>{const db=req.result;if(done){db.close();return;}done=true;resolve(db);};
  }catch(e){fail(e);}
 });
}
function count(db,store){
 return new Promise((resolve,reject)=>{
  let done=false,tx;
  function fail(e){if(!done){done=true;reject(e);}}
  try{
   tx=db.transaction(store,'readonly');
   const req=tx.objectStore(store).count();
   req.onsuccess=()=>{if(!done){done=true;resolve(req.result);}};
   req.onerror=()=>fail(req.error||Error('カウント失敗'));
   tx.onabort=()=>fail(tx.error||Error('トランザクション中断'));
  }catch(e){fail(e);}
 });
}
async function run(){
 button.disabled=true;result.textContent='';
 try{
  output('【読み取り専用】DBの構造・件数を診断します（原本変更なし）');
  const estimate=await navigator.storage?.estimate?.().catch(e=>{output('容量推定失敗 '+error(e));return null;});
  if(estimate)output('ブラウザー推定: 使用 '+mib(estimate.usage)+'／上限 '+mib(estimate.quota)+' ※端末の空き容量ではありません');
  if(typeof indexedDB.databases!=='function'){output('安全のため停止: DB一覧API非対応');return;}
  const listing=await deadline(indexedDB.databases(),15000);
  const names=[...new Set(listing.map(x=>x.name).filter(x=>typeof x==='string' && /^(sentlog|surveyFieldNote)/.test(x)))];
  output('確認対象DB: '+names.length+'個');
  if(!names.length)output('対象DBなし: ホーム画面のセントログ経由で開いたか確認してください');
  for(const name of names){
   let db=null;
   try{
    db=await deadline(openExisting(name),15000);
    db.addEventListener('close',()=>output(name+'：予期しない接続切断'));
    db.addEventListener('versionchange',()=>{output(name+'：構造変更要求で接続終了');db.close();});
    const stores=Array.from(db.objectStoreNames);
    output(name+'：DB接続成功（version '+db.version+'）／領域 '+stores.length+'個');
    for(const store of stores){
     try{output('  '+store+'：'+await deadline(count(db,store),15000)+'件');}
     catch(e){output('  '+store+'：読取エラー '+error(e));}
    }
   }catch(e){output(name+'：接続エラー '+error(e));}
   finally{try{db?.close();}catch{}}
  }
  output('診断終了（原本は変更していません）');
 }catch(e){output('診断停止 '+error(e));}
 finally{button.disabled=false;}
}
button.addEventListener('click',run);
})();