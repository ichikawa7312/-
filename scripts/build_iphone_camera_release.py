"""Final release step for iPhone login registration and camera-save performance.

Apply only after the full v2.21 production-equivalent build. Preserve original
photo data, names, quality, exact hashes, archives and Supabase protocol.
"""
from pathlib import Path
import re,subprocess
ROOT=Path(__file__).resolve().parents[1]
index=ROOT/'sentlog/index.html'
sw=ROOT/'sentlog/sw.js'
phone=ROOT/'sentlog/phone-runtime.js'
pc=ROOT/'sentlog-pc/index.html'
source=index.read_text()
worker=sw.read_text()
label=phone.read_text()
pc_text=pc.read_text()
tokens={
  'cloud-sync.js':('20261128-safe-original-recovery-221','20261129-iphone-register-222'),
  'collaboration-photos.js':('20261128-photo-foreground-220','20261129-photo-path-222'),
  'phone-runtime.js':('221','222')
}
for file,(old,new) in tokens.items():
    a=file+'?v='+old
    assert source.count(a)==2 and source.count(file+'?v='+new)==0,(file,source.count(a))
    source=source.replace(a,file+'?v='+new)
assert source.count("['phone-runtime.js?v=222','v2.21']")==1
source=source.replace("['phone-runtime.js?v=222','v2.21']", "['phone-runtime.js?v=222','v2.22']")
assert worker.count('sentlog-pwa-v263')==1
assert label.count('v2.21')>=2
assert 'v2.21' in pc_text
cloud_path=ROOT/'sentlog/cloud-sync.js'
cloud=cloud_path.read_text()
# Apply the reviewed registration replacement AFTER all SHA-pinned legacy
# builders, never by changing their original protected input.
registration=(ROOT/'sentlog/iphone-device-registration-runtime.txt').read_text()
start=cloud.find('async function ensureDevice(){')
end=cloud.find('\nfunction openDB()',start)
assert start>=0 and end>start
before=cloud[start:end]
assert before.strip()=='async function ensureDevice(){return collaborationEnsureDevice();}', 'Unexpected built collaboration device shim'
assert 'let deviceRegistrationFlight=null' in registration
cloud=cloud[:start]+registration.rstrip()+cloud[end:]
cloud_path.write_text(cloud)
photos=(ROOT/'sentlog/collaboration-photos.js').read_text()
assert 'let deviceRegistrationFlight=null' in cloud
assert "navigator.locks.request('sentlog-device-registration:'+owner,register)" in cloud
assert 'id=await ensureDevice();collaborationAssertOwner(owner);' in cloud
assert 'const nextDrawing={...drawing,shapes:drawing.shapes.slice()};' in photos
assert "originals.getOriginalMeta(entry.storageDrawingId,entry.photoId)" in photos
index.write_text(source)
sw.write_text(worker.replace('sentlog-pwa-v263','sentlog-pwa-v264'))
phone.write_text(label.replace('v2.21','v2.22'))
pc.write_text(pc_text.replace('v2.21','v2.22'))
# Retain all old behavioral checks while following only the new resource identities.
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.py','.cjs') or path.name=='iphone_login_camera_regression.test.cjs':continue
    before=path.read_text()
    after=before.replace('sentlog-pwa-v263','sentlog-pwa-v264')
    for file,(old,new) in tokens.items():
        after=after.replace(file+'?v='+old,file+'?v='+new)
        after=after.replace(file.replace('.',r'\.')+r'\?v='+old,file.replace('.',r'\.')+r'\?v='+new)
    after=after.replace('v2.21','v2.22')
    if after!=before:path.write_text(after)
for file in ['sentlog/cloud-sync.js','sentlog/collaboration-photos.js','sentlog/phone-runtime.js']:
    subprocess.run(['node','--check',file],check=True,cwd=ROOT)
subprocess.run(['node','tests/iphone_login_camera_regression.test.cjs'],check=True,cwd=ROOT)
print('PASS v2.22 prepared; no database, storage or photo originals changed')
