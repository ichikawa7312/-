"""Synthetic browser validation of read-only OPFS temporary archive inventory.
Never accesses customer data, remote servers or actual phone storage.
"""
import json,sys,threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tests'))
from device_backup_ui import Handler

MOCK=r"""
(() => {
  let changes=0;
  const fail=()=>{changes++;throw new Error('MUTATION_FORBIDDEN');};
  const mk=(size)=>({
    kind:'directory',getFileHandle:async(name,opts)=>{
      if(opts?.create) return fail();
      if(name!=='snapshot.zip')throw new Error('UNEXPECTED_FILE');
      return {getFile:async()=>({size}),createWritable:fail};
    },removeEntry:fail
  });
  const root={
    getDirectoryHandle:async(name,opts)=>{
      if(opts?.create) return fail();
      if(name!=='sentlog-device-backup-temp-v1')throw new Error('WRONG_NAMESPACE');
      return {entries:async function*(){
        yield ['backup-12345678-1234-1234-1234-123456789abc',mk(16*1024**3)];
        yield ['not-a-backup-folder',mk(12*1024**3)];
      },removeEntry:fail};
    },removeEntry:fail
  };
  Object.defineProperty(navigator,'storage',{
    configurable:true,value:{
      estimate:async()=>({usage:20*1024**3,quota:24*1024**3}),
      getDirectory:async()=>root,
      delete:fail
    }
  });
  window.__tempAuditMutations=()=>changes;
})();
"""

def run(engine):
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw:
            browser=getattr(pw,engine).launch(headless=True)
            context=browser.new_context()
            try:
                page=context.new_page()
                page.add_init_script(MOCK)
                page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
                assert page.locator('#tempScan').is_visible()
                page.locator('#tempScan').click()
                page.wait_for_function("""() => document.querySelector('#tempResult').textContent.includes('16.00 GiB')""",timeout=15000)
                content=page.locator('#tempResult').inner_text()
                assert '1 件' in content,content
                assert '20.00 GiB' in content,content
                assert '元データ・作業用ZIPとも削除していません' in content,content
                assert page.evaluate('window.__tempAuditMutations()')==0
                assert page.locator('#tempAuditSection button').count()==1
                return {'engine':engine,'reportedGiB':16,'readOnly':True,'mutations':0}
            finally:
                context.close()
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

if __name__=='__main__':
    engine=sys.argv[1] if len(sys.argv)>1 else 'chromium'
    assert engine in ('chromium','webkit')
    print(json.dumps(run(engine),ensure_ascii=False))
