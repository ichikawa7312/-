"""Two upload-only field browsers and a designated PC with native IndexedDB and OPFS."""
import argparse
import functools
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from playwright.sync_api import sync_playwright

OWNER = '10000000-0000-4000-8000-000000000001'
PC = '10000000-0000-4000-8000-000000000002'
PROJECT = '10000000-0000-4000-8000-000000000003'
OLD_DEVICE = '20000000-0000-4000-8000-000000000099'


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class Relay:
    def __init__(self, site):
        self.site = site
        self.parts = {}
        self.events = []
        self.offers = []
        self.fail = False
        self.refreshed = set()

    def route(self, route, device, office):
        req = route.request
        if req.url.startswith(self.site) or req.url.startswith(('data:', 'blob:')):
            return route.continue_()
        if '.supabase.co/' not in req.url:
            return route.abort()
        path = urlparse(req.url).path
        headers = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
                   'access-control-allow-methods': 'GET, POST, OPTIONS'}
        def send(value):
            route.fulfill(headers=headers, content_type='application/json', body=json.dumps(value))
        if req.method == 'OPTIONS':
            return send(None)
        if path.endswith('/auth/v1/token'):
            assert req.post_data_json['refresh_token'] == 'fixture-refresh'
            self.refreshed.add(device)
            return send(dict(access_token='fresh-token', refresh_token='fresh-refresh',expires_in=3600,user=dict(id=OWNER)))
        if path.endswith('sentlog_pc_intake_receiver_v1'):
            return send(dict(receiver=PC, active=True))
        if path.endswith('sentlog_devices'):
            return send([dict(id=device, owner_id=OWNER, active=True)])
        if path.endswith('sentlog_projects'):
            query = parse_qs(urlparse(req.url).query)
            assert query['owner_id'] == ['eq.'+OWNER]
            key = query['client_key'][0].removeprefix('eq.')
            return send([dict(client_key=key, id=PROJECT, status='active')])
        if path.endswith('sentlog_pc_intake_v1'):
            assert req.post_data_json['p_action'] in ('catalog', 'pending', 'pendingPhotos')
            return send([])
        if '/storage/v1/object/' in path:
            key = path.replace('/authenticated/', '/')
            if req.method == 'POST':
                assert not office
                if self.fail:
                    return route.abort('internetdisconnected')
                data = req.post_data_buffer
                if key in self.parts:
                    assert self.parts[key] == data
                    return route.fulfill(status=409, headers=headers, content_type='application/json', body='{"error":"Duplicate"}')
                self.parts[key] = data
                return send({})
            return route.fulfill(headers=headers, content_type='application/octet-stream', body=self.parts[key])
        assert path.endswith('sentlog_pc_batch_v1'), path
        body = req.post_data_json
        cmd, doc = body['p_action'], body['p_data']
        self.events.append((device, cmd))
        if cmd in ('head', 'offer'):
            assert not office and body['p_device_id'] == device
            match = [e for e in self.offers if (e['sender'], e['project_key'], e['drawing_key']) ==
                     (device, doc['projectKey'], doc['drawingId'])]
            last = match[-1] if match else {}
            if cmd == 'offer' and last.get('digest') != doc['digest']:
                assert doc.get('parent') == last.get('seq')
                last = dict(seq=len(self.offers)+1, sender=device, project_key=doc['projectKey'],
                            drawing_key=doc['drawingId'], project_name=doc['projectName'], drawing_name=doc['drawingName'],
                            digest=doc['digest'], bytes=doc['bytes'], prior_digest=last.get('digest'),
                            prior_bytes=last.get('bytes'), received=False)
                self.offers.append(last)
            return send(dict(seq=last.get('seq'), digest=last.get('digest'), received=last.get('received', False)))
        assert office and doc['receiverKey'] == 'a'*64
        if cmd == 'list':
            return send([e for e in self.offers if not e['received'] and e['seq'] > doc['after'] and
                         all(v['received'] for v in self.offers if v['seq'] < e['seq'] and
                             (v['sender'], v['project_key'], v['drawing_key']) == (e['sender'], e['project_key'], e['drawing_key']))][:50])
        assert cmd == 'ack'
        event = self.offers[doc['seq']-1]
        assert event['digest'] == doc['digest']
        event['received'] = True
        return send(True)


SEED = """async ({role})=>{
 const s=SentlogRecords;
 const meta=id=>({id,name:'東側',fileName:'east.png',sourceType:'image',pageCount:1,createdAt:1});
 const projects=[{id:'known',name:'現場',drawings:[meta('east')],createdAt:1}];
 if(role==='ipad')projects.push({id:'new',name:'追加案件',drawings:[meta('second')],createdAt:1},
   {id:'empty',name:'空の案件',drawings:[],createdAt:1});
 const records=[[WORKSPACE_KEY,JSON.stringify({projects})]];
 const line=id=>({id,recordKind:'drawing-memo',kind:'memo',memoType:'line',page:1,points:[{x:2,y:3},{x:7,y:8}],memo:id,photos:[]});
 for(const p of projects)for(const d of p.drawings){
   const state={...freshDrawingState(p.name),sourceType:'image',fileName:'east.png',shapes:[line(role+'-'+d.id)]};
   if(role==='ipad'&&d.id==='second')state.shapes[0].photos=[{id:'photo',name:'photo.jpg'}];
   records.push([drawingStorageKey(d.id),JSON.stringify(state)]);
   await s.writeFile('background:'+d.id,new Blob([new Uint8Array([1,2,3])],{type:'image/png'}));
 }
 s.batch(records);await s.settled();
 if(role==='ipad'){
   const shared=new Blob([new Uint8Array([1,3,5])],{type:'image/jpeg'});
   await s.writeFile('photo:second:photo',shared);
   await SentlogOriginalPhotos.stageOriginal('second','photo',new Blob(['full-original'],{type:'image/jpeg'}),{originalName:'写真.jpg'});
 }
 if(role==='office'){
   const folder=await navigator.storage.getDirectory();
   const db=await new Promise((res,rej)=>{const q=indexedDB.open('sentlog-pc-sync',1);
     q.onupgradeneeded=()=>q.result.createObjectStore('kv');q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);});
   await new Promise((res,rej)=>{const tx=db.transaction('kv','readwrite');tx.objectStore('kv').put(folder,'root');tx.oncomplete=res;tx.onerror=rej;});db.close();
 }
}"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--built-root', type=Path, default=Path('.'))
    parser.add_argument('--executable-path')
    args = parser.parse_args()
    server = ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(args.built_root.resolve())))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    site = f'http://127.0.0.1:{server.server_port}'
    relay = Relay(site)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=args.executable_path, args=['--no-sandbox'])
            pages = []
            for number, role in enumerate(('office', 'ipad', 'iphone'), 1):
                device = f'20000000-0000-4000-8000-{number:012}'
                ctx = browser.new_context(user_agent={'office':'Windows Edge','ipad':'iPad','iphone':'iPhone'}[role],
                                          service_workers='block')
                ctx.route('**/*', (lambda dev, pc: lambda r: relay.route(r, dev, pc))(device, role == 'office'))
                ctx.add_init_script(f"""Date.now=((now)=>()=>now()+(window.fixtureClockOffset||0))(Date.now.bind(Date));
                  localStorage.setItem('sentlogCloudSessionV1',JSON.stringify({{
                  user:{{id:'{OWNER}'}},access_token:'fixture',refresh_token:'fixture-refresh',expires_at:Date.now()/1000+3600}}));
                  localStorage.setItem('sentlogCloudDeviceV1','{device}');""")
                if role == 'office':
                    ctx.add_init_script(f"""localStorage.setItem('sentlogPcWebDeviceV1','{PC}');
                      localStorage.setItem('sentlogPcIntakeReceiptKey:{OWNER}:{PC}','{'a'*64}');""")
                p = ctx.new_page()
                p.goto(site+'/sentlog/')
                p.wait_for_selector('[data-sentlog-pc-intake-status]')
                p.evaluate(SEED, dict(role=role))
                pages.append(p)
            office, ipad, iphone = pages
            prior = iphone.evaluate('''async ([ownerId,projectId,deviceId])=>{
              const s=SentlogRecords,j=s.deltaJournal,scope={ownerId,projectId,deviceId},localProjectId='known';
              const staged=await j.begin({scope,localProjectId,actor:{deviceId,deviceName:'以前のiPhone登録'},serverRevision:1});
              await j.activate({scope,localProjectId,baselineId:'old-baseline',baselineSnapshot:staged.snapshot});
              const key=drawingStorageKey('east'),state=JSON.parse(s.getItem(key));
              state.shapes[0].memo='以前の登録で書いた線';state.shapes[0].photos=[{id:'missing',name:'以前の現場写真'}];s.setItem(key,JSON.stringify(state));await s.flush();
              return [await j.readBindingState(localProjectId),await j.pending({scope,localProjectId})];
            }''', [OWNER, PROJECT, OLD_DEVICE])
            assert prior[1]['durableCount'] > 0, 'Expected a native pending edit under the old registration'
            for field in (ipad, iphone):
                field.locator('[data-sentlog-pc-intake-status]').click()
                if field is ipad:
                    # Expire the open panel's credential without changing account, receiver, or clock timers.
                    field.evaluate("window.fixtureClockOffset=3550000")
                    relay.fail = True
                    field.get_by_text('この端末の全案件を会社PCへ送信', exact=True).click()
                    field.wait_for_function("document.querySelector('dialog[open] [role=status]').textContent.includes('保留')")
                    assert relay.refreshed, 'The active upload must survive a verified token refresh'
                    relay.fail = False
                    field.reload()
                    field.wait_for_selector('[data-sentlog-pc-intake-status]')
                    field.locator('[data-sentlog-pc-intake-status]').click()
                field.get_by_text('この端末の全案件を会社PCへ送信', exact=True).click()
                field.wait_for_function("document.querySelector('dialog[open] [role=status]').textContent.includes('送信が完了')")
                before = len(relay.offers)
                field.get_by_text('この端末の全案件を会社PCへ送信', exact=True).click()
                field.wait_for_function("!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='この端末の全案件を会社PCへ送信').disabled")
                assert len(relay.offers) == before
                if field is iphone:
                    field.locator('summary', has_text='前回の一括送信結果').click()
                    field.wait_for_function("document.querySelector('[data-batch-report]').textContent.includes('1 ／ 1')")
                    assert '現場 ／ 東側　写真本体なし 1件' in field.locator('[data-batch-report]').inner_text()
                    after = field.evaluate('''async ([ownerId,projectId,deviceId])=>{
                      const j=SentlogRecords.deltaJournal;
                      return [await j.readBindingState('known'),await j.pending({scope:{ownerId,projectId,deviceId},localProjectId:'known'})];
                    }''', [OWNER, PROJECT, OLD_DEVICE])
                    assert prior == after, 'Read-only sending must preserve the old binding and pending rows'
                    # Different owners/projects and unavailable PDF originals remain visible after a restart.
                    field.evaluate("""async ([ownerId,projectId,deviceId])=>{
                      const s=SentlogRecords,j=s.deltaJournal,ws=SentlogPcIntakeRecords.workspace();
                      const drawings=Array.from({length:6},(_,i)=>({id:'no-source-'+i,name:'元図面'+i,sourceType:'pdf',createdAt:1}));
                      ws.projects.push({id:'no-source',name:'不足',drawings,createdAt:1});
                      for(const id of ['other-owner','other-project'])ws.projects.push({id,name:id,drawings:[],createdAt:1});
                      s.batch([[WORKSPACE_KEY,JSON.stringify(ws)],...drawings.map(d=>[drawingStorageKey(d.id),
                        JSON.stringify({...freshDrawingState('不足'),sourceType:'pdf',shapes:[]})])]);
                      await s.settled();
                      for(const localProjectId of ['other-owner','other-project']){
                        const scope={ownerId,projectId,deviceId};
                        if(localProjectId==='other-owner')scope.ownerId='10000000-0000-4000-8000-000000000088';
                        else scope.projectId='10000000-0000-4000-8000-000000000077';
                        await j.begin({scope,localProjectId,actor:{deviceId,deviceName:'旧登録'},serverRevision:1});
                      }
                    }""", [OWNER, PROJECT, OLD_DEVICE])
                    before_parts = len(relay.parts)
                    field.get_by_text('この端末の全案件を会社PCへ送信', exact=True).click()
                    field.wait_for_function("document.querySelector('[data-batch-report]').textContent.includes('保留 8件')")
                    field.reload()
                    field.locator('[data-sentlog-pc-intake-status]').click()
                    field.locator('summary', has_text='前回の一括送信結果').click()
                    field.wait_for_function("document.querySelector('[data-batch-report]').textContent.includes('保留 8件')")
                    report = field.locator('[data-batch-report]').inner_text()
                    assert all('元図面'+str(i) in report for i in range(6)), report
                    assert '保存時のログイン先が違う' in report and '案件登録が一致しない' in report, report
                    assert len(relay.offers) == before and len(relay.parts) == before_parts
                field.context.close()
            assert len(relay.offers) == 4
            office.locator('[data-sentlog-pc-intake-status]').click()
            office.get_by_text('現場記録を受信', exact=True).click()
            office.wait_for_function("JSON.parse(SentlogRecords.getItem(drawingStorageKey('east'))).shapes.length===3")
            assert office.evaluate("JSON.parse(SentlogRecords.getItem(drawingStorageKey('east'))).shapes.find(r=>r.id==='iphone-east').memo") == '以前の登録で書いた線'
            assert office.evaluate("SentlogPcIntakeRecords.workspace().projects.length") == 1
            assert office.locator('dialog input[type=checkbox]').count() == 2
            # An already-running full receive must yield to the explicit selection.
            receive = office.get_by_text('現場記録を受信', exact=True)
            office.wait_for_function("!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='現場記録を受信').disabled")
            replay = next(e for e in relay.offers if e['received'] and e['drawing_key']=='east')
            replay['received'] = False
            office.evaluate('''()=>{
              const fetchNow=window.fetch;
              window.fetch=async (url,options)=>{
                if(String(url).endsWith('/rpc/sentlog_pc_batch_v1')&&JSON.parse(options.body).p_action==='list'){
                  window.fetch=fetchNow;
                  await new Promise(resolve=>window.releaseList=resolve);
                }
                return fetchNow(url,options);
              };
            }''')
            receive.click()
            office.wait_for_function("typeof releaseList==='function'")
            office.get_by_text('すべて選択', exact=True).click()
            office.get_by_text('選んだ案件・図面を追加', exact=True).click()
            office.wait_for_function("document.querySelector('dialog [role=status]').textContent.includes('2件を受け付け')")
            office.evaluate("releaseList()")
            office.wait_for_function("document.querySelector('dialog[open] [role=status]').textContent.includes('2件追加')")
            assert not replay['received'], 'An explicit addition must go before the rest of the full receive'
            receive.click()
            office.wait_for_function("!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='現場記録を受信').disabled")
            assert all(e['received'] for e in relay.offers)
            office.reload()
            office.wait_for_selector('[data-sentlog-pc-intake-status]')
            actual = office.evaluate("""async()=>{
              await sentlogAppReady;await SentlogRecords.ensureDrawingLoaded('second');
              return [SentlogPcIntakeRecords.workspace().projects.length,
                JSON.parse(SentlogRecords.getItem(drawingStorageKey('second'))).shapes[0].id,
                (await getDBFile('photo:second:photo')).size,await (await SentlogOriginalPhotos.getOriginal('second','photo')).text()];
            }""")
            assert actual == [3,'ipad-second',3,'full-original'], actual
            print('PASS offline retry, two send-only clients, merged known sheet, explicit PC review, empty project, original and shared photo, durable reopen')
            browser.close()
    finally:
        server.shutdown()


if __name__ == '__main__':
    main()
