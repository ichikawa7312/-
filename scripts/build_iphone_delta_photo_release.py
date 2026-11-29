"""Release v2.26 iOS bounded delta photo IO after the complete v2.25 build.

Only update tested static resources and their query/cache identities. No live
SQL, Supabase, IndexedDB, device file, photo, PDF or account data is modified.
"""
from pathlib import Path
import re,subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
SW=ROOT/'sentlog/sw.js'
PHONE=ROOT/'sentlog/phone-runtime.js'
ASSET=ROOT/'sentlog/delta-sync-asset-runtime.js'
APP=ROOT/'sentlog/delta-sync-app-runtime.js'
new_token='20261129-iphone-photo-batch-226'
old_cache='sentlog-pwa-v267'
new_cache='sentlog-pwa-v268'
assert 'sentlogSharedPhotoBatchCursorV226' in ASSET.read_text(encoding='utf-8')
assert 'c.assetsFlight=null;c.assetExpectedRaw=null;notifyFileJournal(c)' in APP.read_text(encoding='utf-8')
assert 'const snapshot=input;D.validateState(snapshot,snapshot.scope,true)' in ASSET.read_text(encoding='utf-8')
assert "const fullSignature=allVerified?JSON.stringify(allVerified):photoStatus.referenceSignature" in ASSET.read_text(encoding='utf-8')
s=INDEX.read_text(encoding='utf-8')
asset_prior=re.findall(r'delta-sync-asset-runtime\.js\?v=([A-Za-z0-9._-]+)',s)
if len(asset_prior)!=2 or len(set(asset_prior))!=1 or "['phone-runtime.js?v=222','v2.25']" not in s:
    raise RuntimeError('Expected fully assembled v2.25 indexed version and two matching delta asset references')
old_token=asset_prior[0]
old='delta-sync-asset-runtime.js?v='+old_token
new='delta-sync-asset-runtime.js?v='+new_token
s=s.replace(old,new)
# Version the coordinator too: holding a full drawing-byte snapshot after a
# completed photo pass can otherwise retain hundreds of megabytes on iOS.
app_prior=re.findall(r'delta-sync-app-runtime\.js\?v=([A-Za-z0-9._-]+)',s)
if len(app_prior)!=2 or len(set(app_prior))!=1:
    raise RuntimeError('Expected two matching coordinator resource URLs')
app_old='delta-sync-app-runtime.js?v='+app_prior[0]
app_new='delta-sync-app-runtime.js?v='+new_token
marker_old='sentlog-iphone-cutoff-memory-v219'
marker_new='sentlog-iphone-photo-memory-v226'
if not APP.read_text(encoding='utf-8').startswith('// '+marker_old+'\n'):
    raise RuntimeError('Photo coordinator must retain the latest iOS protection wrapper')
check_old="['"+app_old+"','"+marker_old+"']"
check_new="['"+app_new+"','"+marker_new+"']"
if s.count(check_old)!=1 or s.count(app_old)!=2:
    raise RuntimeError('Coordinator loader and preflight identity mismatch')
s=s.replace(check_old,check_new).replace(app_old,app_new)
s=s.replace("['phone-runtime.js?v=222','v2.25']","['phone-runtime.js?v=222','v2.26']")
w=SW.read_text(encoding='utf-8')
if w.count(old_cache)!=1:raise RuntimeError('PWA cache is not the expected v2.25 identity')
p=PHONE.read_text(encoding='utf-8')
if p.count('v2.25')!=4:raise RuntimeError('Normal phone release identity mismatch')
# Resolve all resource compatibility assertions after the latest builder.
# The existing tests and their behavioral assertions are not weakened.
pending={}
for file in (ROOT/'tests').iterdir():
    if file.suffix not in ('.py','.cjs') or file.name=='iphone_delta_photo_batch.test.cjs':
        continue
    old_text=file.read_text(encoding='utf-8')
    newer=old_text.replace(old,new).replace(app_old,app_new).replace(
      r'delta-sync-asset-runtime\.js\?v='+old_token,
      r'delta-sync-asset-runtime\.js\?v='+new_token).replace(old_cache,new_cache)
    newer=newer.replace("['phone-runtime.js?v=222','v2.25']",
                        "['phone-runtime.js?v=222','v2.26']")
    if newer!=old_text:pending[file]=newer
INDEX.write_text(s,encoding='utf-8')
APP.write_text('// '+marker_new+'\n'+APP.read_text(encoding='utf-8'),encoding='utf-8')
SW.write_text(w.replace(old_cache,new_cache),encoding='utf-8')
PHONE.write_text(p.replace('v2.25','v2.26'),encoding='utf-8')
for file,newer in pending.items():file.write_text(newer,encoding='utf-8')
subprocess.run(['node','--check','sentlog/delta-sync-asset-runtime.js'],check=True,cwd=ROOT)
subprocess.run(['node','--check','sentlog/delta-sync-app-runtime.js'],check=True,cwd=ROOT)
subprocess.run(['node','tests/iphone_delta_photo_batch.test.cjs'],check=True,cwd=ROOT)
subprocess.run(['node','tests/delta_asset_runtime.test.cjs'],check=True,cwd=ROOT)
print('PASS v2.26 bounded iOS delta photo memory release and exact static cache identities')
