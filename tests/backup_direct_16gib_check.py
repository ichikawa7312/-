"""16 GiB+ same-document direct download, synthetic data only.
Desktop macOS WebKit, not native iOS; no live data or artifact upload.
"""
import json
import shutil
import sys
import tempfile
import threading
import zipfile
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, SEED, READONLY
from device_backup_ios_fallback_ui import NATIVE_LARGE, check_native_large, IOS_UA
from device_backup_stream_ui import opfs_entries
from tools.verify_device_backup import verify

COUNT=2049
GIB=1024**3
PAYLOAD=COUNT*8*1024*1024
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

def run():
    # The isolated profile and browser download each need at least the payload
    # size. Leave generous space for browser/OS working data; fail explicitly
    # before inserting any fixture if the hosted runner is too small.
    free=shutil.disk_usage(tempfile.gettempdir()).free
    print('Runner disk free bytes (not iOS capacity):',free,flush=True)
    assert free>=3*PAYLOAD+8*GIB,'CI runner disk insufficient for this experiment'
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw, tempfile.TemporaryDirectory() as profile:
            context=pw.webkit.launch_persistent_context(profile,headless=True,accept_downloads=True,user_agent=IOS_UA)
            try:
                page=context.new_page()
                page.add_init_script('window.showSaveFilePicker=undefined')
                page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
                page.evaluate(SEED)
                estimate=page.evaluate('async () => navigator.storage.estimate()')
                print('Synthetic browser storage estimate:',estimate,flush=True)
                assert estimate.get('quota',0)-estimate.get('usage',0)>PAYLOAD,'Browser fixture quota insufficient (before transfer)'
                print('Seeding 2049 synthetic originals',flush=True)
                page.evaluate(NATIVE_LARGE,COUNT)
                print('Fixture inserted; independent source hashing',flush=True)
                before=page.evaluate(READONLY)
                hashes=page.evaluate(SOURCE_HASHES)
                assert len(hashes)==COUNT
                opfs=opfs_entries(page)
                assert opfs is not None
                page_count=len(context.pages)
                assert page.locator('#direct-save').is_visible()
                print('Starting direct download',flush=True)
                with page.expect_download(timeout=120000) as result:
                    page.locator('#direct-save').click()
                path=result.value.path()
                print('Browser download completed bytes:',path.stat().st_size,flush=True)
                assert path.stat().st_size>PAYLOAD
                with zipfile.ZipFile(path) as archive:
                    assert any(x.header_offset>16*GIB for x in archive.infolist()),'No ZIP64 offset beyond 16 GiB'
                report=verify(path)
                assert report['valid_internal_checksums'] and not report['safe_to_reset_device']
                assert report['binaryFiles']>=COUNT+4
                check_native_large(path,COUNT)
                page.locator('#status').filter(has_text='ブラウザーへ送信しました').wait_for(timeout=30000)
                assert page.evaluate(READONLY)==before
                assert page.evaluate(SOURCE_HASHES)==hashes
                assert opfs_entries(page)==opfs
                assert len(context.pages)==page_count
                assert page.locator('#download').is_hidden()
                print(json.dumps({'archiveBytes':path.stat().st_size,'originalHashesUnchanged':COUNT,
                    'independentZipCheck':True,'opfsUnchanged':True,'sameDocument':True,
                    'sourceSnapshotComplete':False,'physicalIOS':False}),flush=True)
            finally:
                context.close()
    finally:
        server.shutdown()
        server.server_close()

if __name__=='__main__':
    assert sys.platform=='darwin'
    run()
