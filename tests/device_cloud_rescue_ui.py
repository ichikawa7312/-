"""Real sender and separate Chromium receiver. Storage HTTP and file picker use fixtures."""
import json
import os
import sys
import tempfile
import threading
import zipfile
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, ROOT, SEED, READONLY
from http.server import ThreadingHTTPServer

sys.path.insert(0, str(ROOT))
from tools.verify_device_backup import verify

OWNER = '11111111-1111-4111-8111-111111111111'
BUCKET = 'sentlog-device-rescue-v1'
BASE = 'https://wiulvaqixphuobdielyy.supabase.co'
BLOCK = 4 * 1024 * 1024


class StorageHTTP(Handler):
    def reply(self, code, body, mime='application/json'):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def api(self):
        path = unquote(urlsplit(self.path).path)
        if not path.startswith('/storage/v1/object/'):
            return False
        assert self.headers.get('Authorization') == 'Bearer fixture'
        key = path.removeprefix('/storage/v1/object/')
        if os.getenv('RESCUE_TRACE'):
            print(self.command, key, flush=True)
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        server = self.server
        if key == 'list/' + BUCKET:
            args = json.loads(body)
            prefix = args['prefix'] + '/'
            assert prefix.startswith(OWNER + '/')
            rows = [{'id': k, 'name': k[len(prefix):], 'metadata': {'size': len(v)}}
                    for k, v in sorted(server.files.items())
                    if k.startswith(prefix) and '/' not in k[len(prefix):]]
            self.reply(200, rows[args['offset']:args['offset'] + args['limit']])
        elif self.command == 'DELETE':
            assert key == BUCKET
            paths = json.loads(body)['prefixes']
            if server.fail_cleanup and any('/parts/' in p for p in paths):
                server.fail_cleanup = False
                self.reply(403, {'code': 'fixture_stop'})
                return True
            for name in paths:
                assert name.startswith(OWNER + '/')
                server.files.pop(name, None)
            self.reply(200, [])
        elif self.command == 'GET':
            if key.startswith('info/authenticated/' + BUCKET + '/'):
                key = key.removeprefix('info/authenticated/' + BUCKET + '/')
                assert key.startswith(OWNER + '/')
                server.info_requests.append(key)
                if key not in server.files:
                    # Production Storage returns HTTP 400, not 404, for missing
                    # authenticated-info objects. This must trigger upload.
                    self.reply(400, {'message': 'Object not found'})
                else:
                    self.reply(200, {'size': len(server.files[key])})
                return True
            key = key.removeprefix('authenticated/' + BUCKET + '/')
            assert key.startswith(OWNER + '/')
            if key == server.fail_get:
                self.reply(403, {'code': 'fixture_stop'})
            elif key not in server.files:
                self.reply(404, {})
            else:
                server.downloads.append(key)
                self.reply(200, server.files[key], 'application/octet-stream')
        else:
            assert key.startswith(BUCKET + '/' + OWNER + '/')
            key = key.removeprefix(BUCKET + '/')
            if '/parts/' in key and server.interrupt and any('/parts/' in k for k in server.files):
                self.reply(403, {'code': 'fixture_stop'})
            elif key in server.files:
                self.reply(409, {'error': 'Duplicate'})
            else:
                server.files[key] = body
                server.uploads.append(key)
                self.reply(200, {'Key': key})
        return True

    def do_GET(self):
        if self.api():
            return
        # Exercise actual fetch/CSP without permitting contact with production.
        path = urlsplit(self.path).path
        if path in ('/sentlog/device-cloud-rescue.html', '/sentlog/device-cloud-rescue.js'):
            content = (ROOT / path.lstrip('/')).read_text().replace(BASE, self.server.origin)
            self.reply(200, content.encode(), 'text/html' if path.endswith('html') else 'text/javascript')
        else:
            super().do_GET()

    def do_POST(self):
        assert self.api()

    def do_DELETE(self):
        assert self.api()


def idle(page):
    page.locator("#stop[hidden]").wait_for(state="attached", timeout=180000)
    return page.locator('#status').text_content()


def session(page):
    page.evaluate("""owner=>localStorage.setItem('sentlogCloudSessionV1',JSON.stringify({
        access_token:'fixture',user:{id:owner},expires_at:Date.now()/1000+3600}))""", OWNER)


def run(engine):
    server = ThreadingHTTPServer(('127.0.0.1', 0), StorageHTTP)
    server.origin = 'http://127.0.0.1:' + str(server.server_port)
    server.files, server.uploads, server.downloads, server.info_requests = {}, [], [], []
    server.interrupt, server.fail_get, server.fail_cleanup = True, None, False
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
            options = {'executable_path': os.environ['RESCUE_CHROMIUM']} if os.getenv('RESCUE_CHROMIUM') else {}
            sender = getattr(pw, engine).launch_persistent_context(str(Path(tmp) / 'sender'), headless=True, **(options if engine == 'chromium' else {}))
            receiver = pw.chromium.launch(**options)
            mobile = sender.new_page()
            if os.getenv('RESCUE_TRACE'):
                mobile.on('console', lambda msg: print('sender console', msg.type, msg.text[:240], flush=True))
                mobile.on('pageerror', lambda err: print('sender error', str(err)[:240], flush=True))
                mobile.on('requestfailed', lambda req: print('sender request failed', req.url, req.failure, flush=True))
            mobile.goto(server.origin + '/sentlog/device-backup.html')
            mobile.evaluate(SEED)
            mobile.evaluate("""async () => {
                localStorage.setItem('sentlogReplaceBackupV1:old','old drawing');
                const db=await new Promise((r,j)=>{const q=indexedDB.open('surveyFieldNoteDB');q.onsuccess=()=>r(q.result);q.onerror=j;});
                const data=new Uint8Array(10*1024*1024);
                for(let i=0;i<data.length;i++)data[i]=((i>>>19)+i)%251;
                await new Promise((r,j)=>{const t=db.transaction('files','readwrite');
                  t.objectStore('files').put(new Blob([data]),'photo:未送信の現場写真');t.oncomplete=r;t.onabort=j;});
                db.close();
            }""")
            before = mobile.evaluate(READONLY)
            session(mobile)
            mobile.get_by_text('全データをクラウド経由でPCに退避').click()
            mobile.locator('#device').fill('fixture iPad')
            mobile.locator('#send').click()
            assert '403' in idle(mobile), mobile.locator('#status').text_content()
            assert not any('/ready/' in k for k in server.files)
            first = next(k for k in server.files if '/parts/' in k)
            assert len(server.files[first]) == BLOCK
            # Simulate the PWA closing and the user returning to the same storage.
            mobile.reload()
            server.interrupt = False
            mobile.locator('#send').click()
            assert 'クラウド退避が完了' in idle(mobile), mobile.locator('#status').text_content()
            assert server.uploads.count(first) == 1
            assert first in server.info_requests
            assert not any('/parts/' in k for k in server.files if '/ready/' in k)
            assert before == mobile.evaluate(READONLY)
            assert not await_opfs(mobile)
            ready_key = next(k for k in server.files if '/ready/' in k)
            ready = json.loads(server.files[ready_key])
            meta_key = next(k for k in server.files if k.endswith(ready['pages'][0] + '.json'))
            inventory = json.loads(server.files[meta_key])
            second = next(k for k in server.files if k.endswith(inventory[1]['hash'] + '.bin'))
            pc = receiver.new_page()
            pc.goto(server.origin + '/sentlog/device-cloud-rescue.html')
            session(pc)
            pc.evaluate("""() => {window.showSaveFilePicker=async()=>{
              const dir=await navigator.storage.getDirectory();return dir.getFileHandle('result.zip',{create:true});};}""")
            pc.locator('#list').click()
            assert '選んで' in idle(pc)
            assert 'fixture iPad' in pc.locator('#archives').text_content()
            server.fail_get = second
            pc.locator('#save').click()
            assert '403' in idle(pc) and pc.locator('#clean').is_hidden()
            assert pc.evaluate("async()=> (await (await (await navigator.storage.getDirectory()).getFileHandle('result.zip')).getFile()).size") == BLOCK
            server.fail_get = None
            downloads = len(server.downloads)
            # A corrupted transfer must fail before it touches the verified prefix.
            original = server.files[second]
            server.files[second] = bytes([original[0] ^ 1]) + original[1:]
            pc.locator('#save').click()
            assert '一致しません' in idle(pc) and pc.locator('#clean').is_hidden()
            server.files[second] = original
            pc.locator('#save').click()
            assert '全バイトの内容照合が完了' in idle(pc)
            assert first not in server.downloads[downloads:]
            with pc.expect_download() as dl:
                pc.evaluate("""async()=>{const f=await (await(await navigator.storage.getDirectory()).getFileHandle('result.zip')).getFile();
                    const a=document.createElement('a');a.href=URL.createObjectURL(f);a.download='result.zip';a.click();}""")
            output = Path(tmp) / 'result.zip'
            dl.value.save_as(output)
            report = verify(output)
            with zipfile.ZipFile(output) as archive:
                assert 'PRIVATE_調査コメント' in archive.read('コメント・損傷一覧.csv').decode()
                assert b'sentlogReplaceBackupV1:old' in archive.read('local-storage.json')
                assert b'sentlogCloudSessionV1' not in archive.read('local-storage.json')
                data = [archive.read(n) for n in archive.namelist() if n.endswith('.bin')]
                assert b'%PDF-1.7' in data and bytes(range(1, 8)) in data and any(b'ENTITIES' in b for b in data)
                assert any(len(b) == 10*1024*1024 for b in data)
                records = ''.join(archive.read(n).decode() for n in archive.namelist() if n.startswith('databases/') and n.endswith('.json'))
                assert 'PRIVATE_未送信の追記' in records and 'PRIVATE_案件' in records and 'PRIVATE_図面' in records
            # Refuse cleanup if the previously verified PC file was changed.
            pc.evaluate("""async()=>{const h=await(await navigator.storage.getDirectory()).getFileHandle('result.zip');
                const w=await h.createWritable({keepExistingData:true});await w.write(new Uint8Array([255]));await w.close();}""")
            pc.on('dialog', lambda dialog: dialog.accept())
            pc.locator('#clean').click()
            pc.locator('#status').filter(has_text='一致しません').wait_for()
            assert ready_key in server.files
            # Restore only this synthetic file's first byte and verify that
            # cleanup removes the authorized archive, including its marker.
            pc.evaluate("""async()=>{const h=await(await navigator.storage.getDirectory()).getFileHandle('result.zip');
                const w=await h.createWritable({keepExistingData:true});await w.write(new Uint8Array([0x50]));await w.close();}""")
            server.fail_cleanup = True
            pc.locator('#clean').click()
            pc.locator('#status').filter(has_text='403').wait_for()
            assert any('/cleanup/' in k for k in server.files) and ready_key not in server.files
            # A fresh PC page can finish a previously verified, approved cleanup.
            pc.reload()
            pc.locator('#list').click()
            idle(pc)
            pc.locator('#clean').click()
            pc.locator('#status').filter(has_text='整理が完了').wait_for()
            assert not server.files
            print(engine, report)
            sender.close()
            receiver.close()
    finally:
        server.shutdown()
        server.server_close()


def await_opfs(page):
    return page.evaluate("""async()=>{if(!navigator.storage?.getDirectory)return false;
      const dir=await navigator.storage.getDirectory();
      try{await dir.getDirectoryHandle('sentlog-device-backup-temp-v1');return true;}catch(e){if(e.name==='NotFoundError')return false;throw e;}
    }""")


if __name__ == '__main__':
    run(sys.argv[1] if len(sys.argv) > 1 else 'chromium')
