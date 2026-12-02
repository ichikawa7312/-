"""Exercise the actual GUI worker in its exact candidate environment.

A separate subprocess avoids Playwright's conflicting pyee dependency.
The private stdin/stdout pipe carries only synthetic test pairing/events.
No Tk UI automation, real device data, external relay, browser security
override, or production writes.
"""
import asyncio
from collections import Counter
import hashlib
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sys
import shutil
import argparse
import tempfile
import threading
import time
import zipfile

def worker_process():
    # No browser-test imports in the candidate environment.
    sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
    from sentlog_native_backup_gui import worker
    from sentlog_native_backup_receiver import decode_code
    request=json.loads(sys.stdin.readline())
    cancel=threading.Event()
    def watch_cancel():
        # EOF also cancels if the test controller dies.
        sys.stdin.readline()
        cancel.set()
    threading.Thread(target=watch_cancel,daemon=True).start()
    def emit(kind,value):
        print(json.dumps([kind,value],ensure_ascii=True),flush=True)
    worker(Path(request['path']),decode_code(request['code']),emit,cancel)


# Compare the exact synthetic record keys AND associated values, not only
# an unordered collection of photo hashes. Keep reads bounded: the large
# files are already hashed independently by FINGERPRINT, one at a time.
SNAPSHOT_SMALL = r"""async () => {
    const codec=globalThis.SentlogDeviceBackupCore;
    const request=r=>new Promise((resolve,reject)=>{
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
    const pack=async blob=>{
        const digest=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
        return {path:'synthetic',size:blob.size,
            sha256:Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('')};
    };
    const rows=[];
    for(const [name,stores] of [
        ['surveyFieldNoteDB',['files','sentlog_delta_journal_v1','sentlog_delta_control_v1']],
        ['sentlog-original-photos-v1',['photos','meta']]
    ]){
        const db=await request(indexedDB.open(name));
        try{
            for(const store of stores){
                const keys=await request(db.transaction(store,'readonly').objectStore(store).getAllKeys());
                for(const key of keys){
                    if(name==='surveyFieldNoteDB'&&store==='files'&&
                       typeof key==='string'&&key.startsWith('photo:D1:GB-'))continue;
                    const value=await request(db.transaction(store,'readonly').objectStore(store).get(key));
                    rows.push([name,store,await codec.encode(key,pack),await codec.encode(value,pack)]);
                }
            }
        }finally{db.close();}
    }
    return {rows,local:[
        'surveyFieldNoteWorkspaceV1','sentlogCloudDeviceV1','sentlogCloudSessionV1'
    ].map(key=>[key,localStorage.getItem(key)])};
}"""

def normalized_value(value):
    if isinstance(value,list):
        return [normalized_value(item) for item in value]
    if isinstance(value,dict):
        result={k:normalized_value(v) for k,v in value.items()}
        if result.get('tag') in ('blob','file','binary'):
            data=result['data']
            result['data']={k:data[k] for k in ('size','sha256')}
        return result
    return value

def record_key(db,store,key):
    return db,store,json.dumps(key,sort_keys=True,ensure_ascii=False)

def check_exact_fixture(z, snapshot, expected, size):
    wanted={record_key(db,store,key):normalized_value(value)
            for db,store,key,value in snapshot['rows']}
    assert len(wanted)==len(snapshot['rows'])
    for index,digest in enumerate(expected):
        key=record_key('surveyFieldNoteDB','files',
                       {'tag':'string','value':f'photo:D1:GB-{index}'})
        assert key not in wanted
        wanted[key]={'tag':'blob','mime':'image/jpeg',
                     'data':{'size':size,'sha256':digest}}
    actual={}
    manifest=json.loads(z.read('manifest.json'))
    for db in manifest['databases']:
        if db['name'] not in ('surveyFieldNoteDB','sentlog-original-photos-v1'):
            continue
        for store in db.get('stores',[]):
            for entry in store['recordSha256']:
                row=json.loads(z.read(entry['path']))
                key=record_key(db['name'],store['name'],row['key'])
                assert key not in actual, 'Duplicate source record key'
                actual[key]=normalized_value(row['value'])
    assert actual.keys()==wanted.keys(), 'Missing or extra synthetic source record'
    assert actual==wanted, 'Synthetic record value or key-to-original association differs'
    local=json.loads(z.read('local-storage.json'))
    saved={row['key']:row['value'] for row in local}
    for key,value in snapshot['local']:
        if key=='sentlogCloudSessionV1':
            assert key not in saved, 'Authentication token exported'
        else:
            assert saved.get(key)==value, 'Local metadata differs'
    csv=z.read('コメント・損傷一覧.csv').decode('utf-8-sig')
    for field in ('PRIVATE_案件','PRIVATE_調査コメント','ひび割れ①','0.20'):
        assert field in csv, 'Expected synthetic comment/damage data absent from CSV'
    return len(actual)


async def run(receiver_python,gib=0):
    from device_backup_native_receiver_browser import (
        Handler, SEED, READONLY, SEED_LARGE, FINGERPRINT, expected_hashes,
        verify, async_playwright, SIZE,
    )
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url=f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    kinds=[]
    process=None
    verified_bytes=None
    async def next_event(timeout):
        line=await asyncio.wait_for(process.stdout.readline(),timeout)
        if not line:
            raise RuntimeError('GUI worker exited before completion')
        kind,value=json.loads(line)
        kinds.append(kind)
        if kind in ('failed','cleanup-warning'):
            raise RuntimeError(kind)
        return kind,value
    try:
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'GUI-日本語.zip'
            count,size=(gib*32,32*1024*1024) if gib else (1,SIZE)
            payload=count*size
            fixture={'count':count,'size':size}
            free=shutil.disk_usage(folder).free
            print(json.dumps({'phase':'disk-preflight','freeBytes':free,'payloadBytes':payload}),flush=True)
            assert free>2*payload+512*1024*1024, 'Insufficient synthetic runner disk capacity'
            expected=expected_hashes(count,size)
            async with async_playwright() as p:
                ctx=await p.chromium.launch_persistent_context(
                    user_data_dir=str(Path(folder)/'source'),headless=True)
                page=ctx.pages[0] if ctx.pages else await ctx.new_page()
                try:
                    await page.goto(url)
                    await page.evaluate(SEED)
                    estimate=await page.evaluate('async()=>await navigator.storage.estimate()')
                    print(json.dumps({'phase':'quota-preflight','availableBytes':estimate['quota']-estimate['usage'],'payloadBytes':payload}),flush=True)
                    assert estimate['quota']-estimate['usage']>payload+128*1024*1024, 'Insufficient synthetic browser quota'
                    await page.evaluate(SEED_LARGE,fixture)
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    before=await page.evaluate(READONLY)
                    snapshot=await page.evaluate(SNAPSHOT_SMALL)
                    await page.locator('#peer-send').click()
                    await page.wait_for_function("()=>document.querySelector('#peer-local').value.length>0",timeout=30000)
                    code=await page.locator('#peer-local').input_value()
                    process=await asyncio.create_subprocess_exec(
                        str(Path(receiver_python).resolve()), '-u', str(Path(__file__).resolve()),
                        '--worker', stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                        limit=1024*1024)
                    process.stdin.write((json.dumps({'path':str(path),'code':code})+'\n').encode('ascii'))
                    await process.stdin.drain()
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
                    deadline=time.monotonic()+(45*60 if gib else 180)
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
                    process.stdin.close()
                    assert await asyncio.wait_for(process.wait(),10)==0
                    assert path.stat().st_size==verified_bytes
                    assert not path.with_name(path.name+'.partial').exists()
                    await page.locator('#status').filter(has_text='PC側の単一ZIP書き込みと受信容量の照合が完了').wait_for(timeout=15000)
                    assert await page.evaluate(READONLY)==before
                    assert await page.evaluate(SNAPSHOT_SMALL)==snapshot, 'Synthetic source metadata changed'
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    assert verify(path)['valid_internal_checksums']
                    with zipfile.ZipFile(path) as z:
                        assert z.testzip() is None
                        records_verified=check_exact_fixture(z,snapshot,expected,size)
                        hashes=[]
                        for item in z.infolist():
                            if item.file_size!=size:continue
                            digest=hashlib.sha256()
                            with z.open(item) as stream:
                                for block in iter(lambda:stream.read(1024*1024),b''):
                                    digest.update(block)
                            hashes.append(digest.hexdigest())
                        assert Counter(hashes)==Counter(expected)
                    if gib==4:
                        assert verified_bytes>2**32, 'Expected a ZIP64-size archive'
                    print(json.dumps({'guiWorker':True,'archiveBytes':verified_bytes,
                         'payloadBytes':payload,'sourceHashesVerified':count,
                         'exactRecordsVerified':records_verified,
                         'sourceUnchanged':True,'streamOnly':True,
                         'verifiedBeforeFinished':True,'workerStopped':True}),flush=True)
                except Exception as exc:
                    # Do not print pairing codes or paths from browser exceptions.
                    print(json.dumps({'guiWorker':True,'status':'failed',
                        'exception':type(exc).__name__,'events':kinds[-10:]}),flush=True)
                    raise SystemExit(1) from None
                finally:
                    try:
                        if process is not None and process.returncode is None:
                            process.stdin.close()
                            try:
                                # Drain the private pipe to allow orderly cancellation.
                                await asyncio.wait_for(process.communicate(),75)
                            except asyncio.TimeoutError:
                                process.kill()
                                await process.wait()
                                raise RuntimeError('GUI worker cancellation timeout') from None
                    finally:
                        await ctx.close()
    finally:
        server.shutdown();server.server_close()

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--worker',action='store_true')
    parser.add_argument('--receiver-python')
    parser.add_argument('--gib',type=int,choices=(1,4),default=0)
    args=parser.parse_args()
    if args.worker:
        worker_process()
    elif args.receiver_python:
        asyncio.run(run(args.receiver_python,args.gib))
    else:
        parser.error('--receiver-python is required')
