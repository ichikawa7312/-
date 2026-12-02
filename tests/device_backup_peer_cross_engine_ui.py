"""Cross-engine read-only peer backup on isolated browser profiles.

The receiver uses a synthetic OPFS file handle in Chromium; its adapter is
identical to the PC picker adapter. The source is Chromium or native macOS
WebKit. This is a real RTC connection on a single runner, NOT an iOS device,
physical USB drive or cross-device LAN test. No production app data is read.
"""
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import time
import zipfile
from http.server import ThreadingHTTPServer

from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, SEED, READONLY, verify

COUNT = 32
SIZE = 32 * 1024 * 1024
SEED_LARGE = r"""async ({count,size}) => {
 const db = await new Promise((resolve,reject)=>{
  const req=indexedDB.open('surveyFieldNoteDB');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try {
  for(let i=0;i<count;i++){
   let bytes=new Uint8Array(size);
   bytes[0]=i+1;bytes[size-1]=255-i;
   let blob=new Blob([bytes],{type:'image/jpeg'});bytes=null;
   await new Promise((resolve,reject)=>{
    const tx=db.transaction('files','readwrite');
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    tx.objectStore('files').put(blob,'photo:D1:GB-'+i);
   });blob=null;
  }
 }finally{db.close();}
}"""
FINGERPRINT = r"""async ({count,size}) => {
 const db=await new Promise((resolve,reject)=>{
  const req=indexedDB.open('surveyFieldNoteDB');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try {
  const result=[];
  for(let i=0;i<count;i++){
   const b=await new Promise((resolve,reject)=>{
    const req=db.transaction('files','readonly').objectStore('files').get('photo:D1:GB-'+i);
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
   });
   if(!(b instanceof Blob)||b.size!==size)throw Error('Missing synthetic source blob');
   const digest=await crypto.subtle.digest('SHA-256',await b.arrayBuffer());
   result.push(Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join(''));
  }
  return result;
 }finally{db.close();}
}"""
def expected_hashes():
    result=[]
    payload=bytearray(SIZE)
    for i in range(COUNT):
        payload[0]=i+1
        payload[-1]=255-i
        result.append(hashlib.sha256(payload).hexdigest())
    return result

def run(engine):
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    url=f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    try:
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as p:
            # Private/incognito Chromium contexts have a much smaller quota.
            # Use isolated, disk-backed profiles, as in installed desktop browsers.
            src=getattr(p,engine).launch_persistent_context(
                user_data_dir=str(Path(tmp)/('source-'+engine)),
                headless=True,accept_downloads=True)
            dst=p.chromium.launch_persistent_context(
                user_data_dir=str(Path(tmp)/'receiver-chromium'),
                headless=True,accept_downloads=True)
            try:
                source=src.pages[0] if src.pages else src.new_page()
                target=dst.pages[0] if dst.pages else dst.new_page()
                target.add_init_script("""window.showSaveFilePicker=async()=>{
                  const root=await navigator.storage.getDirectory();
                  const folder=await root.getDirectoryHandle('peer-gib-'+crypto.randomUUID(),{create:true});
                  const handle=await folder.getFileHandle('received.zip',{create:true});
                  window.testReceivedHandle=handle;return handle;
                };""")
                # Observe only connection states and candidate categories, not
                # SDP strings, fingerprints, addresses or any connection secrets.
                monitor="""() => {
                  window.rtcDiagnostic=[];
                  const Native=window.RTCPeerConnection;
                  window.RTCPeerConnection=new Proxy(Native,{construct(target,args){
                    const c=Reflect.construct(target,args);
                    const record=()=>{
                      window.rtcDiagnostic.push({connection:c.connectionState,
                        ice:c.iceConnectionState,gathering:c.iceGatheringState,
                        signaling:c.signalingState});
                    };
                    for(const name of ['connectionstatechange','iceconnectionstatechange',
                        'icegatheringstatechange','signalingstatechange'])c.addEventListener(name,record);
                    c.addEventListener('icecandidate',e=>{
                      const a=e.candidate;
                      if(a)window.rtcDiagnostic.push({candidate:a.type,protocol:a.protocol,
                        addressType:a.address?.endsWith('.local')?'mdns':
                        a.address?.includes(':')?'ipv6':a.address?'ipv4':'unknown'});
                    });
                    record();return c;
                  }});
                }"""
                source.add_init_script('('+monitor+')()')
                target.add_init_script('('+monitor+')()')
                source.goto(url)
                target.goto(url)
                for name,page in [('source',source),('receiver',target)]:
                    estimate=page.evaluate("async()=>await navigator.storage.estimate()")
                    print(json.dumps({'phase':'quota','side':name,'estimate':estimate}),flush=True)
                    assert isinstance(estimate.get('quota'),(int,float)) and isinstance(estimate.get('usage'),(int,float)), 'Synthetic runner did not report quota/usage'
                    assert estimate['quota']-estimate['usage']>COUNT*SIZE+128*1024*1024, 'Insufficient synthetic runner quota'
                source.evaluate(SEED)
                fixture={'count':COUNT,'size':SIZE}
                source.evaluate(SEED_LARGE,fixture)
                expected=expected_hashes()
                assert source.evaluate(FINGERPRINT,fixture)==expected
                before=source.evaluate(READONLY)
                print(json.dumps({'phase':'seeded','engine':engine,'payloadBytes':COUNT*SIZE}),flush=True)
                source.locator('#peer-send').click()
                source.wait_for_function("() => document.querySelector('#peer-local').value.length > 0",timeout=30000)
                assert source.locator('#start').is_disabled()
                target.locator('#peer-receive').click()
                target.locator('#peer-status').filter(has_text='送信端末の接続情報を貼り付け、適用してください').wait_for(timeout=15000)
                target.locator('#peer-remote').fill(source.locator('#peer-local').input_value())
                target.locator('#peer-apply').click()
                target.wait_for_function("() => document.querySelector('#peer-local').value.length > 0",timeout=30000)
                source.locator('#peer-remote').fill(target.locator('#peer-local').input_value())
                source.locator('#peer-apply').click()
                # A valid response must immediately enter the handshake or connected state.
                source.wait_for_function("() => /受理しました|PCとの接続ができました|元データは変更していません/.test(document.querySelector('#peer-status').textContent)",timeout=10000)
                source.wait_for_function("() => !document.querySelector('#start').disabled || document.querySelector('#peer-status').textContent.includes('元データは変更していません')",timeout=90000)
                assert source.locator('#start').is_enabled(),source.locator('#peer-status').inner_text()
                for name,page in [('source',source),('receiver',target)]:
                    print(json.dumps({'phase':'paired','side':name,'rtc':page.evaluate('window.rtcDiagnostic')}),flush=True)
                source.evaluate("""() => {
                  const Native=Worker;
                  window.Worker=new Proxy(Native,{construct(target,args){
                    const w=Reflect.construct(target,args),post=w.postMessage.bind(w);
                    w.postMessage=(m,t)=>{
                      if(m.type==='start'&&(!m.streamPort||m.saveHandle))
                        throw Error('Not using the stream-only sink');
                      return post(m,t);
                    };return w;
                  }});
                }""")
                started=time.monotonic()
                source.locator('#start').click()
                # Fail promptly on a reported transfer error; never retry
                # the action or substitute a different sink.
                source.wait_for_function("""() => {
                    const s=document.querySelector('#status').textContent;
                    return s.includes('PC側の単一ZIP書き込みと受信容量の照合が完了')||
                           s.includes('ZIP作成を完了できませんでした');
                }""",timeout=40*60*1000)
                elapsed=time.monotonic()-started
                status=source.locator('#status').inner_text()
                assert 'PC側の単一ZIP書き込みと受信容量の照合が完了' in status,status
                target.locator('#peer-status').filter(has_text='PC側の単一ZIP保存と容量照合を確認').wait_for(timeout=15000)
                assert source.locator('#download').is_hidden()
                assert source.evaluate(READONLY)==before
                assert source.evaluate(FINGERPRINT,fixture)==expected
                size=target.evaluate("""async()=>{
                  const file=await testReceivedHandle.getFile();
                  const a=document.createElement('a');a.id='peer-test-download';
                  a.href=URL.createObjectURL(file);a.download='received.zip';a.textContent='Test ZIP';
                  document.body.append(a);return file.size;
                }""")
                assert size>COUNT*SIZE
                print(json.dumps({'phase':'received','engine':engine,'archiveBytes':size,'transferSeconds':elapsed}),flush=True)
                with target.expect_download(timeout=60000) as info:
                    target.locator('#peer-test-download').click()
                archive=Path(tmp)/'received.zip'
                info.value.save_as(archive)
                assert archive.stat().st_size==size
                assert verify(archive)['valid_internal_checksums']
                hashes=[]
                with zipfile.ZipFile(archive) as z:
                    for item in z.infolist():
                        if item.file_size!=SIZE: continue
                        h=hashlib.sha256()
                        with z.open(item) as stream:
                            for block in iter(lambda:stream.read(2*1024*1024),b''):
                                h.update(block)
                        hashes.append(h.hexdigest())
                assert Counter(hashes)==Counter(expected)
                return {'status':'passed','engine':engine,'archiveBytes':size,
                        'payloadBytes':COUNT*SIZE,'sourceHashesVerified':COUNT,
                        'sourceUnchanged':True,'twoContexts':True,'simulatedPicker':True,
                        'streamOnly':True,'transferSeconds':round(elapsed,2)}
            except Exception:
                for name,page in [('source',source),('receiver',target)]:
                    try:
                        print(json.dumps({'phase':'failed','side':name,
                             'status':page.locator('#status').inner_text(timeout=2000),
                             'peerStatus':page.locator('#peer-status').inner_text(timeout=2000),
                             'rtc':page.evaluate('window.rtcDiagnostic')},ensure_ascii=False),flush=True)
                    except Exception:
                        pass
                raise
            finally:
                dst.close()
                src.close()
    finally:
        server.shutdown()
        server.server_close()

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--engine',choices=['chromium','webkit'],required=True)
    args=parser.parse_args()
    print(json.dumps(run(args.engine),ensure_ascii=False),flush=True)
