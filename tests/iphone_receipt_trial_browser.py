"""Test the exact standalone artifact in native browser storage, not a physical iPhone."""
import argparse, functools, json, socket, tempfile, threading, uuid
from pathlib import Path
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect
p=argparse.ArgumentParser()
p.add_argument('--root',type=Path,required=True)
p.add_argument('--engine',choices=['webkit','chromium'],required=True)
a=p.parse_args()
manifest=json.loads((a.root/'trial.webmanifest').read_text())
assert manifest['display']=='standalone' and manifest['start_url']=='/index.html' and manifest['scope']=='/'
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(SimpleHTTPRequestHandler,directory=a.root))
threading.Thread(target=server.serve_forever,daemon=True).start()
url=f'http://127.0.0.1:{server.server_port}/index.html'
server_stopped=False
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
        assert first['cachedAssets']==8 and first['controlled'] is True
        assert first['launchMode']=='browser' and uuid.UUID(first['trialId']).version==4
        assert first['scope']=='synthetic session only'
        context.close()
        # Make origin access impossible independently of browser emulation.
        # A successful second navigation must use persistent offline assets.
        server.shutdown()
        server.server_close()
        server_stopped=True
        with socket.socket() as probe:
            probe.settimeout(2)
            assert probe.connect_ex(('127.0.0.1',server.server_port)) != 0, 'Trial origin still reachable'
        context=engine.launch_persistent_context(profile,headless=True)
        page=context.pages[0]
        # WebKit may reject navigation under Playwright's offline emulation
        # before the persisted service worker can handle it. The real origin
        # is already unreachable: do not emulate until the document exists.
        # No HTTP fallback, route interception or online server restart.
        page.goto(url,wait_until='domcontentloaded')
        page.locator('#resume:enabled').wait_for(timeout=20000)
        # Exercise the actual transport's offline gate in the restored document.
        # The origin stays stopped throughout; successful navigation already
        # required a persisted offline shell independent of this emulation.
        with socket.socket() as probe:
            probe.settimeout(2)
            assert probe.connect_ex(('127.0.0.1',server.server_port)) != 0, 'Trial origin became reachable'
        context.set_offline(True)
        expect(page.locator('#network')).to_have_text('offline', timeout=20000)
        page.locator('#resume').click()
        expect(page.locator('#result')).to_contain_text('2a: offline retained', timeout=20000)
        offline=json.loads(page.locator('#result').inner_text())
        assert offline['requestSha256']==first['requestSha256'] and offline['sends']==1
        assert offline['state']=='uncertain' and offline['fixtureCalls']==0 and offline['sourceAckAuthorized'] is False
        assert offline['online'] is False
        assert offline['trialId']==first['trialId'] and offline['launchMode']==first['launchMode']
        # Restore the online indicator, keeping the origin stopped. Only the
        # synthetic fetch fixture can supply the receipt.
        context.set_offline(False)
        expect(page.locator('#network')).to_have_text('online', timeout=20000)
        page.locator('#resume').click()
        expect(page.locator('#result')).to_contain_text('2: exact receipt verified', timeout=20000)
        result=json.loads(page.locator('#result').inner_text())
        assert result['requestSha256']==first['requestSha256'] and result['sends']==1
        assert result['events']==3 and result['matchedUnits']==2 and result['sourceAckAuthorized'] is False
        assert result['online'] is True
        assert result['trialId']==first['trialId'] and result['launchMode']==first['launchMode'] and result['scope']==first['scope']
        context.close()
        print(json.dumps({'engine':a.engine,'physical_iPhone':False,'origin_unreachable':True,'offline_restart':offline,'online_synthetic_reconciliation':result},ensure_ascii=False))
finally:
    if not server_stopped:
        server.shutdown();server.server_close()
