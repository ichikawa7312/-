"""Exercise the actual GUI worker in a separate thread with a real sender.

Uses the exact proposed Windows runtime, default Playwright event loop,
and the GUI worker's own Selector loop. No Tk UI automation, real device
data, external relay, browser security override, or production writes.
"""
import asyncio
from collections import Counter
import hashlib
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import queue
import tempfile
import threading
import time
import zipfile

from device_backup_native_receiver_browser import (
    Handler, SEED, READONLY, SEED_LARGE, FINGERPRINT, expected_hashes,
    decode_code, verify, async_playwright, SIZE,
)
from sentlog_native_backup_gui import worker

async def run():
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url=f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    cancel=threading.Event()
    events=queue.Queue()
    kinds=[]
    th=None
    verified_bytes=None
    async def next_event(timeout):
        deadline=time.monotonic()+timeout
        while time.monotonic()<deadline:
            try:
                kind,value=events.get_nowait()
            except queue.Empty:
                await asyncio.sleep(.05)
                continue
            kinds.append(kind)
            if kind in ('failed','cleanup-warning'):
                # The worker emits only sanitized exception type names.
                raise RuntimeError(kind+': '+str(value))
            return kind,value
        raise TimeoutError('GUI event deadline')
    try:
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'GUI-日本語.zip'
            fixture={'count':1,'size':SIZE}
            expected=expected_hashes(1,SIZE)
            async with async_playwright() as p:
                ctx=await p.chromium.launch_persistent_context(
                    user_data_dir=str(Path(folder)/'source'),headless=True)
                page=ctx.pages[0] if ctx.pages else await ctx.new_page()
                try:
                    await page.goto(url)
                    await page.evaluate(SEED)
                    await page.evaluate(SEED_LARGE,fixture)
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    before=await page.evaluate(READONLY)
                    await page.locator('#peer-send').click()
                    await page.wait_for_function("()=>document.querySelector('#peer-local').value.length>0",timeout=30000)
                    offer=decode_code(await page.locator('#peer-local').input_value())
                    th=threading.Thread(target=worker,args=(path,offer,
                        lambda kind,value:events.put((kind,value)),cancel),daemon=False)
                    th.start()
                    kind,answer=await next_event(70)
                    assert kind=='answer' and not path.exists()
                    await page.locator('#peer-remote').fill(answer)
                    await page.locator('#peer-apply').click()
                    await page.wait_for_function("()=>!document.querySelector('#start').disabled",timeout=60000)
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
                    deadline=time.monotonic()+180
                    sealed=False
                    while time.monotonic()<deadline:
                        kind,value=await next_event(max(.1,deadline-time.monotonic()))
                        if kind=='progress' and value[0]=='sealed':
                            sealed=True
                        elif kind=='verified':
                            assert sealed and path.exists()
                            verified_bytes=value
                        elif kind=='finished':
                            break
                    assert kinds[-1]=='finished' and verified_bytes is not None
                    await asyncio.to_thread(th.join,10)
                    assert not th.is_alive()
                    assert path.stat().st_size==verified_bytes
                    assert not path.with_name(path.name+'.partial').exists()
                    await page.locator('#status').filter(has_text='PC側の単一ZIP書き込みと受信容量の照合が完了').wait_for(timeout=15000)
                    assert await page.evaluate(READONLY)==before
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    assert verify(path)['valid_internal_checksums']
                    with zipfile.ZipFile(path) as z:
                        assert z.testzip() is None
                        hashes=[]
                        for item in z.infolist():
                            if item.file_size!=SIZE:continue
                            digest=hashlib.sha256()
                            with z.open(item) as stream:
                                for block in iter(lambda:stream.read(1024*1024),b''):
                                    digest.update(block)
                            hashes.append(digest.hexdigest())
                        assert Counter(hashes)==Counter(expected)
                    print(json.dumps({'guiWorker':True,'archiveBytes':verified_bytes,
                         'sourceUnchanged':True,'streamOnly':True,
                         'verifiedBeforeFinished':True,'workerStopped':True}),flush=True)
                finally:
                    cancel.set()
                    if th is not None:
                        await asyncio.to_thread(th.join,75)
                        assert not th.is_alive()
                    await ctx.close()
    finally:
        server.shutdown();server.server_close()

if __name__=='__main__':
    asyncio.run(run())
