"""Real published sender to prototype receiver; isolated profiles, synthetic originals.
No production accounts, relay, browser security override, or production writes.
macOS WebKit here is not a physical iOS device; same runner is not a LAN test.
"""
import argparse
from collections import Counter
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import zipfile
from http.server import ThreadingHTTPServer
from playwright.async_api import async_playwright
from device_backup_ui import Handler, SEED, READONLY, verify
from test_native_backup_receiver import transport_state
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from sentlog_native_backup_receiver import Receiver,ZipDestination,decode_code,encode_code

SIZE=27*1024*1024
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
def expected_hashes(count,size):
    result=[]
    payload=bytearray(size)
    for i in range(count):
        payload[0]=i+1
        payload[-1]=255-i
        result.append(hashlib.sha256(payload).hexdigest())
    return result



async def run(engine,gib=False):
    count,size=(32,32*1024*1024) if gib else (1,SIZE)
    payload=count*size
    fixture={'count':count,'size':size}
    expected=expected_hashes(count,size)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url=f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    try:
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'receiver-integration.zip'
            async with async_playwright() as playwright:
                context=await getattr(playwright,engine).launch_persistent_context(
                    user_data_dir=str(Path(folder)/'source'),headless=True)
                page=context.pages[0] if context.pages else await context.new_page()
                dest=ZipDestination(path)
                receiver=Receiver(dest)
                task=None
                try:
                    await page.goto(url)
                    await page.evaluate(SEED)
                    estimate=await page.evaluate('async()=>await navigator.storage.estimate()')
                    assert estimate['quota']-estimate['usage']>payload+128*1024*1024
                    await page.evaluate(SEED_LARGE,fixture)
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    before=await page.evaluate(READONLY)
                    await page.locator('#peer-send').click()
                    await page.wait_for_function("()=>document.querySelector('#peer-local').value.length>0",timeout=30000)
                    offer=decode_code(await page.locator('#peer-local').input_value())
                    answer=await receiver.answer(offer)
                    await page.locator('#peer-remote').fill(encode_code(answer))
                    await page.locator('#peer-apply').click()
                    task=asyncio.create_task(receiver.receive(connect_timeout=45,idle_timeout=90))
                    await asyncio.wait_for(receiver.connected.wait(),45)
                    await page.wait_for_function("()=>!document.querySelector('#start').disabled",timeout=15000)
                    await page.evaluate("""()=>{
                      const Native=Worker;
                      window.Worker=new Proxy(Native,{construct(target,args){
                        const w=Reflect.construct(target,args),post=w.postMessage.bind(w);
                        w.postMessage=(m,t)=>{
                          if(m.type==='start'&&(!m.streamPort||m.saveHandle))throw Error('Not stream-only');
                          return post(m,t);
                        };return w;
                      }});
                    }""")
                    await page.locator('#start').click()
                    report=await asyncio.wait_for(task,timeout=40*60 if gib else 120)
                    assert receiver.state=='verified' and dest.published
                    assert path.is_file() and not dest.partial.exists()
                    assert report['valid_internal_checksums'] and report['sizeBytes']==path.stat().st_size
                    await page.locator('#status').filter(has_text='PC側の単一ZIP書き込みと受信容量の照合が完了').wait_for(timeout=15000)
                    assert await page.evaluate(READONLY)==before
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    assert verify(path)['valid_internal_checksums']
                    hashes=[]
                    with zipfile.ZipFile(path) as z:
                        assert z.testzip() is None
                        for item in z.infolist():
                            if item.file_size!=size:continue
                            h=hashlib.sha256()
                            with z.open(item) as stream:
                                for block in iter(lambda:stream.read(2*1024*1024),b''):
                                    h.update(block)
                            hashes.append(h.hexdigest())
                    assert Counter(hashes)==Counter(expected)
                    return {'engine':engine,'status':'passed','actualReceiverClass':True,
                            'archiveBytes':path.stat().st_size,'payloadBytes':payload,
                            'sourceHashesVerified':count,'sourceUnchanged':True,'streamOnly':True}
                except Exception as exc:
                    print(json.dumps({'engine':engine,'status':'failed','exception':type(exc).__name__,
                          'transport':transport_state(receiver.pc),'state':receiver.state,
                          'received':dest.position,'published':dest.published}),flush=True)
                    raise SystemExit(1) from None
                finally:
                    if task is not None:
                        if not task.done():task.cancel()
                        await asyncio.gather(task,return_exceptions=True)
                    try:
                        await asyncio.wait_for(receiver.close(),10)
                    finally:
                        dest.close()
                        await context.close()
    finally:
        server.shutdown();server.server_close()

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--engine',required=True,choices=['chromium','webkit'])
    parser.add_argument('--gib',action='store_true')
    args=parser.parse_args()
    print(json.dumps(asyncio.run(run(args.engine,args.gib))),flush=True)
