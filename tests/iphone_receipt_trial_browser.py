"""Test the exact standalone artifact in native browser storage, not a physical iPhone."""
import argparse, functools, json, tempfile, threading
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect
p=argparse.ArgumentParser()
p.add_argument('--root',type=Path,required=True)
p.add_argument('--engine',choices=['webkit','chromium'],required=True)
a=p.parse_args()
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(SimpleHTTPRequestHandler,directory=a.root))
threading.Thread(target=server.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{server.server_port}/index.html'
try:
    with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
        engine=getattr(pw,a.engine)
        context=engine.launch_persistent_context(profile,headless=True)
        page=context.pages[0]
        page.goto(url)
        page.locator('#start:enabled').wait_for(timeout=20000)
        page.locator('#start').click()
        # Locator assertions do not evaluate a JavaScript string under the trial's strict CSP.
        expect(page.locator('#result')).to_contain_text('1: uncertain retained', timeout=20000)
        first=json.loads(page.locator('#result').inner_text())
        context.close()
        context=engine.launch_persistent_context(profile,headless=True)
        context.set_offline(True)
        page=context.pages[0]
        page.goto(url,wait_until='domcontentloaded')
        page.locator('#resume:enabled').wait_for(timeout=20000)
        page.locator('#resume').click()
        expect(page.locator('#result')).to_contain_text('2: exact receipt verified', timeout=20000)
        result=json.loads(page.locator('#result').inner_text())
        assert result['requestSha256']==first['requestSha256'] and result['sends']==1
        assert result['events']==3 and result['matchedUnits']==2 and result['sourceAckAuthorized'] is False
        assert result['online'] is False
        context.close()
        print(json.dumps({'engine':a.engine,'physical_iPhone':False,'offline_restart':result},ensure_ascii=False))
finally:
    server.shutdown();server.server_close()
