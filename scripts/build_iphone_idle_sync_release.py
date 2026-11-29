"""Release v2.29: pace iPhone startup sync without disabling automatic sharing.

The collaboration source is built first and already contains the bounded,
per-project iPhone scheduler. This final step versions only static resources
and regression identities, without modifying user data, SQL, files or state.
"""
from pathlib import Path
import re
import subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
CLOUD=ROOT/'sentlog/cloud-sync.js'
SOURCE=ROOT/'sentlog/collaboration-sync-runtime.txt'
PHONE=ROOT/'sentlog/phone-runtime.js'
SW=ROOT/'sentlog/sw.js'
TOKEN='20261129-iphone-idle-budget-229'
OLD_CACHE='sentlog-pwa-v270'
NEW_CACHE='sentlog-pwa-v271'

required=[
    'const iphoneAutoSync=/iPhone|iPod/i.test(',
    'const iphoneAuditRemainder=new Set();',
    'function scheduleIphoneAuditContinuation(){',
    "const iphoneBackgroundWildcard=iphoneAutoSync&&ids.includes('*')&&!context.force;",
    'if(iphoneAutoSync&&!collaborationFileWorker.running)scheduleIphoneAuditContinuation();',
    'scheduleIphoneAuditContinuation();',
    "return {started:false,reason:'iphone-audit-in-progress'};"
]
source=SOURCE.read_text(encoding='utf-8')
cloud=CLOUD.read_text(encoding='utf-8')
round_variants=[
    'const roundCandidates=iphoneBackgroundWildcard?candidates.slice(0,1):candidates;',
    'const roundCandidates=iphoneBackgroundWildcard?auditCandidates.slice(0,1):auditCandidates;'
]
if not any(marker in source and marker in cloud for marker in round_variants):
    raise RuntimeError('The tested iPhone audit selection source was not compiled')
if round_variants[1] in source or round_variants[1] in cloud:
    for marker in ('const permanent=(id)=>','const auditCandidates=iphoneBackgroundWildcard?candidates.filter(id=>!permanent(id)):candidates;'):
        if marker not in source or marker not in cloud:
            raise RuntimeError('The permanent iPhone journal quarantine was not compiled')
if any(marker not in source or marker not in cloud for marker in required):
    raise RuntimeError('The tested iPhone paced synchronization source was not compiled')
index=INDEX.read_text(encoding='utf-8')
versions=re.findall(r'cloud-sync\.js\?v=([A-Za-z0-9._-]+)',index)
if len(versions)!=2 or len(set(versions))!=1:
    raise RuntimeError('Cloud loader and actual module URLs must match exactly')
prior='cloud-sync.js?v='+versions[0]
revised='cloud-sync.js?v='+TOKEN
checks=re.findall(r"\['"+re.escape(prior)+r"','([^']+)'\]",index)
if len(checks)!=1 or index.count(prior)!=2:
    raise RuntimeError('Cloud runtime preflight identity changed unexpectedly')
if checks[0] not in cloud:
    raise RuntimeError('Cloud runtime marker does not match compiled source')
index=index.replace(prior,revised)
if index.count("['phone-runtime.js?v=222','v2.28']")!=1:
    raise RuntimeError('Expected v2.28 input build')
index=index.replace("['phone-runtime.js?v=222','v2.28']","['phone-runtime.js?v=222','v2.29']")
worker=SW.read_text(encoding='utf-8')
phone=PHONE.read_text(encoding='utf-8')
if worker.count(OLD_CACHE)!=1 or phone.count('v2.28')!=4:
    raise RuntimeError('Prior cache or version identity changed')
pending={}
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.cjs','.py') or path.name=='iphone_idle_sync_release.test.cjs':
        continue
    old=path.read_text(encoding='utf-8')
    new=old.replace(prior,revised).replace(
        prior.replace('.','\.').replace('?','\?'),
        revised.replace('.','\.').replace('?','\?'))
    new=new.replace(OLD_CACHE,NEW_CACHE)
    new=new.replace("['phone-runtime.js?v=222','v2.28']","['phone-runtime.js?v=222','v2.29']")
    if new!=old:pending[path]=new
INDEX.write_text(index,encoding='utf-8')
SW.write_text(worker.replace(OLD_CACHE,NEW_CACHE),encoding='utf-8')
PHONE.write_text(phone.replace('v2.28','v2.29'),encoding='utf-8')
for path,value in pending.items():path.write_text(value,encoding='utf-8')
for path in (CLOUD,PHONE):
    subprocess.run(['node','--check',str(path)],cwd=ROOT,check=True)
for test in ('collaboration_sync','delta_app_journal','ios_projection_nochange_memory'):
    subprocess.run(['node','tests/'+test+'.test.cjs'],cwd=ROOT,check=True)
print('PASS v2.29: iPhone per-project automatic sync, queued file recovery and exact cloud/PWA identities')
