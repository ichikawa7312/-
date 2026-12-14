"""Isolated, deterministic DXF-label build check using temporary source copies."""
from pathlib import Path
import subprocess
import tempfile
import os
import re

ROOT=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='sentrace-dxf-label-zoom-') as temp:
    copy=Path(temp)
    for name in ['scripts/build_dxf_label_zoom.py','sentlog/part09.txt','sentlog/sw.js']:
        target=copy/name
        target.parent.mkdir(parents=True,exist_ok=True)
        target.write_bytes((ROOT/name).read_bytes())
    editor=copy/'sentlog/part09.txt'
    worker=copy/'sentlog/sw.js'
    # Source files are unassembled; emulate the existing final PWA v290 cache
    # without invoking any of the actual production builders in this test.
    worker.write_text(re.sub(r'sentlog-pwa-v\d+', 'sentlog-pwa-v290',
                             worker.read_text(encoding='utf-8')),encoding='utf-8')
    before_editor=editor.read_text(encoding='utf-8')
    before_worker=worker.read_text(encoding='utf-8')
    run=lambda:subprocess.run(['python3',str(copy/'scripts/build_dxf_label_zoom.py')],cwd=copy,text=True,capture_output=True)
    first=run()
    assert first.returncode==0,(first.stdout,first.stderr)
    after_editor=editor.read_text(encoding='utf-8')
    after_worker=worker.read_text(encoding='utf-8')
    assert 'sentrace-dxf-label-zoom-v1' in after_editor
    assert after_editor != before_editor and after_worker != before_worker
    assert "labelZoom=state.sourceType==='dxf'" in after_editor
    assert "s.labelPos={x:labelDrag.origin.x+dx*labelZoom,y:labelDrag.origin.y+dy*labelZoom};" in after_editor
    assert "const CACHE='sentlog-pwa-v291'" in after_worker,after_worker[:85]
    # Do not mutate disk on second build attempt.
    second=run()
    assert second.returncode!=0
    assert editor.read_text(encoding='utf-8')==after_editor
    assert worker.read_text(encoding='utf-8')==after_worker
    test=subprocess.run(['node','tests/dxf_label_zoom.test.cjs'],cwd=ROOT,
       env={**os.environ,'SENTLOG_ZOOM_SOURCE':str(editor)},text=True,capture_output=True)
    assert test.returncode==0,(test.stdout,test.stderr)
    print(first.stdout.strip())
    print(test.stdout.strip())
print('PASS isolated label zoom release: no migrations, repeat-build guard and no source data modifications')
