"""v2.27 iOS photo inventory + shared-record clone safety release.

Runs after the production v2.26 builder. No database, Supabase Storage,
existing user data, login, sync queue or original photo is mutated.
"""
from pathlib import Path
import re,subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
SW=ROOT/'sentlog/sw.js'
PHONE=ROOT/'sentlog/phone-runtime.js'
CLOUD=ROOT/'sentlog/cloud-sync.js'
SOURCE=ROOT/'sentlog/collaboration-sync-runtime.txt'
TRANSPORT=ROOT/'sentlog/delta-sync-asset-transport.js'
RUNTIME=ROOT/'sentlog/delta-sync-asset-runtime.js'
TOKEN='20261129-ios-inventory-227'
OLD_CACHE='sentlog-pwa-v268'
NEW_CACHE='sentlog-pwa-v269'
if 'const source=record&&Array.isArray(record.photos)?' not in SOURCE.read_text(encoding='utf-8'):
    raise RuntimeError('Local-photo-cache sanitization helper was not built from source')
if 'const source=record&&Array.isArray(record.photos)?' not in CLOUD.read_text(encoding='utf-8'):
    raise RuntimeError('Actual compiled cloud-sync did not include sanitized photo snapshots')
if 'client_key=in.' not in TRANSPORT.read_text(encoding='utf-8'):
    raise RuntimeError('Bounded transport is missing')
if 'transport.listPhotos(mobile?{...options,clientKeys}:options)' not in RUNTIME.read_text(encoding='utf-8'):
    raise RuntimeError('iPhone photo runtime is not requesting only its current window')
index=INDEX.read_text(encoding='utf-8')
for name in ('delta-sync-asset-runtime','delta-sync-asset-transport','cloud-sync'):
    versions=re.findall(re.escape(name)+r'\.js\?v=([A-Za-z0-9._-]+)',index)
    if len(versions)!=2 or len(set(versions))!=1:
        raise RuntimeError('Exact old loader/actual script URL pair not found: '+name)
    index=index.replace(name+'.js?v='+versions[0],name+'.js?v='+TOKEN)
if index.count("['phone-runtime.js?v=222','v2.26']")!=1:
    raise RuntimeError('Expected tested v2.26 runtime identity')
index=index.replace("['phone-runtime.js?v=222','v2.26']",
                    "['phone-runtime.js?v=222','v2.27']")
sw=SW.read_text(encoding='utf-8')
phone=PHONE.read_text(encoding='utf-8')
if sw.count(OLD_CACHE)!=1 or phone.count('v2.26')!=4:
    raise RuntimeError('Expected current production v2.26 cache and version')
# Preserve all behavior assertions in existing tests; update resource identity
# literals only where the resource was intentionally versioned.
old_index=INDEX.read_text(encoding='utf-8')
pending={}
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.cjs','.py') or path.name=='ios_targeted_inventory_and_photo_clone.test.cjs':
        continue
    old=path.read_text(encoding='utf-8')
    newer=old.replace(OLD_CACHE,NEW_CACHE)
    for name in ('delta-sync-asset-runtime','delta-sync-asset-transport','cloud-sync'):
        match=re.findall(re.escape(name)+r'\.js\?v=([A-Za-z0-9._-]+)',old_index)
        if len(match)!=2 or len(set(match))!=1:raise RuntimeError('Old module URL mismatch')
        prior=name+'.js?v='+match[0]
        updated=name+'.js?v='+TOKEN
        newer=newer.replace(prior,updated).replace(
          (name+r'\.js\?v='+match[0]),
          (name+r'\.js\?v='+TOKEN))
    newer=newer.replace("['phone-runtime.js?v=222','v2.26']",
                        "['phone-runtime.js?v=222','v2.27']")
    if newer!=old:pending[path]=newer
INDEX.write_text(index,encoding='utf-8')
SW.write_text(sw.replace(OLD_CACHE,NEW_CACHE),encoding='utf-8')
PHONE.write_text(phone.replace('v2.26','v2.27'),encoding='utf-8')
for path,content in pending.items():path.write_text(content,encoding='utf-8')
for name in ('delta-sync-asset-runtime','delta-sync-asset-transport','cloud-sync','phone-runtime'):
    subprocess.run(['node','--check','sentlog/'+name+'.js'],cwd=ROOT,check=True)
for name in ('ios_targeted_inventory_and_photo_clone','iphone_delta_photo_batch','delta_asset_runtime',
             'collaboration_sync','collaboration_photos'):
    subprocess.run(['node','tests/'+name+'.test.cjs'],cwd=ROOT,check=True)
print('PASS v2.27 targeted iOS photo inventory, no local cache clones and revised PWA identities')
