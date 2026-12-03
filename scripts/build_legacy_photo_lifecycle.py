"""Final legacy-photo receive lifecycle protection; static build only."""
from pathlib import Path
import re
import subprocess

ROOT=Path(__file__).resolve().parents[1]
photo='sentlog/photo-recovery.js'
PENDING={}
def read(path):
    return PENDING.get(path,(ROOT/path).read_text(encoding='utf-8'))
def replace(path,old,new,expected=1):
    value=read(path)
    if value.count(old)!=expected:
        raise RuntimeError(f'Legacy photo lifecycle boundary {path}: {old[:100]!r}')
    PENDING[path]=value.replace(old,new)

# Legacy receiver: keep the cycle fenced across offline / pagehide / background.
# WebKit has emitted Blob access errors during final offline reload in heavy CI.
# Abort the local byte read rather than allowing later checks/ACKs to continue.
replace(photo, " async function digest(file){\n  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))].map(b=>b.toString(16).padStart(2,'0')).join('');\n }", """ let photoReceiveLifecycle=new AbortController(),photoPageActive=true;
 function photoReceiveInterrupted(){
  return Object.assign(Error('画面または通信状態が変わったため写真の確認を中止しました。保存済みのファイルは保持しています。'),{code:'FILE_RECEIVE_SCOPE_CHANGED'});
 }
 function interruptPhotoReceive(){
  photoReceiveLifecycle.abort();photoReceiveLifecycle=new AbortController();
 }
 // FileReader supports explicit cancellation; Blob.arrayBuffer does not.
 // Keep the unguarded PC sender on its original digest path.
 function readPhotoBytes(file,signal){
  if(typeof FileReader!=='function')return file.arrayBuffer();
  return new Promise((resolve,reject)=>{
   const reader=new FileReader();let settled=false;
   const finish=(error,bytes)=>{
    if(settled)return;settled=true;
    signal.removeEventListener('abort',cancel);
    reader.onload=reader.onerror=reader.onabort=null;
    if(error)reject(error);else resolve(bytes);
   };
   const cancel=()=>{
    finish(photoReceiveInterrupted());
    try{if(reader.readyState===1)reader.abort();}catch{}
   };
   reader.onload=()=>finish(null,reader.result);
   reader.onerror=()=>finish(reader.error||Error('写真の読み取りに失敗しました。'));
   reader.onabort=()=>finish(photoReceiveInterrupted());
   signal.addEventListener('abort',cancel,{once:true});
   if(signal.aborted){cancel();return;}
   try{reader.readAsArrayBuffer(file);}catch(error){finish(error);}
  });
 }
 async function digest(file,validate){
  validate?.();
  const bytes=validate?await readPhotoBytes(file,validate.signal):await file.arrayBuffer();
  validate?.();
  const result=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  validate?.();return result;
 }""")
replace(photo, " async function matches(blob,asset){\n  return blob instanceof Blob&&blob.size===Number(asset.byte_size)\n   &&(await digest(blob))===String(asset.sha256).toLowerCase();\n }", """ async function matches(blob,asset,validate){
  validate?.();
  return blob instanceof Blob&&blob.size===Number(asset.byte_size)
   &&(await digest(blob,validate))===String(asset.sha256).toLowerCase();
 }""")
replace(photo, " async function localPhoto(key){", " async function localPhoto(key,asset,validate){\n  validate();")
replace(photo, "  try{return await new Promise((resolve,reject)=>{\n   const q=connection.transaction('files','readonly').objectStore('files').get(key);\n   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);\n  });}finally{connection.close();}", """  try{
   validate();
   const blob=await new Promise((resolve,reject)=>{
    const q=connection.transaction('files','readonly').objectStore('files').get(key);
    q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
   });
   validate();
   // Keep the IDB connection open until the read and hash finish. An unreadable
   // Blob is an error, never a missing photo or permission to overwrite it.
   const same=await matches(blob,asset,validate);validate();
   return {same,present:blob instanceof Blob&&blob.size>0};
  }finally{connection.close();}""")
replace(photo, " async function downloaded(asset){", " async function downloaded(asset,validate){\n  validate();")
replace(photo, "  const s=session(),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);\n  try{", """  const s=session(),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),120000);
  const cancel=()=>controller.abort();
  validate.signal.addEventListener('abort',cancel,{once:true});
  try{
   validate();""")
replace(photo, "   const blob=await r.blob();if(!await matches(blob,asset))throw Error('写真の内容照合に失敗しました。');\n   return blob;\n  }finally{clearTimeout(timer);}", """   validate();const blob=await r.blob();validate();
   if(!await matches(blob,asset,validate))throw Error('写真の内容照合に失敗しました。');
   return blob;
  }finally{validate.signal.removeEventListener('abort',cancel);clearTimeout(timer);}""")
replace(photo, " async function acknowledgePhoto(a,id,force=false){", " async function acknowledgePhoto(a,id,force=false,validate=captureLegacyPhotoReceiveScope(id)){")
replace(photo, "  const validate=captureLegacyPhotoReceiveScope(id);\n  const result=await window.SentlogSyncTraffic.ack", "  validate();\n  const result=await window.SentlogSyncTraffic.ack")
replace(photo, "  const validate=()=>{legacyPhotoStorageCheck();scope();};\n  validate();return validate;", """  const signal=photoReceiveLifecycle.signal;
  const validate=()=>{
   if(signal.aborted||!photoPageActive||!navigator.onLine||document.hidden)throw photoReceiveInterrupted();
   legacyPhotoStorageCheck();scope();
  };
  validate.signal=signal;validate();return validate;""")
replace(photo, "    const local=await localPhoto(key);\n    validate();const same=await matches(local,a);validate();", "    const {same,present}=await localPhoto(key,a,validate);validate();")
replace(photo, "if(a.status!=='storage_deleted')await acknowledgePhoto(a,id);", "if(a.status!=='storage_deleted')await acknowledgePhoto(a,id,false,validate);")
replace(photo, "if(local instanceof Blob&&local.size>0)throw Error('内容が異なる写真があります。上書きせず停止しました。');", "if(present)throw Error('内容が異なる写真があります。上書きせず停止しました。');")
replace(photo, "const blob=await downloaded(a);", "const blob=await downloaded(a,validate);")
replace(photo, "if(!await matches(await localPhoto(key),a))throw Error('端末内の写真照合に失敗しました。');", "if(!(await localPhoto(key,a,validate)).same)throw Error('端末内の写真照合に失敗しました。');")
replace(photo, "await acknowledgePhoto(a,id,true);", "await acknowledgePhoto(a,id,true,validate);")
replace(photo, "const requests=await pendingRequestsPromise,requestKey=a.id+':'+String(a.sha256).toLowerCase();", "const requests=await pendingRequestsPromise,requestKey=a.id+':'+String(a.sha256).toLowerCase();\n      validate();")
replace(photo, "  if(busy||!navigator.onLine||document.hidden||window.sentlogImporting||(!IS_PC&&!window.SentlogRecords?.ready))return;", "  if(busy||!navigator.onLine||document.hidden||window.sentlogImporting||(!IS_PC&&(!photoPageActive||!window.SentlogRecords?.ready)))return;")
replace(photo, " window.addEventListener('online',run);\n document.addEventListener('visibilitychange',()=>{if(!document.hidden)run();});", """ window.addEventListener('online',run);
 if(!IS_PC){
  window.addEventListener('offline',interruptPhotoReceive);
  window.addEventListener('pagehide',()=>{photoPageActive=false;interruptPhotoReceive();});
  window.addEventListener('pageshow',()=>{photoPageActive=true;});
 }
 document.addEventListener('visibilitychange',()=>{
  if(document.hidden){if(!IS_PC)interruptPhotoReceive();}
  else run();
 });""")

old_url='photo-recovery.js?v=20261129-iphone-sync-225'
new_url='photo-recovery.js?v=20261130-legacy-photo-lifecycle-234'
for path,count in [('sentlog/index.html',2),('sentlog-pc/index.html',1)]:
    value=read(path)
    value,n=re.subn(r'(?<!peer-)'+re.escape(old_url),new_url,value)
    if n!=count:raise RuntimeError(f'Legacy photo resource identity {path}: {n}/{count}')
    PENDING[path]=value
replace('sentlog/sw.js','sentlog-pwa-v275','sentlog-pwa-v277')
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.cjs','.py'):continue
    name=str(path.relative_to(ROOT));old=read(name)
    value=re.sub(r'(?<!peer-)'+re.escape(old_url),new_url,old)
    value=value.replace('sentlog-pwa-v275','sentlog-pwa-v277')
    if value!=old:PENDING[name]=value
for path,value in PENDING.items():
    (ROOT/path).write_text(value,encoding='utf-8')
subprocess.run(['node','--check',photo],cwd=ROOT,check=True)
subprocess.run(['node','tests/legacy_photo_lifecycle.test.cjs'],cwd=ROOT,check=True)
# Recheck the read-only diagnostics against the FINAL cache identity, not only v275.
subprocess.run(['node','tests/device_scope_diagnostics.test.cjs'],cwd=ROOT,check=True)
print('PASS final legacy photo lifecycle: cancellable reads, same-cycle ACK fence, versioned static resources')
