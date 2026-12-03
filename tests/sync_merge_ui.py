"""Actual built app and IndexedDB in two isolated browsers. All external I/O is mocked."""
import base64, copy, functools, hashlib, json, os, tempfile, threading, uuid, urllib.request
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs, unquote
from playwright.sync_api import sync_playwright, expect

ROOT=Path(__file__).resolve().parents[1]
profiles=tempfile.TemporaryDirectory(prefix='sentlog-sync-browsers-')
pdf_runtime=tempfile.TemporaryDirectory(prefix='.sync-pdf-test-',dir=ROOT)
WS='surveyFieldNoteWorkspaceV1'; DRAW='surveyFieldNoteDrawingV1:d'; META='sentlogCloudProjectSyncV2:p'
def record(name):
    return dict(id=name,type='ひび割れ',kind='polyline',points=[dict(x=1,y=2),dict(x=10,y=12)],no='手入力-'+name,memo='',photos=[])
def payload(names):
    meta=dict(id='d',name='正面図',fileName='',sourceType=None,updatedAt=2,groupId='d',groupName='正面図',sheetName='正面図',sheetOrder=1)
    state=dict(project='同期検証',sourceType=None,fileName='',pageCount=1,currentPage=1,width=100,height=100,shapes=[record(n) for n in names],pageSettings={},pageRotations={},pdfPageInfo={},nextGlobalNo=3,typeCounters={},leaderMarker='open-circle')
    return dict(project=dict(id='p',name='同期検証',createdAt=1,updatedAt=2,drawings=[meta]),drawings=[dict(meta=copy.deepcopy(meta),state=state)])
class Handler(SimpleHTTPRequestHandler):
    def log_message(self,*args):pass
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=str(ROOT)))
threading.Thread(target=server.serve_forever,daemon=True).start()
origin=f'http://127.0.0.1:{server.server_port}'
cp=dict(id='cloud-p',client_key='p',name='同期検証',status='active',checking=False)
cloud=dict(revision=2,payload=payload(['common','phone']),updated_at='2026-10-19T00:00:00Z')
assets={};blobs={};writes=[];unexpected=[];fail_write=False;race_write=False;captured_uploads={};asset_key_reads=[]
def respond(route,value,status=200):
    route.fulfill(status=status,content_type='application/json',headers={'Access-Control-Allow-Origin':'*'},body=json.dumps(value,ensure_ascii=False))
def transport(route):
    global cloud,fail_write,race_write
    req=route.request;u=urlparse(req.url);q=parse_qs(u.query);path=u.path
    if req.url.startswith(origin+'/'):route.continue_();return
    if req.url.startswith('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/'):
        route.fulfill(content_type='text/javascript',body='window.pdfjsLib={GlobalWorkerOptions:{},getDocument(){throw Error("No PDF in fixture");}};');return
    if u.netloc!='wiulvaqixphuobdielyy.supabase.co':unexpected.append(req.url);route.abort();return
    if req.method=='OPTIONS':route.fulfill(status=204,headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'});return
    if path.startswith('/storage/v1/object/authenticated/sentlog-temp/'):
        key=unquote(path.split('/sentlog-temp/',1)[1])
        route.fulfill(status=200,content_type='image/jpeg',headers={'Access-Control-Allow-Origin':'*'},body=blobs[key]);return
    if path.startswith('/storage/v1/object/sentlog-temp/'):
        assert req.method=='POST',req.method
        captured=captured_uploads.pop(req.headers['x-sentlog-test-upload'])
        raw=req.post_data_buffer
        # WebKit's inspector sometimes omits native Blob POST data. The test
        # binding captures the actual Blob bytes before the unchanged fetch.
        if raw is not None:assert raw==captured
        blobs[unquote(path.split('/sentlog-temp/',1)[1])]=captured
        respond(route,{'ok':True});return
    body=json.loads(req.post_data) if req.post_data else None
    if path.endswith('/rpc/sentlog_missing_shared_photos_v1'):
        assert req.method=='POST' and body['p_project_id']==cp['id'],body
        respond(route,[]);return
    if path.endswith('/rpc/sentlog_archive_v1'):
        assert body['p_action']=='list',body
        respond(route,[cp]);return
    if path.endswith('/rpc/sentlog_ack_asset') or path.endswith('/rpc/sentlog_request_photo_v1'):
        respond(route,True);return
    if path.endswith('/rpc/sentlog_ack_photo'):
        # The background photo verifier may finish between explicit sync calls.
        # Accept only acknowledgements for the actual synthetic bytes; production
        # behaviour and validation remain unchanged.
        assert req.method=='POST' and body['p_device_id'] in ('ipad','phone'),body
        asset=next(a for a in assets.values() if a['id']==body['p_asset_id'])
        raw=blobs[asset['storage_path']]
        assert asset['kind']=='photo' and body['p_byte_size']==len(raw)==asset['byte_size'],body
        assert body['p_sha256']==hashlib.sha256(raw).hexdigest()==asset['sha256'],body
        respond(route,True);return
    if path.endswith('/sentlog_devices'):
        device=q.get('id',['eq.device'])[0][3:]
        respond(route,[dict(id=device,active=True)]);return
    if path.endswith('/sentlog_projects'):respond(route,[cp]);return
    if path.endswith('/sentlog_project_snapshots'):
        if req.method=='GET':respond(route,[cloud]);return
        assert req.method=='POST',req.method
        if fail_write:respond(route,dict(message='試験用：通信中断'),503);return
        if race_write:
            race_write=False;cloud=copy.deepcopy(cloud);cloud['revision']+=1
            cloud['payload']['drawings'][0]['state']['shapes'].append(record('third-device'))
        if body['revision']!=cloud['revision']+1:respond(route,dict(message='別端末の変更があります。同期を再確認してください。'),409);return
        cloud=copy.deepcopy(body);writes.append(copy.deepcopy(body));respond(route,[cloud]);return
    if path.endswith('/sentlog_assets'):
        if req.method=='GET':
            if 'client_key' in q:asset_key_reads.append(q['client_key'][0])
            rows=list(assets.values())
            for field in ('client_key','kind','project_id','status','id'):
                term=q.get(field,[None])[0]
                if term and term.startswith('eq.'):rows=[a for a in rows if a.get(field)==term[3:]]
                if term and term.startswith('neq.'):rows=[a for a in rows if a.get(field)!=term[4:]]
                if term and term.startswith('gt.'):rows=[a for a in rows if a.get(field,'')>term[3:]]
            if q.get('order')==['id.asc']:rows.sort(key=lambda a:a['id'])
            respond(route,rows[:min(1000,int(q.get('limit',['1000'])[0]))]);return
        assert req.method in ('POST','PATCH')
        body['id']=body.get('id',str(uuid.uuid4()));assets[body['client_key']]=body;respond(route,[body]);return
    if path.endswith('/sentlog_pdf_requests'):respond(route,[]);return
    unexpected.append((req.method,path,body));respond(route,{},500)

def make_page(browser,name,pack,width=810):
    context_options=dict(viewport=dict(width=width,height=1000),service_workers='block')
    # Use an on-disk profile for WebKit's native Blob/IndexedDB path, matching
    # the installed field app rather than a private ephemeral browser context.
    context=(browser.new_context(**context_options) if browser else
             pw.webkit.launch_persistent_context(str(Path(profiles.name)/name),headless=True,**context_options))
    def capture_upload(source,data):
        key=str(uuid.uuid4());captured_uploads[key]=bytes(data);return key
    context.expose_binding('sentlogTestCaptureUpload',capture_upload)
    seed={WS:json.dumps({'projects':[pack['project']]}),DRAW:json.dumps(pack['drawings'][0]['state']),META:json.dumps(dict(revision=1,local_updated_at=1,fingerprint='pre-v180-baseline',fingerprint_schema=2))}
    init='window.sentlogImporting=true;'+''.join(f'localStorage.setItem({json.dumps(k)},{json.dumps(v)});' for k,v in seed.items())
    init+=f"localStorage.setItem('sentlogCloudSessionV1',JSON.stringify({{access_token:'synthetic',expires_at:Date.now()/1000+3600,user:{{id:'owner',email:'test@example.invalid'}}}}));localStorage.setItem('sentlogCloudDeviceV1',{json.dumps(name)});"
    init+="""const originalFetch=window.fetch.bind(window);window.fetch=async(input,options)=>{
      if(String(input).includes('/storage/v1/object/sentlog-temp/')&&options?.body instanceof Blob){
        const key=await window.sentlogTestCaptureUpload(Array.from(new Uint8Array(await options.body.arrayBuffer())));
        const headers=new Headers(options.headers);headers.set('x-sentlog-test-upload',key);
        return originalFetch(input,{...options,headers});
      }return originalFetch(input,options);
    };"""
    context.add_init_script(init);context.route('**/*',transport)
    page=context.new_page();page.goto(origin+'/sentlog/',wait_until='domcontentloaded');page.wait_for_function("window.SENTLOG_BUILD==='v1.80' && typeof window.sentlogCloudIdle==='function'")
    return context,page
def sync(page):
    page.evaluate('async()=>{window.sentlogImporting=false;await window.sentlogCloudIdle();await window.sentlogArchiveSync();await window.sentlogCloudIdle();window.sentlogImporting=true;}')
def ids(page):return page.evaluate(f"JSON.parse(window.SentlogRecords.getItem('{DRAW}')).shapes.map(s=>s.id)")
def open_merge(page):
    page.locator('#sentlogCloudStatus').click();expect(page.get_by_role('button',name='両方の記録を残して同期',exact=True)).to_be_visible()
def merge_click(page):
    page.get_by_role('button',name='両方の記録を残して同期',exact=True).click()
    page.wait_for_function("!document.querySelector('#sentlogMergePanel button')?.disabled")
def checkpoints(page):return page.evaluate("window.SentlogRecords.keys().filter(k=>k.startsWith('sentlogSyncMergeCheckpointV1:')).map(k=>JSON.parse(window.SentlogRecords.getItem(k)))")
def add_record(page,name):
    page.evaluate("""async s=>{const S=window.SentlogRecords,w=JSON.parse(S.getItem('surveyFieldNoteWorkspaceV1')),d=JSON.parse(S.getItem('surveyFieldNoteDrawingV1:d'));d.shapes.push(s);w.projects[0].updatedAt=Date.now();workspace=w;S.batch([['surveyFieldNoteWorkspaceV1',JSON.stringify(w)],['surveyFieldNoteDrawingV1:d',JSON.stringify(d)]]);await S.settled();} """,record(name))

def seven_page_pdf():
    objects=[b'<< /Type /Catalog /Pages 2 0 R >>',b'<< /Type /Pages /Count 7 /Kids [3 0 R 4 0 R 5 0 R 6 0 R 7 0 R 8 0 R 9 0 R] >>']
    objects += [b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << >> >>']*7
    data=b'%PDF-1.4\n';offsets=[0]
    for number,obj in enumerate(objects,1):offsets.append(len(data));data+=f'{number} 0 obj\n'.encode()+obj+b'\nendobj\n'
    start=len(data);data+=b'xref\n0 10\n0000000000 65535 f \n'
    for offset in offsets[1:]:data+=f'{offset:010} 00000 n \n'.encode()
    return data+f'trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n{start}\n%%EOF'.encode()

def pdf_payload(names,count):
    p=payload(names);p['drawings'][0]['meta'].update(name='16_操作台',sourceType='pdf',fileName='16_操作台.pdf',pageCount=count)
    p['project']['drawings'][0]=copy.deepcopy(p['drawings'][0]['meta'])
    p['drawings'][0]['state'].update(sourceType='pdf',fileName='16_操作台.pdf',pageCount=count)
    return p

def install_real_pdf_engine(page):
    # The production-equivalent build already downloads pinned/hashed PDF.js.
    # Reuse those exact, verified files to avoid flaky external HTTP inside tests.
    pinned={
        'pdf.min.js':('export-pdf.min.js','5b5799e6f8c680663207ac5b42ee14eed2a406fa7af48f50c154f0c0b1566946'),
        'pdf.worker.min.js':('export-pdf.worker.min.js','feabdf309770ed24bba31a5467836cdc8cf639c705af27d52b585b041bb8527b')
    }
    for name,(vendor_name,sha256) in pinned.items():
        target=Path(pdf_runtime.name)/name
        if not target.exists():
            cached=Path(os.getenv('SENTLOG_PDFJS_TEST_RUNTIME','/nonexistent'))/name
            source=cached if cached.exists() else ROOT/'sentlog/vendor'/vendor_name
            if not source.exists():
                raise RuntimeError('Verified PDF.js test asset missing; run the pinned drawing-export build first: '+vendor_name)
            data=source.read_bytes()
            if hashlib.sha256(data).hexdigest()!=sha256:
                raise RuntimeError('PDF.js test asset digest mismatch: '+vendor_name)
            target.write_bytes(data)
    prefix=origin+'/'+Path(pdf_runtime.name).name+'/'
    page.add_script_tag(url=prefix+'pdf.min.js')
    page.evaluate('url=>{window.pdfjsLib.GlobalWorkerOptions.workerSrc=url}',prefix+'pdf.worker.min.js')

try:
    with sync_playwright() as pw:
        engine=os.getenv('SENTLOG_TEST_BROWSER','chromium');opts=dict(headless=True)
        executable=os.getenv('SENTLOG_CHROMIUM_EXECUTABLE','/usr/bin/chromium')
        if engine=='chromium' and os.path.exists(executable):opts.update(executable_path=executable,args=['--no-sandbox'])
        browser=None if engine=='webkit' else getattr(pw,engine).launch(**opts)
        ipad=payload(['common','ipad']);phone=payload(['common','phone'])
        for pack,name in [(ipad,'ipad'),(phone,'phone'),(cloud['payload'],'phone')]:
            pack['drawings'][0]['state']['shapes'][1]['photos']=[dict(id='photo-'+name,name=name+'.jpg',createdAt=1)]
        raw=b'phone-photo';blobs['phone.jpg']=raw
        assets['photo:d:photo-phone']=dict(id='asset-phone',project_id='cloud-p',client_key='photo:d:photo-phone',kind='photo',file_name='phone.jpg',storage_path='phone.jpg',mime_type='image/jpeg',byte_size=len(raw),sha256=hashlib.sha256(raw).hexdigest(),status='uploaded',source_device_id='phone',metadata=dict(drawing_id='d',photo_id='photo-phone'))
        ca,a=make_page(browser,'ipad',ipad);cb,b=make_page(browser,'phone',phone,390)
        a.evaluate("window.SentlogRecords.writeFile('photo:d:photo-ipad',new Blob(['ipad-photo'],{type:'image/jpeg'}))")
        b.evaluate("window.SentlogRecords.writeFile('photo:d:photo-phone',new Blob(['phone-photo'],{type:'image/jpeg'}))")
        sync(a);assert not writes;assert ids(a)==['common','ipad']
        open_merge(a)
        # Storage refusal must precede any in-memory record replacement or network write.
        a.evaluate("()=>{window.savedMergeAtomic=window.SentlogRecords.archiveAtomic;window.SentlogRecords.archiveAtomic=async()=>{throw Error('試験用：保存容量不足')}}")
        merge_click(a);expect(a.locator('#sentlogMergePanel')).to_contain_text('保存容量不足')
        assert ids(a)==['common','ipad'] and not checkpoints(a) and not writes
        a.evaluate('()=>{window.SentlogRecords.archiveAtomic=window.savedMergeAtomic}')
        merge_click(a);a.wait_for_function("JSON.parse(window.SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).shapes.length===3")
        assert set(ids(a))=={'common','phone','ipad'}
        saved=checkpoints(a);assert len(saved)==1
        assert len(saved[0]['local']['drawings'][0]['state']['shapes'])==2 and len(saved[0]['remote']['drawings'][0]['state']['shapes'])==2
        # Failure after local commit leaves the merged records and checkpoint on disk.
        fail_write=True;sync(a);assert cloud['revision']==2;assert len(ids(a))==3
        fail_write=False;sync(a);assert len(cloud['payload']['drawings'][0]['state']['shapes'])==3
        assert a.evaluate("async()=>{const b=await getDBFile('photo:d:photo-ipad');return await b.text()}")=='ipad-photo'
        assert a.evaluate("async()=>{const b=await getDBFile('photo:d:photo-phone');return await b.text()}")=='phone-photo'
        sync(b);open_merge(b);merge_click(b);sync(b);assert set(ids(b))==set(ids(a))
        assert len(checkpoints(b))==1 and len(cloud['payload']['drawings'][0]['state']['shapes'])==3
        # After first repair both devices have a real ancestor. Independent field work merges automatically.
        add_record(a,'next-ipad');add_record(b,'next-phone');sync(a);sync(b);sync(a)
        assert set(ids(a))==set(ids(b))=={'common','phone','ipad','next-ipad','next-phone'}
        # A third writer racing the upload is rejected by the revision guard, then merged on retry.
        add_record(a,'racing-ipad');race_write=True;sync(a);sync(a);sync(b)
        assert set(ids(a))==set(ids(b)) and {'third-device','racing-ipad'}<=set(ids(a))
        # Atomic commit checks drawing records, not just project timestamps.
        result=a.evaluate("""async()=>{const S=SentlogRecords,k='surveyFieldNoteDrawingV1:d',before=S.getItem(k),w=S.getItem('surveyFieldNoteWorkspaceV1');try{await S.archiveAtomic({writes:[[k,'{}']],deleteFiles:[],expectedWorkspace:w,expectedRecords:[[k,'stale']]});return false;}catch(e){return S.getItem(k)===before}}""")
        assert result
        # Checkpoint and merged data survive closing/reopening a browser tab.
        expected=set(ids(a));a.reload();a.wait_for_function("window.SENTLOG_BUILD==='v1.80'");assert set(ids(a))==expected and checkpoints(a)
        (ROOT/'test-results').mkdir(exist_ok=True);b.screenshot(path=str(ROOT/'test-results/sync-merge-phone.png'),full_page=True)
        assert b.evaluate('document.documentElement.scrollWidth<=innerWidth')
        ca.close();cb.close()
        # Genuine same-record edits remain visible and unchanged, even on explicit preserve.
        cloud=dict(revision=2,payload=payload(['common']),updated_at='2026-10-19T00:00:00Z');cloud['payload']['drawings'][0]['state']['shapes'][0]['memo']='共有側の説明'
        pack=payload(['common']);pack['drawings'][0]['state']['shapes'][0]['memo']='iPad側の説明';before=len(writes)
        cc,c=make_page(browser,'conflicting-ipad',pack,390);sync(c);open_merge(c);merge_click(c)
        expect(c.locator('#sentlogMergePanel')).to_contain_text('同じ記録')
        assert c.evaluate("JSON.parse(SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).shapes[0].memo")=='iPad側の説明'
        assert cloud['payload']['drawings'][0]['state']['shapes'][0]['memo']=='共有側の説明'
        assert len(writes)==before and not checkpoints(c)
        assert not unexpected,unexpected
        # Record selection is deliberate; a stale preview must never be applied.
        expect(c.get_by_role('button',name='選んだ内容で同期')).to_be_disabled()
        c.locator('#sentlogRecordReview').scroll_into_view_if_needed()
        c.screenshot(path=str(ROOT/'test-results/sync-record-review-phone.png'),full_page=True)
        assert c.evaluate('document.documentElement.scrollWidth<=innerWidth')
        c.locator('#sentlogRecordReview select').select_option('remote')
        cloud['revision']+=1;cloud['payload']['drawings'][0]['state']['shapes'][0]['memo']='確認中に更新された共有側の説明'
        c.get_by_role('button',name='選んだ内容で同期').click()
        expect(c.locator('#sentlogMergePanel')).to_contain_text('確認中に記録が更新')
        assert len(writes)==before and not checkpoints(c)
        merge_click(c);c.locator('#sentlogRecordReview select').select_option('remote')
        add_record(c,'new-local-during-review')
        c.get_by_role('button',name='選んだ内容で同期').click()
        expect(c.locator('#sentlogMergePanel')).to_contain_text('確認中に記録が更新')
        assert len(writes)==before and not checkpoints(c)
        merge_click(c);c.locator('#sentlogRecordReview select').select_option('remote')
        c.get_by_role('button',name='選んだ内容で同期').click()
        c.wait_for_function("JSON.parse(SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).shapes[0].memo==='確認中に更新された共有側の説明'")
        assert checkpoints(c)[0]['local']['drawings'][0]['state']['shapes'][0]['memo']=='iPad側の説明'
        assert checkpoints(c)[0]['recordChoices']
        assert 'new-local-during-review' in ids(c)
        sync(c)
        cc.close()
        # Reported case: same original PDF, stale 1-page metadata vs seven pages.
        # Real PDF.js and native Blob/IndexedDB are used in both engines.
        raw=seven_page_pdf();assets.clear();blobs.clear();before=len(writes)
        cloud=dict(revision=2,payload=pdf_payload(['common','phone'],7),updated_at='2026-10-19T00:00:00Z')
        pack=pdf_payload(['common','ipad'],1);pack['drawings'][0]['state']['shapes'][1]['page']=7
        assets['drawing:d']=dict(id='asset-pdf',project_id='cloud-p',client_key='drawing:d',kind='drawing',file_name='16_操作台.pdf',storage_path='original.pdf',mime_type='application/pdf',byte_size=len(raw),sha256='0'*64,status='storage_deleted',source_device_id='phone',metadata=dict(drawing_id='d',source_type='pdf'))
        cd,d=make_page(browser,'pdf-count-ipad',pack);install_real_pdf_engine(d)
        d.evaluate("bytes=>SentlogRecords.writeFile('background:d',new Blob([new Uint8Array(bytes)],{type:'application/pdf'}))",list(raw))
        sync(d);open_merge(d);merge_click(d)
        expect(d.locator('#sentlogMergePanel')).to_contain_text('図面原本の一致を確認できません')
        assert not checkpoints(d) and len(writes)==before and ids(d)==['common','ipad']
        assets['drawing:d']['sha256']=hashlib.sha256(raw).hexdigest()
        # A snapshot can arrive before a replacement PDF finishes uploading.
        # Matching an older asset hash must not overwrite the new page count.
        cloud['payload']=pdf_payload(['common','phone'],8)
        merge_click(d);expect(d.locator('#sentlogMergePanel')).to_contain_text('共有側のページ数とPDF原本が一致しません')
        assert not checkpoints(d) and len(writes)==before and ids(d)==['common','ipad']
        cloud['payload']=pdf_payload(['common','phone'],7)
        merge_click(d);d.wait_for_function("JSON.parse(SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).pageCount===7")
        assert set(ids(d))=={'common','phone','ipad'}
        assert d.evaluate("JSON.parse(SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).shapes.find(s=>s.id==='ipad').page")==7
        saved=checkpoints(d);assert saved[0]['local']['drawings'][0]['state']['pageCount']==1 and saved[0]['remote']['drawings'][0]['state']['pageCount']==7
        assert d.evaluate("JSON.parse(SentlogRecords.getItem('surveyFieldNoteWorkspaceV1')).projects[0].drawings[0].pageCount")==7
        assert d.evaluate("async()=>Array.from(new Uint8Array(await(await getDBFile('background:d')).arrayBuffer()))")==list(raw)
        sync(d);assert cloud['payload']['drawings'][0]['state']['pageCount']==7 and len(writes)>before
        assert not unexpected,unexpected
        cd.close()
        # Production-sized project: the original and a photo's identity fall
        # beyond the API's 1,000-row cap. Use native image/IndexedDB bytes.
        assets.clear();blobs.clear();asset_key_reads.clear();before=len(writes)
        raw=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6YY0AAAAASUVORK5CYII=')
        pack=payload(['common','ipad']);remote=payload(['common','phone'])
        for p in (pack,remote):
            p['drawings'][0]['meta'].update(name='護岸4',sourceType='image',fileName='image.png',pageCount=1)
            p['project']['drawings'][0]=copy.deepcopy(p['drawings'][0]['meta'])
            p['drawings'][0]['state'].update(sourceType='image',fileName='image.png',pageCount=1)
            p['drawings'][0]['state']['shapes'][0]['photos']=[dict(id='late-photo',name='photo.jpg',createdAt=1)]
        cloud=dict(revision=2,payload=remote,updated_at='2026-10-20T00:00:00Z')
        for n in range(1100):
            key=f'photo:other:{n}'
            assets[key]=dict(id=f'asset-{n:05}',project_id='cloud-p',client_key=key,kind='photo',status='storage_deleted',metadata={})
        assets['drawing:d']=dict(id='zz-drawing',project_id='cloud-p',client_key='drawing:d',kind='drawing',file_name='image.png',storage_path='image.png',mime_type='image/png',byte_size=len(raw),sha256=hashlib.sha256(raw).hexdigest(),status='storage_deleted',source_device_id='ipad',metadata=dict(drawing_id='d',source_type='image'))
        photo=b'late verified photo'
        assets['photo:d:late-photo']=dict(id='zz-photo',project_id='cloud-p',client_key='photo:d:late-photo',kind='photo',file_name='photo.jpg',storage_path='late.jpg',mime_type='image/jpeg',byte_size=len(photo),sha256='0'*64,status='storage_deleted',source_device_id='ipad',metadata=dict(drawing_id='d',photo_id='late-photo'))
        assert 'drawing:d' not in [a['client_key'] for a in list(assets.values())[:1000]]
        ce,e=make_page(browser,'many-assets-ipad',pack)
        e.evaluate("bytes=>SentlogRecords.writeFile('background:d',new Blob([new Uint8Array(bytes)],{type:'image/png'}))",list(raw))
        e.evaluate("bytes=>SentlogRecords.writeFile('photo:d:late-photo',new Blob([new Uint8Array(bytes)],{type:'image/jpeg'}))",list(photo))
        sync(e);open_merge(e);merge_click(e)
        expect(e.locator('#sentlogMergePanel')).to_contain_text('同じ写真IDの内容が異なります')
        assert ids(e)==['common','ipad'] and not checkpoints(e) and len(writes)==before
        assets['photo:d:late-photo']['sha256']=hashlib.sha256(photo).hexdigest()
        merge_click(e);e.wait_for_function("JSON.parse(SentlogRecords.getItem('surveyFieldNoteDrawingV1:d')).shapes.length===3")
        assert set(ids(e))=={'common','phone','ipad'} and len(checkpoints(e))==1
        assert e.evaluate("async()=>Array.from(new Uint8Array(await(await getDBFile('background:d')).arrayBuffer()))")==list(raw)
        assert e.evaluate("async()=>Array.from(new Uint8Array(await(await getDBFile('photo:d:late-photo')).arrayBuffer()))")==list(photo)
        sync(e);assert {s['id'] for s in cloud['payload']['drawings'][0]['state']['shapes']}=={'common','phone','ipad'}
        assert not asset_key_reads,asset_key_reads
        assert not unexpected,unexpected
        ce.close()
        if browser:browser.close()
        print('PASS two-device live app: conflict repair, native checkpoints, both photo blobs, automatic next edits, stale-revision race, storage/network failure, reload, true-conflict stop, phone layout')
        print('PASS real seven-page PDF: wrong original blocked, stale count reconciled, page-7 records and original bytes retained, original counts checkpointed, cloud upload successful')
        print('PASS 1,102 assets: image and photo past API cap verified, late photo mismatch blocked, both devices records merged, original blobs retained')
        print('PASS explicit phone record review: selection required, stale remote/local choices blocked, chosen body and both record sets retained, original versions checkpointed')
finally:
    server.shutdown();server.server_close()
    profiles.cleanup()
    pdf_runtime.cleanup()
