"""Verify that Settings opens the ZIP exporter within the SAME installed-app
scope and IndexedDB partition. Synthetic data only; never touches production."""
import json
import sys
import tempfile
import threading
from pathlib import Path
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tests'))
from device_backup_ui import Handler

SEED="""async () => {
 const request=indexedDB.open('surveyFieldNoteDB',1);
 const db=await new Promise((resolve,reject)=>{
  request.onupgradeneeded=()=>request.result.createObjectStore('files');
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error);
 });
 try{
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('files','readwrite');
   tx.objectStore('files').put('IN_APP_SAVED_RECORD_SENTINEL','test:inapp-scope');
   tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);
  });
 }finally{db.close();}
}"""
READ="""async () => {
 const request=indexedDB.open('surveyFieldNoteDB');
 const db=await new Promise((resolve,reject)=>{
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error);
 });
 try{
  return await new Promise((resolve,reject)=>{
   const tx=db.transaction('files','readonly');
   const r=tx.objectStore('files').get('test:inapp-scope');
   r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
  });
 }finally{db.close();}
}"""
DOM="""() => {
 const host=document.createElement('section');
 host.innerHTML='<div id="projectsView"><div class="manager-shell">'
  +'<div class="manager-subbar"><button id="exportBackupBtn">Legacy export</button>'
  +'<button id="importBackupBtn">Legacy import</button>'
  +'<input id="importBackupInput" type="file"></div>'
  +'<small class="sentlog-build">Sentlog</small></div></div>';
 document.body.appendChild(host);
}"""

def run(engine):
 manifest=json.loads((ROOT/'sentlog/manifest.webmanifest').read_text(encoding='utf-8'))
 assert manifest['scope']=='./' and manifest['display']=='standalone'
 sw=(ROOT/'sentlog/sw.js').read_text(encoding='utf-8')
 for item in ('device-backup.html','device-backup-ui.js','device-backup-core.js',
              'device-backup-worker.js','original-photo-zip.js','blob-sha256.js'):
  assert "'"+item+"'" in sw, 'Offline pre-cache missing '+item
 server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
 threading.Thread(target=server.serve_forever,daemon=True).start()
 origin=f'http://127.0.0.1:{server.server_port}'
 try:
  with sync_playwright() as pw:
   profile=tempfile.TemporaryDirectory() if engine=='webkit' else None
   browser=None
   if engine=='webkit':
    context=pw.webkit.launch_persistent_context(profile.name,headless=True)
   else:
    browser=pw.chromium.launch(headless=True)
    context=browser.new_context()
   page=context.new_page()
   page.goto(origin+'/sentlog/device-backup.html')
   page.evaluate(SEED)
   page.evaluate(DOM)
   page.add_script_tag(url=origin+'/sentlog/app-settings.js')
   page.locator('#sentlogSettingsBtn').click()
   page.locator('#sentlogBackupSection summary').click()
   link=page.locator('#sentlogDeviceOneZipLink')
   assert link.is_visible()
   assert link.get_attribute('target')=='_self'
   assert link.get_attribute('href')=='./device-backup.html'
   assert page.evaluate(READ)=='IN_APP_SAVED_RECORD_SENTINEL'
   with page.expect_navigation(wait_until='domcontentloaded'):
    link.click()
   assert page.url==origin+'/sentlog/device-backup.html'
   assert page.evaluate(READ)=='IN_APP_SAVED_RECORD_SENTINEL'
   assert page.locator('#start').is_visible()
   # Root offline worker pre-caches the export UI and scripts.
   page.evaluate("""async () => {
     await navigator.serviceWorker.register('./sw.js',{scope:'./'});
     await navigator.serviceWorker.ready;
   }""")
   context.set_offline(True)
   # Linux WebKit Playwright has an internal reload/navigation error when offline.
   # Validate the cached network responses without claiming an offline WebKit
   # top-level reload test that this runner cannot perform.
   if engine=='chromium':
    page.reload(wait_until='domcontentloaded',timeout=30000)
    assert page.locator('#start').is_visible()
    page.wait_for_function("() => !!window.SentlogDeviceBackupCore",timeout=8000)
   else:
    cached=page.evaluate("""async () => {
      const paths=['./device-backup.html','./device-backup-ui.js',
                   './device-backup-core.js','./device-backup-worker.js'];
      return Promise.all(paths.map(async path=>{
        try{const res=await fetch(path,{cache:'no-store'});return [path,res.ok];}
        catch(error){return [path,false,String(error)];}
      }));
    }""")
    assert all(item[1] for item in cached),cached
   assert page.evaluate(READ)=='IN_APP_SAVED_RECORD_SENTINEL'
   context.set_offline(False)
   context.close()
   if browser:browser.close()
   if profile:profile.cleanup()
   return {'engine':engine,'inAppSameScope':True,
           'offlineExporterUI':engine=='chromium',
           'offlineResourcesVerified':True,'originalRecordsUnchanged':True}
 finally:
  server.shutdown();server.server_close()

if __name__=='__main__':
 engine=sys.argv[1] if len(sys.argv)>1 else 'chromium'
 assert engine in ('chromium','webkit')
 print(json.dumps(run(engine),ensure_ascii=False))
