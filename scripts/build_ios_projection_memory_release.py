"""v2.28: avoid repeated iOS no-change full-history projections.

Run after the v2.27 build. Only static script tokens, cache version and test
expectations are changed. No DB/schema/Storage/IndexedDB user data changes.
"""
from pathlib import Path
import re,subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
SW=ROOT/'sentlog/sw.js'
PHONE=ROOT/'sentlog/phone-runtime.js'
WRITER=ROOT/'sentlog/record-store.js'
JOURNAL=ROOT/'sentlog/delta-sync-app-journal.js'
CORE=ROOT/'sentlog/delta-sync-core.js'
OLD_CACHE='sentlog-pwa-v269'
NEW_CACHE='sentlog-pwa-v270'
TOKEN='20261129-ios-projection-228'
MARKER='sentlog-ios-noop-projection-v228'

assert 'get recordRevision(){assertReady();return revision;}' in WRITER.read_text(encoding='utf-8')
assert 'function projectionStillCurrent()' in JOURNAL.read_text(encoding='utf-8')
assert 'confirmedProjection={token:before.snapshotToken,' in JOURNAL.read_text(encoding='utf-8')
assert 'revision:recordRevision(),ackedSeq:' in JOURNAL.read_text(encoding='utf-8')
assert 'let conflictToken=null,conflictTotal=0;' in CORE.read_text(encoding='utf-8')
index=INDEX.read_text(encoding='utf-8')
identities=[]
for name in ('record-store','delta-sync-app-journal','delta-sync-core'):
    rx=re.escape(name)+r'\.js\?v=([A-Za-z0-9._-]+)'
    versions=re.findall(rx,index)
    if len(versions)!=2 or len(set(versions))!=1:
        raise RuntimeError('Expected matching loader/script URLs for '+name)
    old=name+'.js?v='+versions[0]
    new=name+'.js?v='+TOKEN
    preflight=re.findall(r"\['"+re.escape(old)+r"','([^']+)'\]",index)
    if len(preflight)!=1:raise RuntimeError('Expected exact single preflight identity for '+name)
    if index.count(old)!=2:raise RuntimeError('Unexpected duplicate '+name)
    new_marker=preflight[0] if name=='delta-sync-core' else MARKER
    index=index.replace("['"+old+"','"+preflight[0]+"']","['"+new+"','"+new_marker+"']")
    index=index.replace(old,new)
    identities.append((old,new,preflight[0],new_marker))
if "['phone-runtime.js?v=222','v2.27']" not in index:
    raise RuntimeError('Current v2.27 iOS build preflight is missing')
index=index.replace("['phone-runtime.js?v=222','v2.27']",
                    "['phone-runtime.js?v=222','v2.28']")
worker=SW.read_text(encoding='utf-8')
phone=PHONE.read_text(encoding='utf-8')
if worker.count(OLD_CACHE)!=1 or phone.count('v2.27')!=4:
    raise RuntimeError('Expected exact v2.27 PWA cache and visible labels')
pending={}
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.cjs','.py') or path.name=='ios_projection_nochange_memory.test.cjs':
        continue
    old=path.read_text(encoding='utf-8')
    new=old.replace(OLD_CACHE,NEW_CACHE)
    for before,after,prior_marker,new_marker in identities:
        new=new.replace(before,after)
        new=new.replace(before.replace('.','\\.').replace('?','\\?'),
                        after.replace('.','\\.').replace('?','\\?'))
        # The script identity guard must follow the new marker. Other
        # behavioral expectations remain unchanged.
        if before in old and prior_marker in old:
            new=new.replace("['"+after+"','"+prior_marker+"']",
                            "['"+after+"','"+new_marker+"']")
    new=new.replace("['phone-runtime.js?v=222','v2.27']",
                    "['phone-runtime.js?v=222','v2.28']")
    if new!=old:pending[path]=new
INDEX.write_text(index,encoding='utf-8')
SW.write_text(worker.replace(OLD_CACHE,NEW_CACHE),encoding='utf-8')
PHONE.write_text(phone.replace('v2.27','v2.28'),encoding='utf-8')
for path in (WRITER,JOURNAL):
    path.write_text('// '+MARKER+'\n'+path.read_text(encoding='utf-8'),encoding='utf-8')
for path,source in pending.items():path.write_text(source,encoding='utf-8')
for name in ('record-store','delta-sync-app-journal','delta-sync-core','phone-runtime'):
    subprocess.run(['node','--check','sentlog/'+name+'.js'],cwd=ROOT,check=True)
for name in ('ios_projection_nochange_memory','delta_conflict_cache_memory','delta_app_journal',
             'delta_app_runtime_residency','iphone_lazy_records','iphone_cutoff_memory'):
    subprocess.run(['node','tests/'+name+'.test.cjs'],cwd=ROOT,check=True)
print('PASS v2.28: unchanged iOS delta projection memory guard, durable revision proof and exact PWA identities')
