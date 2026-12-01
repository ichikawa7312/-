"""Reproduce the iPhone/iPad streaming timeout in a synthetic iOS browser context.
No real device or customer data. One ZIP only; check original IndexedDB is unchanged.
This tests the transport selection in WebKit/Chromium, NOT native iOS download UX.
"""
import json
import sys
import tempfile
import threading
from pathlib import Path
from http.server import ThreadingHTTPServer

from playwright.sync_api import sync_playwright
from device_backup_ui import Handler, SEED, READONLY, check_zip
from device_backup_stream_ui import ADDLARGE

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from tools.verify_device_backup import verify

IOS_UA = (
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) '
    'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 '
    'Mobile/15E148 Safari/604.1'
)


def run(engine):
    server=ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as pw:
            profile=tempfile.TemporaryDirectory() if engine=='webkit' else None
            browser=None
            if engine=='webkit':
                context=pw.webkit.launch_persistent_context(
                    profile.name,headless=True,accept_downloads=True,user_agent=IOS_UA)
            else:
                browser=pw.chromium.launch(headless=True)
                context=browser.new_context(accept_downloads=True,user_agent=IOS_UA)
            try:
                page=context.new_page()
                # Emulate the lack of desktop SaveFilePicker on actual iOS.
                page.add_init_script('window.showSaveFilePicker=undefined')
                page.goto(f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html')
                page.evaluate(SEED)
                if engine=='chromium':
                    # Prove that the new iOS path is not subject to the stream's 24 MiB cap.
                    page.evaluate(ADDLARGE)
                before=page.evaluate(READONLY)
                assert 'iPhone' in page.evaluate('navigator.userAgent')
                page.locator('#device').fill('iOS-synthetic')
                page.locator('#start').click()
                # A SW cross-window stream would never show this link. The
                # iOS OPFS/memory exporter must expose ONE ZIP in the same page.
                try:
                    page.locator('#download').wait_for(state='visible', timeout=90000)
                except Exception as error:
                    raise AssertionError('iOS single ZIP not ready: '+page.locator('#status').inner_text()) from error
                assert 'ZIPの作成は完了しました' in page.locator('#status').inner_text()
                assert not page.locator('#status').inner_text().find('保存先が応答しません')>=0
                scopes=page.evaluate("""async () =>
                    (await navigator.serviceWorker.getRegistrations()).map(x=>x.scope)""")
                assert not any('/device-backup-download/' in x for x in scopes),scopes
                with page.expect_download(timeout=40000) as download_info:
                    page.locator('#download').click()
                with tempfile.TemporaryDirectory() as td:
                    archive=Path(td)/'ios-single.zip'
                    download_info.value.save_as(archive)
                    summary=check_zip(archive)
                    integrity=verify(archive)
                    assert integrity['valid_internal_checksums']
                    assert not integrity['safe_to_reset_device']
                    if engine=='chromium':
                        assert archive.stat().st_size>24*1024*1024,archive.stat().st_size
                assert page.evaluate(READONLY)==before, 'Source IndexedDB changed'
                return {'engine':engine,'ios_transport':'local-staged-zip',
                        'integrity':'checked','originals':'unchanged'}
            finally:
                context.close()
                if browser:browser.close()
                if profile:profile.cleanup()
    finally:
        server.shutdown()
        server.server_close()


if __name__=='__main__':
    engine=sys.argv[1] if len(sys.argv)>1 else 'chromium'
    assert engine in ('chromium','webkit')
    print(json.dumps(run(engine),ensure_ascii=False))
