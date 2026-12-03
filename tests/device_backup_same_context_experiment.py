"""Isolated same-document download experiment: no production code is changed.

Use the existing 27 MiB synthetic IndexedDB test, ZIP verifier and source checks.
The local fixture HTTP handler replaces the new-window navigation with a
same-document iframe and permits only its exact loopback receiver path in the
fixture CSP. Desktop WebKit is not physical iOS or installed PWA.
"""
from urllib.parse import urlsplit
import sys
import json
import device_backup_stream_ui as fixture

ORIGINAL = """  const link=doc.createElement('a');
  link.href=STREAM_BASE+'receive.html?token='+encodeURIComponent(token);"""
REPLACEMENT = """  const link=doc.createElement('iframe');
  link.src=STREAM_BASE+'receive.html?token='+encodeURIComponent(token);"""
ORIGINAL_END = """  link.target='_blank';link.rel='noopener';
  link.style.display='none';
  doc.body.append(link);link.click();link.remove();"""
REPLACEMENT_END = """  link.style.display='none';
  doc.body.append(link);"""

class SameDocumentHandler(fixture.Handler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/sentlog/device-backup.html':
            # The original iframe experiment retained frame-src 'none',
            # which blocks its navigation before the ZIP bridge can run.
            # Permit exactly the loopback receive path in the test response.
            # No production CSP or application file is modified.
            code = (fixture.ROOT / 'sentlog/device-backup.html').read_text(encoding='utf-8')
            blocked = "frame-src 'none';"
            assert code.count(blocked) == 1, 'Fixture CSP changed'
            allowed = f"frame-src http://127.0.0.1:{self.server.server_port}/sentlog/device-backup-download/receive.html;"
            code = code.replace(blocked, allowed)
            content_type = 'text/html; charset=utf-8'
            print('Fixture only: allow exact local receive.html frame in CSP', flush=True)
        elif path == '/sentlog/device-backup-ui.js':
            code = (fixture.ROOT / 'sentlog/device-backup-ui.js').read_text(encoding='utf-8')
            assert code.count(ORIGINAL) == 1 and code.count(ORIGINAL_END) == 1, 'Fixture source changed'
            code = code.replace(ORIGINAL, REPLACEMENT).replace(ORIGINAL_END, REPLACEMENT_END)
            content_type = 'application/javascript; charset=utf-8'
        else:
            return super().do_GET()
        data = code.encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

if __name__ == '__main__':
    engine = sys.argv[1]
    mode = sys.argv[2]
    assert engine in ('chromium', 'webkit')
    assert mode in ('control', 'iframe')
    if mode == 'iframe':
        fixture.Handler = SameDocumentHandler
    print('Local fixture navigation:', mode, 'engine:', engine, flush=True)
    print(json.dumps(fixture.run(engine), ensure_ascii=False), flush=True)
