"""Exercise the actual GUI worker in its exact candidate environment.

A separate subprocess avoids Playwright's conflicting pyee dependency.
The private stdin/stdout pipe carries only synthetic test pairing/events.
No Tk UI automation, real device data, external relay, browser security
override, or production writes.
"""
import asyncio
import csv
import io
from collections import Counter
import hashlib
from http.server import ThreadingHTTPServer
import json
import os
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


# Add explicit geometry and distinct associations to the isolated fixture.
# Identical drawing/damage display names must not hide record mix-ups.
SEED_ASSOCIATIONS = r"""async () => {
    const request=r=>new Promise((resolve,reject)=>{
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);
    });
    const db=await request(indexedDB.open('surveyFieldNoteDB'));
    const ws={projects:[
        {id:'P1',name:'PRIVATE_案件',drawings:[{id:'D1',name:'PRIVATE_図面'}]},
        {id:'P2',name:'PRIVATE_案件2',drawings:[{id:'D2',name:'PRIVATE_図面'}]}
    ]};
    const first={id:'S1',name:'ひび割れ①',type:'line',x1:12.5,y1:31.25,
        x2:83.75,y2:92.5,crackWidth:'0.20',comment:'PRIVATE_調査コメント',
        photos:[{id:'A1',name:'PRIVATE_IMG_0001.jpg'}]};
    const second={id:'S2',name:'ひび割れ①',type:'polyline',
        points:[{x:14.5,y:15.5},{x:26.25,y:37.75},{x:40,y:42}],
        crackWidth:'0.35',comment:'PRIVATE_2, "引用"\n改行',
        photos:[{id:'A2',name:'PRIVATE_IMG_0002.jpg'}]};
    const third={id:'S3',name:'ひび割れ①',type:'line',x1:90,y1:80,
        x2:70,y2:60,crackWidth:'0.45',comment:'PRIVATE_別図面',photos:[]};
    try{
        await new Promise((resolve,reject)=>{
            const tx=db.transaction(['files','sentlog_delta_journal_v1','sentlog_delta_control_v1'],'readwrite');
            tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
            const files=tx.objectStore('files');
            files.put(JSON.stringify(ws),'__sentlog_record__:surveyFieldNoteWorkspaceV1');
            files.put(JSON.stringify({shapes:[first,second]}),'__sentlog_record__:surveyFieldNoteDrawingV1:D1');
            files.put(JSON.stringify({shapes:[third]}),'__sentlog_record__:surveyFieldNoteDrawingV1:D2');
            files.put(new Blob([new Uint8Array([9,8,7,6,5,4,3,2,1])],{type:'image/jpeg'}),'photo:D1:A2');
            files.put(new Blob(['0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n'],{type:'application/dxf'}),'background:D2');
            tx.objectStore('sentlog_delta_journal_v1').put(
                {kind:'pending',projectId:'P2',body:{shapeId:'S3',drawingId:'D2',crackWidth:'0.50',comment:'PRIVATE_別図面の未送信'}},2);
            tx.objectStore('sentlog_delta_control_v1').put({kind:'scope',cursor:2},'P2');
        });
    }finally{db.close();}
    const originals=await request(indexedDB.open('sentlog-original-photos-v1'));
    try{
        await new Promise((resolve,reject)=>{
            const tx=originals.transaction(['photos','meta'],'readwrite');
            tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
            tx.objectStore('photos').put(new Blob([new Uint8Array([9,8,7,6,5,4,3,2,1])],{type:'image/jpeg'}),'D1:A2');
            tx.objectStore('meta').put({key:'D1:A2',projectId:'P1',drawingId:'D1',size:9});
        });
    }finally{originals.close();}
    localStorage.setItem('surveyFieldNoteWorkspaceV1',JSON.stringify(ws));
    localStorage.setItem('surveyFieldNoteDrawingV1:D2',JSON.stringify({shapes:[third]}));
    localStorage.setItem('sentlogCloudProjectSyncV2:P2',JSON.stringify({cursor:2}));
    return {workspace:ws,drawings:{D1:[first,second],D2:[third]}};
}"""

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
        'surveyFieldNoteWorkspaceV1','sentlogCloudDeviceV1','sentlogCloudSessionV1',
        'surveyFieldNoteDrawingV1:D2','sentlogCloudProjectSyncV2:P2'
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

def check_exact_fixture(z, snapshot, expected, size, associations):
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
    # Parse CSV structurally, including quoted commas and embedded newlines.
    rows=list(csv.DictReader(io.StringIO(z.read('コメント・損傷一覧.csv').decode('utf-8-sig'),newline='')))
    refs={d['id']:(p['id'],p['name'],d['name'])
          for p in associations['workspace']['projects'] for d in p['drawings']}
    expected_rows={(drawing,shape['id']):(i,shape)
                   for drawing,shapes in associations['drawings'].items()
                   for i,shape in enumerate(shapes,1)}
    found=set()
    for row in rows:
        key=(row['図面ID'],row['記録ID'])
        assert key in expected_rows and key not in found, 'Unexpected or duplicate CSV record'
        found.add(key)
        order,shape=expected_rows[key]
        project,name,drawing_name=refs[key[0]]
        assert (row['案件ID'],row['案件名'],row['図面名'])==(project,name,drawing_name)
        assert row['順番']==str(order)
        assert row['損傷名称（参考）']==shape['name']
        assert row['ひび割れ幅候補（参考）']==shape['crackWidth']
        assert row['コメント候補（参考）']=='comment: '+shape['comment']
        assert json.loads(row['記録全文JSON'])==shape, 'CSV geometry or photo metadata differs'
    assert found==expected_rows.keys(), 'Missing CSV record'
    assert manifest['commentsCSV']['rows']==len(expected_rows)
    return len(actual)


async def run(receiver_python,gib=0,receiver_exe=None,engine='chromium',interrupt=False):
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
    async def next_event(timeout,allow_failure=False):
        line=await asyncio.wait_for(process.stdout.readline(),timeout)
        if not line:
            raise RuntimeError('GUI worker exited before completion')
        kind,value=json.loads(line)
        kinds.append(kind)
        if kind=='cleanup-warning' or (kind=='failed' and not allow_failure):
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
                ctx=await getattr(p,engine).launch_persistent_context(
                    user_data_dir=str(Path(folder)/'source'),headless=True)
                page=ctx.pages[0] if ctx.pages else await ctx.new_page()
                phase='seed'
                try:
                    await page.goto(url)
                    await page.evaluate(SEED)
                    associations=await page.evaluate(SEED_ASSOCIATIONS)
                    estimate=await page.evaluate('async()=>await navigator.storage.estimate()')
                    print(json.dumps({'phase':'quota-preflight','availableBytes':estimate['quota']-estimate['usage'],'payloadBytes':payload}),flush=True)
                    assert estimate['quota']-estimate['usage']>payload+128*1024*1024, 'Insufficient synthetic browser quota'
                    await page.evaluate(SEED_LARGE,fixture)
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    phase='snapshot'
                    before=await page.evaluate(READONLY)
                    snapshot=await page.evaluate(SNAPSHOT_SMALL)
                    phase='pairing'
                    await page.locator('#peer-send').click()
                    await page.wait_for_function("()=>document.querySelector('#peer-local').value.length>0",timeout=30000)
                    code=await page.locator('#peer-local').input_value()
                    phase='worker-launch'
                    child_options={}
                    if receiver_exe:
                        # The separate, CI-only frozen worker has no source or
                        # Python path. It is not the distributable GUI executable.
                        env=os.environ.copy()
                        env.pop('PYTHONPATH',None)
                        env.pop('PYTHONHOME',None)
                        if sys.platform=='win32':
                            # os.environ normalizes Windows keys to uppercase.
                            # Read via its case-insensitive mapping, not the plain copy.
                            system=os.environ.get('SystemRoot')
                            if not system:
                                raise RuntimeError('Windows SystemRoot unavailable')
                            env['PATH']=str(Path(system)/'System32')+os.pathsep+system
                        command=[str(Path(receiver_exe).resolve())]
                        child_options={'cwd':folder,'env':env}
                    else:
                        command=[str(Path(receiver_python).resolve()),'-u',
                                 str(Path(__file__).resolve()),'--worker']
                    process=await asyncio.create_subprocess_exec(
                        *command, stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                        limit=1024*1024, **child_options)
                    process.stdin.write((json.dumps({'path':str(path),'code':code})+'\n').encode('ascii'))
                    await process.stdin.drain()
                    phase='worker-answer'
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
                    phase='transfer'
                    await page.locator('#start').click()
                    deadline=time.monotonic()+(45*60 if gib else 180)
                    sealed=False
                    if interrupt:
                        # Cancel only after actual data has reached the PC.
                        # A completed archive or a zero-byte failure is not a pass.
                        while True:
                            kind,value=await next_event(max(.1,deadline-time.monotonic()))
                            assert kind=='progress', 'Unexpected event before interruption'
                            if value[0]=='data' and value[1]>0:
                                assert value[1]<payload, 'Transfer completed too early to interrupt'
                                break
                            assert value[0]!='sealed', 'Transfer completed before interruption'
                        process.stdin.write(b'\n')
                        await process.stdin.drain()
                        while True:
                            kind,value=await next_event(30,allow_failure=True)
                            if kind=='finished':
                                break
                            assert kind in ('progress','failed'), 'Unexpected event after interruption'
                        assert kinds.count('failed')==1 and 'verified' not in kinds
                        process.stdin.close()
                        assert await asyncio.wait_for(process.wait(),10)==0
                        partial=path.with_name(path.name+'.partial')
                        assert not path.exists() and 0<partial.stat().st_size<payload
                        assert await page.evaluate(READONLY)==before
                        assert await page.evaluate(SNAPSHOT_SMALL)==snapshot
                        assert await page.evaluate(FINGERPRINT,fixture)==expected
                        print(json.dumps({'engine':engine,'interrupted':True,
                            'partialBytes':partial.stat().st_size,'finalPublished':False,
                            'sourceHashesVerified':count,'sourceUnchanged':True,
                            'workerStopped':True}),flush=True)
                        return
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
                    phase='source-recheck'
                    assert await page.evaluate(READONLY)==before
                    assert await page.evaluate(SNAPSHOT_SMALL)==snapshot, 'Synthetic source metadata changed'
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    phase='archive-verification'
                    assert verify(path)['valid_internal_checksums']
                    with zipfile.ZipFile(path) as z:
                        assert z.testzip() is None
                        records_verified=check_exact_fixture(z,snapshot,expected,size,associations)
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
                         'verifiedBeforeFinished':True,'workerStopped':True,
                         'frozenWorker':bool(receiver_exe),'engine':engine}),flush=True)
                except Exception as exc:
                    # Do not print pairing codes or paths from browser exceptions.
                    print(json.dumps({'guiWorker':True,'status':'failed',
                        'exception':type(exc).__name__,'phase':phase,'events':kinds[-10:]}),flush=True)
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
    target=parser.add_mutually_exclusive_group()
    target.add_argument('--receiver-python')
    target.add_argument('--receiver-exe')
    parser.add_argument('--gib',type=int,choices=(1,4),default=0)
    parser.add_argument('--engine',choices=('chromium','webkit'),default='chromium')
    parser.add_argument('--interrupt',action='store_true')
    args=parser.parse_args()
    if args.interrupt and not args.gib:
        parser.error('--interrupt requires a large fixture')
    if args.worker:
        worker_process()
    elif args.receiver_python or args.receiver_exe:
        asyncio.run(run(args.receiver_python,args.gib,args.receiver_exe,args.engine,args.interrupt))
    else:
        parser.error('--receiver-python or --receiver-exe is required')
