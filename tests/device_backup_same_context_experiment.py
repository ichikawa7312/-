"""Isolated same-document download experiment: no production code is changed.

Use the existing 27 MiB synthetic IndexedDB test, ZIP verifier and source checks.
The local fixture HTTP handler replaces ONLY the new-window navigation with
a same-document iframe. Desktop WebKit is not physical iOS or installed PWA.
"""
from urllib.parse import urlsplit
from pathlib import Path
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
        if urlsplit(self.path).path != '/sentlog/device-backup-ui.js':
            return super().do_GET()
        code = (fixture.ROOT / 'sentlog/device-backup-ui.js').read_text(encoding='utf-8')
        assert code.count(ORIGINAL) == 1 and code.count(ORIGINAL_END) == 1, 'Fixture source changed'
        code = code.replace(ORIGINAL, REPLACEMENT).replace(ORIGINAL_END, REPLACEMENT_END)
        data = code.encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/javascript; charset=utf-8')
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
