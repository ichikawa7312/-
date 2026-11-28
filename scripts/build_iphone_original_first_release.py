"""Release the guarded 'original staged first, record JPEG later' camera path.

Run only after the complete v2.22 production build; do not change IndexedDB
schema, original/photo bytes, picture quality or server/API payloads.  The
original is durably staged before the shutter becomes available again.
"""
from pathlib import Path
import re,subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
WORKER=ROOT/'sentlog/sw.js'
PHONE=ROOT/'sentlog/phone-runtime.js'
PC=ROOT/'sentlog-pc/index.html'
source=INDEX.read_text(encoding='utf-8')
sw=WORKER.read_text(encoding='utf-8')
phone=PHONE.read_text(encoding='utf-8')
pc=PC.read_text(encoding='utf-8')
modules={
  'continuous-camera':('20261126-camera-order-return-1','20261129-original-first-223'),
  'collaboration-photos':('20261129-photo-path-222','20261129-original-first-223')
}
for name,(prior,new) in modules.items():
    old_url=name+'.js?v='+prior
    new_url=name+'.js?v='+new
    if source.count(old_url)!=2 or new_url in source:
        raise RuntimeError('Camera release loader version mismatch for '+name)
    source=source.replace(old_url,new_url)
assert source.count("['collaboration-photos.js?v=20261129-original-first-223','sentlog-camera-order-return-v1']")==1
source=source.replace("['collaboration-photos.js?v=20261129-original-first-223','sentlog-camera-order-return-v1']",
                      "['collaboration-photos.js?v=20261129-original-first-223','registerStaged']")
assert source.count("['phone-runtime.js?v=222','v2.22']")==1
source=source.replace("['phone-runtime.js?v=222','v2.22']",
                      "['phone-runtime.js?v=222','v2.23']")
assert sw.count('sentlog-pwa-v264')==1 and 'sentlog-pwa-v265' not in sw
assert 'v2.22' in phone and 'v2.22' in pc
cam=(ROOT/'sentlog/continuous-camera.js').read_text(encoding='utf-8')
photos=(ROOT/'sentlog/collaboration-photos.js').read_text(encoding='utf-8')
assert "options.photos.registerStaged([file],intent" in cam
assert "status:'processing',photoId:entry.photoId,originalSaved:true" in photos
assert "if(!stageFirst)return Promise.all(staged.map(enqueue))" in photos
assert "stage(entry,incoming[i])" in photos
assert "await readyForWrite();" in photos and "await settleRecordWrites();" in photos
# All validations precede writes.
INDEX.write_text(source,encoding='utf-8')
WORKER.write_text(sw.replace('sentlog-pwa-v264','sentlog-pwa-v265'),encoding='utf-8')
PHONE.write_text(phone.replace('v2.22','v2.23'),encoding='utf-8')
PC.write_text(pc.replace('v2.22','v2.23'),encoding='utf-8')
for p in (ROOT/'tests').iterdir():
    if p.suffix not in ('.cjs','.py'):continue
    previous=p.read_text(encoding='utf-8')
    updated=previous.replace('sentlog-pwa-v264','sentlog-pwa-v265')
    for name,(prior,new) in modules.items():
        for before,after in [
          (name+'.js?v='+prior,name+'.js?v='+new),
          (name+r'\.js\?v='+prior,name+r'\.js\?v='+new)
        ]: updated=updated.replace(before,after)
    updated=updated.replace("['collaboration-photos.js?v=20261129-original-first-223','sentlog-camera-order-return-v1']",
                            "['collaboration-photos.js?v=20261129-original-first-223','registerStaged']")
    updated=updated.replace('v2.22','v2.23')
    if updated!=previous:p.write_text(updated,encoding='utf-8')
for name in ['sentlog/collaboration-photos.js','sentlog/continuous-camera.js','sentlog/phone-runtime.js']:
    subprocess.run(['node','--check',name],cwd=ROOT,check=True)
for name in ['tests/iphone_multi_photo_staged.test.cjs','tests/continuous_camera.test.cjs','tests/collaboration_photos.test.cjs']:
    subprocess.run(['node',name],cwd=ROOT,check=True)
print('PASS v2.23 original-first two-shot release: protected originals, queued records, new PWA identity')
