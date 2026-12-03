"""Exercise stop after real streamed data and a fresh single-ZIP retry.
Only synthetic local data; no production writes or reset. Not byte-offset resume.
"""
import json
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, SEED, READONLY
from device_backup_ios_fallback_ui import NATIVE_LARGE, check_native_large, IOS_UA
from device_backup_stream_ui import opfs_entries
from tools.verify_device_backup import verify

COUNT=32
# Hash the actual persisted fixture files independently before and after.
SOURCE_HASHES="""async () => {
 const db=await new Promise((resolve,reject)=>{
  const r=indexedDB.open('surveyFieldNoteDB');
  r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
 });
 const request=r=>new Promise((resolve,reject)=>{
  r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
 });
 try{
  const keys=(await request(db.transaction('files','readonly').objectStore('files').getAllKeys()))
    .filter(k=>typeof k==='string'&&k.startsWith('photo:D1:NATIVE-')).sort();
  const hashes=[];
  for(const key of keys){
   const blob=await request(db.transaction('files','readonly').objectStore('files').get(key));
   const digest=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
   hashes.push([key,Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('')]);
  }
  return hashes;
 }finally{db.close();}
}"""
STOP_ON_PROGRESS="""() => {
 const Native=Worker;
 window.testStopAt=null;
 window.testStopEnabled=true;
 window.Worker=new Proxy(Native,{construct(target,args){
  const w=Reflect.construct(target,args);
  if(String(args[0]).includes('device-backup-worker.js')){
   w.addEventListener('message',event=>{
    const m=event.data;
    if(window.testStopEnabled&&m.type==='progress'&&m.stage==='保存中'&&m.bytes>0){
     window.testStopEnabled=false;
     window.testStopAt={records:m.records,bytes:m.bytes};
     document.querySelector('#stop').click();
    }
   });
  }
  return w;
 }});
}"""

def run(engine):
 server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
 threading.Thread(target=server.serve_forever,daemon=True).start()
 try:
  with sync_playwright() as pw, tempfile.TemporaryDirectory() as profile:
   browser=None
   if engine=='webkit':
    context=pw.webkit.launch_persistent_context(profile,headless=True,accept_downloads=True,user_agent=IOS_UA)
   else:
    browser=pw.chromium.launch(headless=True)
    context=browser.new_context(accept_downloads=True,user_agent=IOS_UA)
   try:
    page=context.new_page()
    page.add_init_script('window.showSaveFilePicker=undefined')
    page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
    page.evaluate(SEED)
    page.evaluate(NATIVE_LARGE,COUNT)
    before=page.evaluate(READONLY)
    hashes=page.evaluate(SOURCE_HASHES)
    assert len(hashes)==COUNT
    opfs=opfs_entries(page)
    if sys.platform=='darwin':assert opfs is not None
    page.evaluate(STOP_ON_PROGRESS)
    with page.expect_download(timeout=90000) as interrupted:
     page.locator('#direct-save').click()
    page.locator('#status').filter(has_text='ZIP作成を完了できませんでした').wait_for(timeout=90000)
    stop_at=page.evaluate('window.testStopAt')
    assert stop_at and stop_at['bytes']>0,stop_at
    assert interrupted.value.failure() is not None, 'Interrupted browser download reported success'
    assert page.locator('#confirm').is_hidden()
    assert page.locator('#download').is_hidden()
    assert page.locator('#direct-save').is_enabled()
    assert page.evaluate(READONLY)==before
    assert page.evaluate(SOURCE_HASHES)==hashes
    assert opfs_entries(page)==opfs
    print('Interrupted after streamed bytes:',stop_at,flush=True)
    with page.expect_download(timeout=90000) as retry:
     page.locator('#direct-save').click()
    path=retry.value.path()
    report=verify(path)
    assert report['valid_internal_checksums'] and not report['safe_to_reset_device']
    assert report['binaryFiles']>=COUNT+4
    check_native_large(path,COUNT)
    page.locator('#status').filter(has_text='ブラウザーへ送信しました').wait_for(timeout=30000)
    assert page.evaluate(READONLY)==before
    assert page.evaluate(SOURCE_HASHES)==hashes
    assert opfs_entries(page)==opfs
    print(json.dumps({'engine':engine,'stopAfterBytes':stop_at['bytes'],
      'retryArchiveBytes':path.stat().st_size,'originalHashesUnchanged':COUNT,
      'freshRetry':True,'byteOffsetResume':False,'opfsUnchanged':True}),flush=True)
   finally:
    context.close()
    if browser:browser.close()
 finally:
  server.shutdown();server.server_close()

if __name__=='__main__':
 run(sys.argv[1])
