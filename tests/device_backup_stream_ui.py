"""Prove one-click/one-ZIP download without OPFS staging or a 24 MiB total cap.
Synthetic IndexedDB only. No customer data, server upload or destructive actions.
"""
import json
import sys
import tempfile
import threading
from pathlib import Path
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tests'))
from device_backup_ui import Handler, SEED, READONLY, check_zip
sys.path.insert(0,str(ROOT))
from tools.verify_device_backup import verify

ADDLARGE = """async () => {
 const r=indexedDB.open('surveyFieldNoteDB');
 const db=await new Promise((resolve,reject)=>{
  r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
 });
 const size=27*1024*1024,bytes=new Uint8Array(size);
 for(let i=0;i<bytes.length;i+=1024)bytes[i]=(i/1024)%251;
 try{
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('files','readwrite');
   tx.objectStore('files').put(new Blob([bytes],{type:'image/jpeg'}),'photo:D1:LARGE');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
  });
 }finally{db.close();}
}"""

# Linux WebKit has no OPFS API in this runner. Preserve the actual native
# OPFS directory comparison on macOS, and test direct mode even without OPFS.
def opfs_entries(page):
 return page.evaluate("""async () => {
  if(typeof navigator.storage?.getDirectory !== 'function')return null;
  const root=await navigator.storage.getDirectory();
  const entries=[];
  for await(const [name] of root.entries())entries.push(name);
  return entries.sort();
 }""")

def run(engine, ios_direct=False, large_count=0):
 assert not large_count or (ios_direct and engine=='webkit')
 if large_count:
  from device_backup_ios_fallback_ui import NATIVE_LARGE, check_native_large
 server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
 threading.Thread(target=server.serve_forever,daemon=True).start()
 origin=f'http://127.0.0.1:{server.server_port}'
 try:
  with sync_playwright() as playwright:
   profile=tempfile.TemporaryDirectory() if engine=='webkit' else None
   browser=None
   if engine=='webkit':
    context=playwright.webkit.launch_persistent_context(
      user_data_dir=profile.name,headless=True,accept_downloads=True)
   else:
    browser=playwright.chromium.launch(headless=True)
    context=browser.new_context(accept_downloads=True)
   page=context.new_page()
   page.add_init_script('window.showSaveFilePicker=undefined')
   if ios_direct:
    # Exercise the Apple-mobile UI branch with the actual engine; not a physical iPhone.
    page.add_init_script("Object.defineProperty(navigator,'userAgent',{get:()=> 'iPhone Sentlog test'});")
   page.goto(origin+'/sentlog/device-backup.html')
   # Wait for isolated service worker to be installed before the first tap.
   if not ios_direct:
    page.wait_for_function("""async () => {
    try{
      const r=await navigator.serviceWorker?.getRegistration('./device-backup-download/');
      return r?.active?.state==='activated';
    }catch{return false;}
   }""",timeout=25000)
   features=page.evaluate("""() => ({sw:typeof navigator.serviceWorker,
       opfs:typeof navigator.storage?.getDirectory})""")
   print('Browser streaming features',engine,features,flush=True)
   page.evaluate(SEED)
   if large_count:
    page.evaluate(NATIVE_LARGE,large_count)
   else:
    page.evaluate(ADDLARGE)
   before=page.evaluate(READONLY)
   page.locator('#device').fill(engine+'-stream')
   if ios_direct:
    assert page.locator('#direct-save').is_visible()
    page_count=len(context.pages)
    # Forbid any app-created OPFS staging directory; read only before/after.
    opfs_before=opfs_entries(page)
    if sys.platform=='darwin' and engine=='webkit':
     assert opfs_before is not None, 'Native WebKit must expose OPFS for the staging check'
    if opfs_before is None:print('OPFS API unavailable; testing no-OPFS direct route',flush=True)
   with page.expect_download(timeout=110000) as download_info:
    page.locator('#direct-save' if ios_direct else '#start').click()
   download=download_info.value
   with tempfile.TemporaryDirectory() as temp:
    path=Path(temp)/'one-big-backup.zip'
    try:
     if large_count:
      # Read the actual downloaded file, avoiding an extra multi-GiB copy.
      path=download.path()
     else:
      download.save_as(path)
    except Exception as error:
     print('DOWNLOAD FAILURE:',download.failure(),flush=True)
     print('PAGE STATUS:',page.locator('#status').inner_text(),flush=True)
     print('PAGE DETAILS:',page.locator('#details').inner_text(),flush=True)
     print('DOWNLOAD INFO:',download.url,download.suggested_filename,flush=True)
     raise
    assert path.stat().st_size>24*1024*1024, path.stat().st_size
    archive_bytes=path.stat().st_size
    summary=verify(path)
    assert summary['binaryFiles']>=4
    assert summary['valid_internal_checksums']
    assert not summary['safe_to_reset_device']
    if large_count:
     assert archive_bytes>large_count*8*1024*1024
     assert summary['binaryFiles']>=large_count+4
     check_native_large(path,large_count)
    else:
     check_zip(path)
   page.wait_for_function("""() => document.querySelector('#status')?.textContent
          .includes('ブラウザーへ送信しました')""",timeout=20000)
   after=page.evaluate(READONLY)
   assert before==after,(before,after)
   assert page.locator('#download').is_hidden()
   if ios_direct:
    assert len(context.pages)==page_count, 'Direct mobile path opened another top-level page'
    opfs_after=opfs_entries(page)
    assert opfs_before==opfs_after,(opfs_before,opfs_after)
    if not large_count:
     # Reopen only a disposable test page with SW registration unavailable.
     # The explicitly selected direct mode must fail closed, never stage a ZIP.
     fault_page=context.new_page()
     fault_page.add_init_script("Object.defineProperty(navigator,'userAgent',{get:()=> 'iPhone Sentlog test'});navigator.serviceWorker.register=async()=>{throw Error('test registration failure')};")
     fault_page.goto(origin+'/sentlog/device-backup.html')
     fault_page.locator('#direct-save').click()
     fault_page.locator('#status').filter(has_text='作業用ZIPは作成していません').wait_for(timeout=30000)
     assert fault_page.locator('#download').is_hidden()
     assert fault_page.evaluate(READONLY)==before
     assert opfs_entries(fault_page)==opfs_before
     fault_page.close()
   context.close()
   if browser:browser.close()
   if profile:profile.cleanup()
   return {'engine':engine,'success':True,'archiveBytes':archive_bytes,'iosDirect':ios_direct}
 finally:
  server.shutdown();server.server_close()

if __name__=='__main__':
 engine=sys.argv[1] if len(sys.argv)>1 else 'chromium'
 assert engine in ('chromium','webkit')
 count=513 if '--zip64' in sys.argv else (128 if '--gib' in sys.argv else 0)
 print(json.dumps(run(engine,ios_direct='--ios-direct' in sys.argv,large_count=count),ensure_ascii=False))
