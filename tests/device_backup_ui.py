"""Native browser test for the isolated, read-only device backup prototype.

Only synthetic local data is seeded; no production site or remote API is used.
The test inspects actual ZIP contents using Python's independent zipfile reader.
"""
import argparse
import csv
import hashlib
import json
import sys
import tempfile
import threading
import zipfile
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.verify_device_backup import verify, InvalidBackup
SEED = r"""async () => {
 const open=(name,version,setup)=>new Promise((resolve,reject)=>{
   const r=indexedDB.open(name,version);
   r.onupgradeneeded=()=>setup(r.result);
   r.onsuccess=()=>resolve(r.result);
   r.onerror=()=>reject(r.error);
 });
 const store=async(db,names,put)=>{
   await new Promise((resolve,reject)=>{
     const tx=db.transaction(names,'readwrite');
     tx.oncomplete=resolve;
     tx.onabort=()=>reject(tx.error);
     put(tx);
   });
   db.close();
 };
 const db=await open('surveyFieldNoteDB',2,db=>{
   for(const n of ['files','sentlog_delta_journal_v1','sentlog_delta_control_v1'])
     db.createObjectStore(n);
 });
 const photo=new File([new Uint8Array([1,2,3,4,5,6,7])],'PRIVATE_IMG_0001.jpg',
   {type:'image/jpeg',lastModified:1700000000000});
 const pdf=new Blob([new Uint8Array([37,80,68,70,45,49,46,55])],{type:'application/pdf'});
 const dxf=new Blob(['0\\nSECTION\\n2\\nENTITIES\\n0\\nENDSEC\\n0\\nEOF\\n'],{type:'application/dxf'});
 const ws={projects:[{id:'P1',name:'PRIVATE_案件',drawings:[{id:'D1',name:'PRIVATE_図面'}]}]};
 const draw={shapes:[{id:'S1',name:'ひび割れ①',comment:'PRIVATE_調査コメント',crackWidth:'0.20',photos:[{id:'A1',name:'PRIVATE_IMG_0001.jpg'}]}]};
 const wal={kind:'pending',projectId:'P1',body:{shapeId:'S1',comment:'PRIVATE_未送信の追記'}};
 await store(db,['files','sentlog_delta_journal_v1','sentlog_delta_control_v1'],tx=>{
   const files=tx.objectStore('files');
   files.put(JSON.stringify(ws),'__sentlog_record__:surveyFieldNoteWorkspaceV1');
   files.put(JSON.stringify(draw),'__sentlog_record__:surveyFieldNoteDrawingV1:D1');
   files.put(pdf,'background:D1');
   files.put(dxf,'background:DXF');
   files.put(photo,'photo:D1:A1');
   tx.objectStore('sentlog_delta_journal_v1').put(wal,1);
   tx.objectStore('sentlog_delta_control_v1').put({kind:'scope',cursor:1},'P1');
 });
 const originals=await open('sentlog-original-photos-v1',1,db=>{
   db.createObjectStore('photos');
   const meta=db.createObjectStore('meta',{keyPath:'key'});
   meta.createIndex('createdAt','createdAt');meta.createIndex('exportedAt','exportedAt');
   meta.createIndex('projectId','projectId');meta.createIndex('drawingId','drawingId');
 });
 await store(originals,['photos','meta'],tx=>{
   tx.objectStore('photos').put(photo,'D1:A1');
   tx.objectStore('meta').put({key:'D1:A1',projectId:'P1',drawingId:'D1',size:photo.size});
 });
 localStorage.setItem('surveyFieldNoteWorkspaceV1',JSON.stringify(ws));
 localStorage.setItem('sentlogCloudDeviceV1','PRIVATE_DEVICE');
 localStorage.setItem('sentlogCloudSessionV1','SECRET_AUTH_TOKEN_NEVER_EXPORT');
 return {photos:1,wal:1,records:2};
}"""
READONLY = r"""async () => {
 const r=indexedDB.open('surveyFieldNoteDB');
 const db=await new Promise((res,rej)=>{r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});
 try{
 const tx=db.transaction(['files','sentlog_delta_journal_v1','sentlog_delta_control_v1'],'readonly');
 const files=tx.objectStore('files');
 const count=async req=>new Promise((res,rej)=>{req.onsuccess=()=>res(req.result);req.onerror=()=>rej(req.error);});
 const n=await count(files.count()),w=await count(tx.objectStore('sentlog_delta_journal_v1').get(1));
 return {files:n,wal:w?.body?.comment};
 }finally{db.close();}
}"""


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, *_args):
        pass



def real_peer_loopback(context, url):
    """Real Chromium RTCDataChannel, actual archive Worker, synthetic data.
    Receiver writes to a fresh OPFS file using the same handle adapter intended
    for a PC-selected file, not to an array of memory chunks.
    No external ICE servers, no real device/network or production storage.
    """
    page = context.new_page()
    try:
        page.goto(url)
        await_result = page.evaluate(r"""async () => {
            const db = await new Promise((resolve,reject)=>{
                const req=indexedDB.open('surveyFieldNoteDB');
                req.onsuccess=()=>resolve(req.result); req.onerror=()=>reject(req.error);
            });
            try {
                await new Promise((resolve,reject)=>{
                    const tx=db.transaction('files','readwrite');
                    const payload=new Uint8Array(27*1024*1024);
                    payload[0]=173; payload[payload.length-1]=91;
                    tx.objectStore('files').put(new Blob([payload],{type:'image/jpeg'}),'photo:D1:PEER');
                    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
                });
            } finally {db.close();}
            return true;
        }""")
        assert await_result
        before = page.evaluate(READONLY)
        page.add_script_tag(url=url.replace('device-backup.html','device-backup-peer.js'))
        result = page.evaluate(r"""async () => {
            const a=new RTCPeerConnection({iceServers:[]});
            const b=new RTCPeerConnection({iceServers:[]});
            const worker=new Worker('./device-backup-worker.js');
            const {port1,port2}=new MessageChannel();
            const root=await navigator.storage.getDirectory();
            const folder=await root.getDirectoryHandle('peer-test-'+crypto.randomUUID(),{create:true});
            const handle=await folder.getFileHandle('rtc-one.zip',{create:true});
            const existing=await folder.getFileHandle('existing.zip',{create:true});
            const original=await existing.createWritable();
            await original.write('preserve');await original.close();
            let refused=false;
            try{await SentlogBackupPeer.openEmptyZipDestination(existing);}
            catch(e){refused=String(e).includes('nonempty');}
            if(!refused||(await (await existing.getFile()).text())!=='preserve')
                throw Error('Existing destination was not protected');
            const destination=await SentlogBackupPeer.openEmptyZipDestination(handle);
            let saved=0,commits=0,aborts=0,receiver=null;
            let timeout;
            const deadline=new Promise((_,reject)=>{
                timeout=setTimeout(()=>reject(Error('RTC loopback timeout')),150000);
            });
            const gather=pc=>new Promise(resolve=>{
                if(pc.iceGatheringState==='complete'){resolve();return;}
                const listener=()=>{
                    if(pc.iceGatheringState==='complete'){
                        pc.removeEventListener('icegatheringstatechange',listener);resolve();
                    }
                };
                pc.addEventListener('icegatheringstatechange',listener);
            });
            const run=async()=>{
                const channel=a.createDataChannel('sentlog-test',{ordered:true});
                const received=new Promise(resolve=>b.addEventListener('datachannel',e=>{
                    receiver=SentlogBackupPeer.attachReceiver(e.channel,{
                        async write(bytes){
                            if(saved+bytes.length>32*1024*1024)throw Error('Fixture limit');
                            await destination.write(bytes);saved+=bytes.length;
                        },
                        async close(){await destination.close();commits++;},
                        async size(){return destination.size();},
                        async abort(){aborts++;await destination.abort();}
                    });
                    resolve();
                },{once:true}));
                await a.setLocalDescription(await a.createOffer());await gather(a);
                await b.setRemoteDescription(a.localDescription);
                await b.setLocalDescription(await b.createAnswer());await gather(b);
                await a.setRemoteDescription(b.localDescription);
                await received;
                SentlogBackupPeer.attachSender(channel,port1);
                const done=new Promise((resolve,reject)=>{
                    worker.onmessage=e=>{
                        const m=e.data;
                        if(m.type==='local-check')worker.postMessage({type:'local-check-result',stable:true});
                        if(m.type==='ready')resolve(m);
                        if(m.type==='failed')reject(Error(m.code+': '+m.message));
                    };
                    worker.onerror=e=>reject(Error(e.message));
                });
                worker.postMessage({type:'start',deviceLabel:'rtc-fixture',streamPort:port2,
                    localStorage:[{key:'sentlogCloudDeviceV1',value:localStorage.getItem('sentlogCloudDeviceV1')}],
                    excludedLocalCount:1},[port2]);
                const report=await done;
                const archive=await handle.getFile();
                if(report.method!=='stream'||archive.size!==report.archiveBytes||
                    commits!==1||aborts!==0||archive.size<=24*1024*1024)
                    throw Error('RTC archive completion mismatch');
                const link=document.createElement('a');link.id='rtc-test-save';
                link.download='rtc-one.zip';link.href=URL.createObjectURL(archive);
                link.textContent='Save synthetic RTC ZIP';document.body.append(link);
                return {bytes:archive.size,records:report.records,fileBacked:true,existingDestinationProtected:true};
            };
            try{return await Promise.race([run(),deadline]);}
            finally{clearTimeout(timeout);worker.terminate();port1.close();a.close();b.close();if(!commits)await destination.abort().catch(()=>{});}
        }""")
        with page.expect_download(timeout=30000) as info:
            page.locator('#rtc-test-save').click()
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'rtc-one.zip'
            info.value.save_as(path)
            assert path.stat().st_size==result['bytes']
            report=verify(path)
            assert report['valid_internal_checksums']
            expected=bytearray(27*1024*1024)
            expected[0]=173;expected[-1]=91
            expected_hash=hashlib.sha256(expected).hexdigest()
            with zipfile.ZipFile(path) as z:
                assert z.testzip() is None
                large=[n for n in z.namelist() if z.getinfo(n).file_size==len(expected)]
                assert len(large)==1
                assert hashlib.sha256(z.read(large[0])).hexdigest()==expected_hash
        assert page.evaluate(READONLY)==before
        return result
    finally:
        page.close()


def paired_ui_backup(browser, source_context, url):
    """Actual two-browser-context pairing, source Worker and PC-side file adapter.
    Picker is replaced by an isolated test OPFS handle; no real PC/USB claim.
    """
    receiver_context = browser.new_context(accept_downloads=True)
    source = source_context.new_page()
    target = receiver_context.new_page()
    try:
        target.add_init_script("""window.showSaveFilePicker=async()=>{
            const root=await navigator.storage.getDirectory();
            const folder=await root.getDirectoryHandle('peer-ui-test-'+crypto.randomUUID(),{create:true});
            const handle=await folder.getFileHandle('received.zip',{create:true});
            window.testReceivedHandle=handle;return handle;
        };""")
        source.goto(url)
        target.goto(url)
        before=source.evaluate(READONLY)
        source.locator('#peer-send').click()
        source.wait_for_function("() => document.querySelector('#peer-local').value.length > 0",timeout=25000)
        assert source.locator('#start').is_disabled()
        offer=source.locator('#peer-local').input_value()
        assert offer.startswith('SLZIP1:\n')
        assert all(len(line)<=64 for line in offer.splitlines()[1:])
        assert source.locator('#peer-copy').is_enabled()
        target.locator('#peer-receive').click()
        # File picker and writable preparation are asynchronous. Observe the
        # receiver's ready state before asserting the empty-input controls.
        target.locator('#peer-status').filter(has_text='送信端末の接続情報を貼り付け、適用してください').wait_for(timeout=15000)
        assert target.locator('#peer-apply').is_disabled()
        assert target.locator('#peer-paste').is_enabled()
        target.locator('#peer-remote').fill('broken clipboard')
        target.locator('#peer-apply').click()
        target.locator('#peer-status').filter(has_text='接続設定は保持しています').wait_for()
        assert target.locator('#peer-apply').is_enabled()
        assert target.locator('#peer-remote').input_value()=='broken clipboard'
        assert source.locator('#peer-local').input_value()==offer
        # Outlook can lowercase the old single-line URL-like marker.
        # Only its marker may change case; the base64 bytes are unchanged.
        token=''.join(offer.split(':',1)[1].split())
        wrapped='slzip1:'+'\n'.join(token[i:i+72] for i in range(0,len(token),72))
        target.locator('#peer-remote').fill(wrapped)
        target.locator('#peer-apply').click()
        target.wait_for_function("() => document.querySelector('#peer-local').value.length > 0",timeout=25000)
        assert target.locator('#start').is_disabled()
        answer=target.locator('#peer-local').input_value()
        assert answer.startswith('SLZIP1:\n')
        source.locator('#peer-remote').fill('{"type":"answer","sdp":')
        source.locator('#peer-apply').click()
        source.locator('#peer-status').filter(has_text='接続設定は保持しています').wait_for()
        assert source.locator('#peer-local').input_value()==offer
        assert source.locator('#peer-apply').is_enabled()
        assert source.locator('#start').is_disabled()
        # Reject a sender's own offer in the answer field without resetting.
        source.locator('#peer-remote').fill(offer)
        source.locator('#peer-apply').click()
        source.locator('#peer-status').filter(has_text='PC側で生成された応答コード').wait_for()
        assert source.locator('#peer-local').input_value()==offer
        # A previous-release JSON response remains supported. Exercise the
        # clipboard UI with an isolated mocked clipboard (no real permission claim).
        import base64
        token=''.join(answer.split(':',1)[1].split())
        legacy=base64.urlsafe_b64decode(token+'='*((-len(token))%4)).decode('utf-8')
        source.evaluate("""value=>{
            Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
                readText:async()=>value
            }});
        }""",legacy)
        source.locator('#peer-paste').click()
        source.wait_for_function("() => document.querySelector('#peer-remote').value.startsWith('{')")
        assert source.locator('#peer-remote').input_value()==legacy
        source.locator('#peer-apply').click()
        source.wait_for_function("() => !document.querySelector('#start').disabled",timeout=30000)
        source.evaluate("""() => {
            const Native=Worker;
            window.Worker=new Proxy(Native,{construct(target,args){
                const w=Reflect.construct(target,args),post=w.postMessage.bind(w);
                w.postMessage=(m,t)=>{
                    if(m.type==='start'&&(!m.streamPort||m.saveHandle))
                        throw Error('Peer UI did not select the stream-only sink');
                    return post(m,t);
                };return w;
            }});
        }""")
        source.locator('#start').click()
        source.locator('#status').filter(has_text='PC側の単一ZIP書き込みと受信容量の照合が完了').wait_for(timeout=150000)
        target.locator('#peer-status').filter(has_text='PC側の単一ZIP保存と容量照合を確認').wait_for(timeout=15000)
        assert source.locator('#download').is_hidden()
        assert source.evaluate(READONLY)==before
        size=target.evaluate("""async()=>{
            const file=await testReceivedHandle.getFile();
            const a=document.createElement('a');a.id='pc-test-zip';
            a.href=URL.createObjectURL(file);a.download='pc-test.zip';a.textContent='Test ZIP';
            document.body.append(a);return file.size;
        }""")
        assert size>24*1024*1024
        with target.expect_download(timeout=30000) as info:
            target.locator('#pc-test-zip').click()
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'pc-test.zip'
            info.value.save_as(path)
            assert path.stat().st_size==size
            assert verify(path)['valid_internal_checksums']
            with zipfile.ZipFile(path) as z:
                assert z.testzip() is None
                expected=bytearray(27*1024*1024)
                expected[0]=173;expected[-1]=91
                large=[n for n in z.namelist() if z.getinfo(n).file_size==len(expected)]
                assert len(large)==1
                assert hashlib.sha256(z.read(large[0])).digest()==hashlib.sha256(expected).digest()
        return {'bytes':size,'sourceUnchanged':True,'twoContexts':True,'simulatedPicker':True}
    finally:
        source.close()
        receiver_context.close()


def check_zip(path):
    with zipfile.ZipFile(path) as archive:
        assert archive.testzip() is None, 'ZIP CRC check failed'
        names = archive.namelist()
        assert 'manifest.json' in names, names
        manifest = json.loads(archive.read('manifest.json'))
        assert manifest['format'] == 'sentlog-device-raw-backup'
        assert manifest['resetAllowed'] is False
        assert manifest['restorationVerified'] is False
        databases = {db['name']: db for db in manifest['databases']}
        assert databases['surveyFieldNoteDB']['present']
        assert databases['sentlog-original-photos-v1']['present']
        assert manifest['schemaCaptured'] is True
        assert manifest['crossDatabaseAtomic'] is False
        assert manifest['localStorage']['valuesStableOnSecondRead'] is True
        assert all(s['valuesStableOnSecondRead'] is True and s['keysStable'] is True
                   for db in manifest['databases'] for s in db.get('stores',[]))
        metadata = next(s for s in databases['sentlog-original-photos-v1']['stores'] if s['name']=='meta')['schema']
        assert metadata['keyPath']=='key' and metadata['autoIncrement'] is False
        assert {idx['name'] for idx in metadata['indexes']} == {'createdAt','exportedAt','projectId','drawingId'}
        assert all(idx['keyPath']==idx['name'] and idx['unique'] is False and idx['multiEntry'] is False
                   for idx in metadata['indexes'])
        assert metadata['nextAutoIncrementKeyKnown'] is False
        assert any(s['name'] == 'sentlog_delta_journal_v1' and s['records'] == 1
                   for s in databases['surveyFieldNoteDB']['stores'])
        contents = [json.loads(archive.read(name)) for name in names
                    if name.startswith('databases/') and name.endswith('.json')]
        assert contents
        hashes_checked = 0
        def check_encoded(node):
            nonlocal hashes_checked
            if isinstance(node, dict):
                if node.get('tag') in ('blob', 'file', 'binary'):
                    meta = node['data']
                    payload = archive.read(meta['path'])
                    assert len(payload) == meta['size']
                    assert hashlib.sha256(payload).hexdigest() == meta['sha256']
                    hashes_checked += 1
                for value in node.values():
                    check_encoded(value)
            elif isinstance(node, list):
                for value in node:
                    check_encoded(value)
        for row in contents:
            check_encoded(row)
        assert hashes_checked >= 4, hashes_checked
        assert 'SECRET_AUTH_TOKEN_NEVER_EXPORT' not in b''.join(archive.read(n) for n in names).decode('latin1')
        local = json.loads(archive.read('local-storage.json'))
        assert all(row['key'] != 'sentlogCloudSessionV1' for row in local)
        assert any(row['key'] == 'sentlogCloudDeviceV1' for row in local)
        return {'zipEntries': len(names), 'hashesVerified': hashes_checked,
                'originalBytes': path.stat().st_size}



def isolated_restore(context, path):
    """Test-only restoration on a new loopback origin; never the source origin.
    Only tiny synthetic fixtures are accepted here, not real customer archives.
    """
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    page = context.new_page()
    try:
        with zipfile.ZipFile(path) as zf:
            manifest=json.loads(zf.read('manifest.json'))
            assert path.stat().st_size < 1024*1024, 'Fixture restore size limit'
            records={}
            binaries={}
            for db in manifest['databases']:
                for store in db.get('stores',[]):
                    for entry in store['recordSha256']:
                        records[entry['path']]=json.loads(zf.read(entry['path']))
            for name in zf.namelist():
                if name.endswith('.bin'):
                    binaries[name]=list(zf.read(name))
        page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
        report=page.evaluate("""async ({manifest,records,binaries}) => {
            const api=globalThis.SentlogDeviceBackupCore;
            const databases=await indexedDB.databases?.();
            if(databases && databases.length)throw Error('Restore origin not empty');
            const open=(name,version,setup)=>new Promise((resolve,reject)=>{
                const req=indexedDB.open(name,version);
                req.onupgradeneeded=()=>setup(req.result);
                req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
                req.onblocked=()=>reject(Error('blocked'));
            });
            const read=(db,name,key)=>new Promise((resolve,reject)=>{
                const req=db.transaction(name,'readonly').objectStore(name).get(key);
                req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
            });
            const count=(db,name)=>new Promise((resolve,reject)=>{
                const req=db.transaction(name,'readonly').objectStore(name).count();
                req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
            });
            const load=async meta=>new Blob([Uint8Array.from(binaries[meta.path])]);
            const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
            let total=0,verifiedBinary=0;
            for(const info of manifest.databases.filter(x=>x.present)){
                const db=await open(info.name,info.version,db=>{
                    for(const st of info.stores){
                        const s=st.schema;
                        const store=db.createObjectStore(st.name,{keyPath:s.keyPath,autoIncrement:s.autoIncrement});
                        for(const idx of s.indexes)store.createIndex(idx.name,idx.keyPath,
                          {unique:idx.unique,multiEntry:idx.multiEntry});
                    }
                });
                try{
                    for(const st of info.stores){
                        for(const entry of st.recordSha256){
                            const original=records[entry.path];
                            const key=await api.decode(original.key,load);
                            const value=await api.decode(original.value,load);
                            await new Promise((resolve,reject)=>{
                                const tx=db.transaction(st.name,'readwrite'),store=tx.objectStore(st.name);
                                if(st.schema.keyPath===null)store.add(value,key);else store.add(value);
                                tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
                            });
                            const actual=await read(db,st.name,key);
                            // Re-encode restored data, checking binary bytes independently.
                            let seq=0;
                            const prefix=entry.path.slice(0,-5);
                            const pack=async blob=>{
                                const name=prefix+'-binary-'+String(++seq).padStart(3,'0')+'.bin';
                                const expected=binaries[name],buf=new Uint8Array(await blob.arrayBuffer());
                                if(!expected||!equal(Array.from(buf),expected))throw Error('Restored bytes differ');
                                verifiedBinary++;
                                const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buf)))
                                  .map(x=>x.toString(16).padStart(2,'0')).join('');
                                // The test compares format metadata and SHA; the PC verifier checks CRC.
                                return {path:name,size:buf.length,sha256:sha};
                            };
                            const actualKey=await api.encode(key,pack),actualValue=await api.encode(actual,pack);
                            const normalize=obj=>JSON.parse(JSON.stringify(obj,(k,v)=>k==='crc32'?undefined:v));
                            if(!equal(normalize(actualKey),normalize(original.key))||
                               !equal(normalize(actualValue),normalize(original.value)))
                                throw Error('Restored typed record differs: '+entry.path);
                            total++;
                        }
                        if(await count(db,st.name)!==st.records)throw Error('Restored record count differs');
                    }
                }finally{db.close();}
            }
            return {records:total,binaries:verifiedBinary};
        }""",dict(manifest=manifest,records=records,binaries=binaries))
        assert report['records']==sum(s['records'] for db in manifest['databases'] for s in db.get('stores',[]))
        assert report['binaries']==len(binaries)
        return report
    finally:
        page.close()
        server.shutdown()
        server.server_close()

def run(engine):
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    try:
        with sync_playwright() as p:
            # WebKit ephemeral contexts may disable OPFS; model the installed PWA's
            # persistent storage without reusing any real profile.
            profile = tempfile.TemporaryDirectory() if engine == 'webkit' else None
            browser = None
            if engine == 'webkit':
                context = p.webkit.launch_persistent_context(
                    user_data_dir=profile.name, headless=True, accept_downloads=True,
                    args=['--features=StorageAPI,StorageAPIEstimate,FileSystem,AccessHandle']
                    if sys.platform == 'linux' else [])
            else:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(accept_downloads=True)
            page = context.new_page()
            # Force OPFS staging path; browsers otherwise prompt for a desktop file path.
            page.add_init_script("window.showSaveFilePicker=undefined; Object.defineProperty(navigator,'serviceWorker',{value:undefined,configurable:true});")
            page.goto(url)
            page.evaluate(SEED)
            before = page.evaluate(READONLY)
            # Also verify the independent, human-readable comment rescue.
            page.goto(url.replace('/device-backup.html','/comment-rescue.html'))
            page.locator('#scan').click()
            page.wait_for_function("() => !document.querySelector('#csv').disabled",timeout=20000)
            with page.expect_download(timeout=15000) as csv_info:
                page.locator('#csv').click()
            with page.expect_download(timeout=15000) as json_info:
                page.locator('#json').click()
            with tempfile.TemporaryDirectory() as tmp:
                csv_path=Path(tmp)/'records.csv'
                json_path=Path(tmp)/'records.json'
                csv_info.value.save_as(csv_path)
                json_info.value.save_as(json_path)
                csv_content=csv_path.read_text(encoding='utf-8-sig')
                assert 'PRIVATE_調査コメント' in csv_content
                assert 'PRIVATE_案件' in csv_content
                saved=json.loads(json_path.read_text(encoding='utf-8'))
                assert saved['drawingStates']['D1']['shapes'][0]['comment']=='PRIVATE_調査コメント'
                assert saved['missingDrawings']==[]
            assert page.evaluate(READONLY)==before
            page.goto(url)
            # Legacy localStorage-only record history recognized by the startup
            # recovery guard. Do not seed matching IDB records: the purpose is
            # to catch silent omission by the backup allowlist.
            legacy = {
                'sentlogArchiveLocalV1': json.dumps({'P1': {'archived': True}}, ensure_ascii=False),
                'sentlogReplaceBackupV1:D1': json.dumps({'shapes': [{'id':'OLD','comment':'旧図面記録','crackWidth':0.35}]}, ensure_ascii=False),
                'sentlogSyncMergeCheckpointV1:P1:hash': json.dumps({'local': {'comment':'未反映'}, 'remote': {'comment':'同期前'}}, ensure_ascii=False),
            }
            # A local-only drawing must appear in the same ZIP's CSV, while
            # a stale duplicate must never replace the durable IDB record.
            local_shape = {'id':'LOCAL-S2','type':'line','x1':12.5,'y1':20,'x2':50,'y2':80,
                           'comment':'旧領域のみ, "引用"\n改行','crackWidth':'0.45'}
            legacy.update({
                'surveyFieldNoteWorkspaceV1': json.dumps({'projects':[
                    {'id':'P1','name':'旧案件名','drawings':[{'id':'D1','name':'旧図面名'}]},
                    {'id':'P2','name':'旧領域のみの案件','drawings':[{'id':'D2','name':'旧領域のみの図面'}]}
                ]}, ensure_ascii=False),
                'surveyFieldNoteDrawingV1:D1': json.dumps({'shapes':[{'id':'STALE','comment':'旧重複記録'}]}, ensure_ascii=False),
                'surveyFieldNoteDrawingV1:D2': json.dumps({'shapes':[local_shape]}, ensure_ascii=False),
            })
            page.evaluate("(items) => { for (const [k,v] of Object.entries(items)) localStorage.setItem(k,v); }", legacy)
            page.locator('#device').fill(f'{engine}-fixture')
            print('OPFS probe:', page.evaluate("""() => ({
                secure: isSecureContext,
                getDirectory: typeof navigator.storage?.getDirectory,
                worker: typeof Worker
            })"""), flush=True)
            page.locator('#start').click()
            try:
                page.wait_for_function("""() => {
                    const s=document.querySelector('#status')?.textContent||'';
                    return s.includes('ZIPの作成は完了') ||
                      s.includes('ZIP作成を完了できませんでした') ||
                      document.querySelector('#download')?.hidden===false;
                }""", timeout=45000)
                page.locator('#download').wait_for(state='visible', timeout=10000)
            except Exception as error:
                raise AssertionError('Backup failed: ' + page.locator('#status').inner_text()) from error
            with page.expect_download(timeout=30000) as info:
                page.locator('#download').click()
            dl = info.value
            with tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / 'device.zip'
                dl.save_as(path)
                summary = check_zip(path)
                with zipfile.ZipFile(path) as archive:
                    actual = {row['key']:row['value'] for row in json.loads(archive.read('local-storage.json'))}
                    manifest = json.loads(archive.read('manifest.json'))
                    assert all(actual.get(k)==v for k,v in legacy.items()), 'Legacy local-only record/history omitted'
                    assert set(legacy).issubset(manifest['localStorage']['includedKeys'])
                    assert manifest['localStorage']['valuesStableOnSecondRead'] is True
                    import io
                    rows = list(csv.DictReader(io.StringIO(archive.read('コメント・損傷一覧.csv').decode('utf-8-sig'), newline='')))
                    indexed = {(r['図面ID'],r['記録ID']):r for r in rows}
                    assert len(rows)==len(indexed)==2
                    assert set(indexed)=={('D1','S1'),('D2','LOCAL-S2')}
                    assert indexed[('D1','S1')]['案件名']=='PRIVATE_案件'
                    assert indexed[('D1','S1')]['図面名']=='PRIVATE_図面'
                    row=indexed[('D2','LOCAL-S2')]
                    assert row['案件ID']=='P2' and row['案件名']=='旧領域のみの案件'
                    assert row['図面名']=='旧領域のみの図面'
                    assert row['ひび割れ幅候補（参考）']=='0.45'
                    assert json.loads(row['記録全文JSON'])==local_shape
                    assert manifest['commentsCSV']['legacyLocalDrawingCount']==1
                    assert manifest['commentsCSV']['rows']==2
                assert page.evaluate("(keys) => Object.fromEntries(keys.map(k => [k,localStorage.getItem(k)]))", list(legacy)) == legacy
                independent = verify(path)
                assert independent['valid_internal_checksums']
                assert independent['source_snapshot_complete'] is False
                assert independent['safe_to_reset_device'] is False
                restored=isolated_restore(context,path)
                summary['isolatedRestoredRecords']=restored['records']
                summary['isolatedRestoredBinaries']=restored['binaries']
                # A valid ZIP CRC alone is insufficient: tamper a binary
                # and repackage it with correct CRC, retaining the manifest.
                tampered = Path(folder) / 'tampered.zip'
                with zipfile.ZipFile(path) as src, zipfile.ZipFile(tampered,'w') as dest:
                    binary = next(n for n in src.namelist() if n.endswith('.bin'))
                    for entry in src.infolist():
                        data=src.read(entry)
                        dest.writestr(entry, bytes([data[0]^1])+data[1:] if entry.filename==binary else data)
                try:
                    verify(tampered)
                except InvalidBackup as exc:
                    assert 'checksum mismatch' in str(exc)
                else:
                    raise AssertionError('Tampered original passed verification')
            after = page.evaluate(READONLY)
            assert before == after, f'Original IndexedDB data changed: {before} -> {after}'
            page.once('dialog', lambda dialog: dialog.accept())
            page.locator('#confirm').click()
            page.locator('#status').filter(has_text='作業用ZIPを整理').wait_for(timeout=15000)
            # Inject an actual localStorage mutation immediately before the
            # final re-read, without touching the worker or the source IDB.
            page.evaluate("""() => {
                const Native=window.Worker;
                window.Worker=new Proxy(Native,{construct(target,args){
                    const worker=Reflect.construct(target,args);
                    worker.addEventListener('message',event=>{
                        if(event.data?.type==='local-check')
                            localStorage.setItem('sentlogCloudDeviceV1','PRIVATE_DEVICE_CHANGED');
                    });
                    return worker;
                }});
            }""")
            page.locator('#start').click()
            page.locator('#status').filter(has_text='ZIPは無効です').wait_for(timeout=45000)
            assert page.locator('#download').is_hidden()
            assert page.evaluate("localStorage.getItem('sentlogCloudDeviceV1')") == 'PRIVATE_DEVICE_CHANGED'
            assert page.evaluate(READONLY)==before
            if engine == 'webkit':
                # This engine lacks OPFS in Linux CI. Explicitly prove that the
                # 24 MiB bounded fallback refuses large payloads without erasure.
                page.evaluate("""async () => {
                    const req=indexedDB.open('surveyFieldNoteDB');
                    const db=await new Promise((resolve,reject)=>{
                        req.onsuccess=()=>resolve(req.result);
                        req.onerror=()=>reject(req.error);
                    });
                    try{
                        await new Promise((resolve,reject)=>{
                            const tx=db.transaction('files','readwrite');
                            tx.objectStore('files').put(
                                new Blob([new Uint8Array(26*1024*1024)],
                                  {type:'image/jpeg'}),'photo:D1:LARGE');
                            tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
                        });
                    }finally{db.close();}
                }""")
                before_large = page.evaluate(READONLY)
                page.locator('#start').click()
                page.wait_for_function("""() => (
                    document.querySelector('#status')?.textContent||''
                ).includes('24MiBを超えるZIPを安全に作成できません')""",timeout=60000)
                assert page.evaluate(READONLY) == before_large
                assert page.locator('#download').is_hidden()
            if engine == 'chromium':
                summary['realRtcLoopback']=real_peer_loopback(context,url)
                summary['pairedUiBackup']=paired_ui_backup(browser,context,url)
            context.close()
            if browser:
                browser.close()
            if profile:
                profile.cleanup()
            return summary
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--engine', choices=['chromium','webkit'], default='chromium')
    args = parser.parse_args()
    summary = run(args.engine)
    print(json.dumps({'engine': args.engine, **summary}, ensure_ascii=False))
