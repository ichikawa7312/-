"""Reproduce the iPhone/iPad streaming timeout in a synthetic iOS browser context.
No real device or customer data. One ZIP only; check original IndexedDB is unchanged.
This tests the transport selection in WebKit/Chromium, NOT native iOS download UX.
"""
import json
import hashlib
import zipfile
import sys
import tempfile
import threading
from pathlib import Path
from http.server import ThreadingHTTPServer

from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, SEED, READONLY, check_zip
from device_backup_stream_ui import ADDLARGE

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.verify_device_backup import verify

IOS_UA = (
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) '
    'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 '
    'Mobile/15E148 Safari/604.1'
)


# 128 independently keyed 8 MiB originals = 1 GiB, without a 1 GiB JS array.
NATIVE_LARGE = """async () => {
 const r=indexedDB.open('surveyFieldNoteDB');
 const db=await new Promise((resolve,reject)=>{
  r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
 });
 try{
  for(let i=0;i<128;i++){
   const bytes=new Uint8Array(8*1024*1024);
   bytes[0]=i;
   await new Promise((resolve,reject)=>{
    const tx=db.transaction('files','readwrite');
    tx.objectStore('files').put(new Blob([bytes],{type:'image/jpeg'}),
      'photo:D1:NATIVE-'+String(i).padStart(3,'0'));
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
   });
  }
 }finally{db.close();}
}"""


def check_native_large(archive):
    expected=set()
    zeros=bytes(8*1024*1024-1)
    for i in range(128):
        h=hashlib.sha256(bytes([i]))
        h.update(zeros)
        expected.add(h.hexdigest())
    with zipfile.ZipFile(archive) as zf:
        actual=set()
        for name in zf.namelist():
            if not (name.startswith('databases/') and name.endswith('.json')):
                continue
            row=json.loads(zf.read(name))
            # Compare the actual source fixture hash multiset, not just the
            # archive's own manifest. Existing small fixtures have other sizes.
            def walk(node):
                if isinstance(node,dict):
                    if node.get('tag') in ('blob','file','binary'):
                        data=node['data']
                        if data['size']==8*1024*1024:
                            actual.add(data['sha256'])
                    for value in node.values(): walk(value)
                elif isinstance(node,list):
                    for value in node: walk(value)
            walk(row)
        assert actual==expected, (len(actual),len(expected))


def run(engine, native_large=False):
    server=ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw:
            profile=tempfile.TemporaryDirectory() if engine=='webkit' else None
            browser=None
            if engine=='webkit':
                context=pw.webkit.launch_persistent_context(
                    profile.name,headless=True,accept_downloads=True,user_agent=IOS_UA)
            else:
                browser=pw.chromium.launch(headless=True)
                context=browser.new_context(accept_downloads=True,user_agent=IOS_UA)
            try:
                page=context.new_page()
                # Emulate the lack of desktop SaveFilePicker on actual iOS.
                page.add_init_script('window.showSaveFilePicker=undefined')
                page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
                page.evaluate(SEED)
                if native_large:
                    page.evaluate(NATIVE_LARGE)
                elif engine=='chromium':
                    # Prove that the new iOS path is not subject to the stream's 24 MiB cap.
                    page.evaluate(ADDLARGE)
                before=page.evaluate(READONLY)
                assert 'iPhone' in page.evaluate('navigator.userAgent')
                page.locator('#device').fill('iOS-synthetic')
                page.locator('#start').click()
                # A SW cross-window stream would never show this link. The
                # iOS OPFS/memory exporter must expose ONE ZIP in the same page.
                try:
                    page.locator('#download').wait_for(state='visible', timeout=600000 if native_large else 90000)
                except Exception as error:
                    raise AssertionError('iOS single ZIP not ready: '+page.locator('#status').inner_text()) from error
                assert 'ZIPの作成は完了しました' in page.locator('#status').inner_text()
                if native_large:
                    assert 'OPFS非対応' not in page.locator('#details').inner_text()
                    print('Native large OPFS:',page.locator('#details').inner_text(),flush=True)
                assert not page.locator('#status').inner_text().find('保存先が応答しません')>=0
                scopes=page.evaluate("""async () =>
                    (await navigator.serviceWorker.getRegistrations()).map(x=>x.scope)""")
                assert not any('/device-backup-download/' in x for x in scopes),scopes
                with page.expect_download(timeout=180000 if native_large else 40000) as download_info:
                    page.locator('#download').click()
                with tempfile.TemporaryDirectory() as td:
                    archive=Path(td)/'ios-single.zip'
                    download_info.value.save_as(archive)
                    if native_large:
                        assert archive.stat().st_size>1024**3
                        check_native_large(archive)
                    else:
                        check_zip(archive)
                    integrity=verify(archive)
                    if native_large:
                        assert integrity['binaryFiles']>=132
                        print('Native WebKit independent ZIP check:',integrity,flush=True)
                    assert integrity['valid_internal_checksums']
                    assert not integrity['safe_to_reset_device']
                    if engine=='chromium':
                        assert archive.stat().st_size>24*1024*1024,archive.stat().st_size
                assert page.evaluate(READONLY)==before, 'Source IndexedDB changed'
                if native_large:
                    page.once('dialog',lambda dialog:dialog.accept())
                    page.locator('#confirm').click()
                    page.locator('#status').filter(has_text='作業用ZIPを整理').wait_for(timeout=60000)
                    # Test-only probe, no deletion, in a disposable browser profile.
                    remaining=page.evaluate("""async () => {
                      const root=await navigator.storage.getDirectory();
                      const dir=await root.getDirectoryHandle('sentlog-device-backup-temp-v1');
                      const names=[];
                      for await(const [name] of dir.entries())names.push(name);
                      return names;
                    }""")
                    assert remaining==[],remaining
                    assert page.evaluate(READONLY)==before
                return {'engine':engine,'ios_transport':'local-staged-zip',
                        'integrity':'checked','originals':'unchanged'}
            finally:
                context.close()
                if browser:browser.close()
                if profile:profile.cleanup()
    finally:
        server.shutdown()
        server.server_close()


if __name__=='__main__':
    engine=sys.argv[1] if len(sys.argv)>1 else 'chromium'
    assert engine in ('chromium','webkit')
    print(json.dumps(run(engine, '--native-large' in sys.argv),ensure_ascii=False))
