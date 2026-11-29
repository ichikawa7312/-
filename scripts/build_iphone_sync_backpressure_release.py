"""Final v2.25 foreground-safe sync and bounded legacy photo recovery.

Runs ONLY after v2.24 peer scan build. Static source/URLs and cache identity
only; does not touch IndexedDB, Supabase, user records, PDF/photo bytes or SQL.
"""
from pathlib import Path
import re
import subprocess

ROOT=Path(__file__).resolve().parents[1]
PENDING={}

def read(path):
    return PENDING.get(path, (ROOT/path).read_text(encoding='utf-8'))

def replace(path, old, new, expected=1):
    value=read(path)
    count=value.count(old)
    if count!=expected:
        raise RuntimeError(f'v2.25 release boundary mismatch {path}: {old[:125]!r}: {count}/{expected}')
    PENDING[path]=value.replace(old,new)

photo='sentlog/photo-recovery.js'
peer='sentlog/peer-photo-recovery.js'
cloud='sentlog/cloud-sync.js'
index='sentlog/index.html'
pc='sentlog-pc/index.html'
sw='sentlog/sw.js'
phone='sentlog/phone-runtime.js'

assert "sentlog-pwa-v266" in read(sw)
assert "['phone-runtime.js?v=222','v2.24']" in read(index)
assert "let requestCursor=null,requestCursorScope=''" in read(peer)
assert "function legacyPhotoStorageCheck()" in read(photo)
assert "SentlogSyncTraffic" in read(photo) and "legacyPhotoStorageCheck()" in read(photo)
assert "syncTimer=setInterval(()=>{if(session&&navigator.onLine&&!document.hidden)syncNow()},15000);" in read(cloud)

# The unbounded legacy recovery scans all global photo assets and every local
# drawing on every pass. Restrict iPhone receive ONLY, retain the complete PC
# provider scan. An ordered, validated cursor fairly visits EVERY asset over
# successive calls. No ACKs or stored originals are dropped by pagination.
replace(photo,
    " let busy=false,message='',lastRequested=new Map();",
    """ let busy=false,message='',lastRequested=new Map();
 const PHONE_PHOTO_PAGE=32;
 let photoScanCursor='',photoScanScope='',photoScanGroup=0,nextPhotoAutoAt=0,photoAutoScope='';
 """.rstrip())
replace(photo,
    " async function assetList(projectIds){\n  const ids=[...new Set(projectIds)],out=[];",
    """ async function assetList(projectIds){
  const ids=[...new Set(projectIds)],out=[];
  if(!IS_PC){
   // Keep the existing legacy-only project filter and scope. iPhone requests
   // still use project_id=in.(...) and never include archived/delta projects.
   if(ids.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]+$/.test(id)))throw Error('写真の案件を確認できません。');
   const scope=JSON.stringify([session()?.user?.id||'',ids.slice().sort()]);
   if(photoScanScope!==scope){photoScanScope=scope;photoScanCursor='';photoScanGroup=0;}
   const groups=[];
   for(let i=0;i<ids.length;i+=50)groups.push(ids.slice(i,i+50));
   if(!groups.length)return [];
   const selected=groups[photoScanGroup%groups.length],allowed=new Set(selected),after=photoScanCursor;
   const rows=await api('sentlog_assets?kind=eq.photo&project_id=in.'+
    enc('('+selected.join(',')+')')+
    '&select=id,project_id,status,file_name,mime_type,byte_size,sha256,storage_path,metadata&order=id.asc&limit='+
    PHONE_PHOTO_PAGE+(after?'&id=gt.'+enc(after):''));
   if(!Array.isArray(rows))throw Error('写真一覧を確認できません。');
   let last=after;
   for(const row of rows){
    if(typeof row.id!=='string'||!row.id||row.id<=last||!allowed.has(row.project_id))
     throw Error('写真一覧の案件・続きを確認できません。');
    last=row.id;
   }
   photoScanCursor=rows.length===PHONE_PHOTO_PAGE?last:'';
   if(!photoScanCursor)photoScanGroup=(photoScanGroup+1)%groups.length;
   return rows;
  }""")
replace(photo,
    " function currentPhotoKeys(){\n  const keys=new Set(),projects=new Set();",
    """ async function currentPhotoKeys(allowedDrawings){
  const keys=new Set(),projects=new Set();let drawingsChecked=0;""")
replace(photo,
    "   for(const d of p.drawings||[]){\n    let state;",
    """   for(const d of p.drawings||[]){
    if(allowedDrawings&&!allowedDrawings.has(d.id))continue;
    // Let camera touches and rendering run between large saved drawings.
    if(++drawingsChecked%8===0)await new Promise(resolve=>setTimeout(resolve,0));
    if(document.hidden)return {keys,projects};
    let state;""")
replace(photo,
    "  const refs=currentPhotoKeys().keys;\n  if(!refs.size){show('');return;}",
    "  // Only inspect local drawings referenced by the bounded server asset page.")
replace(photo,
    "  const assets=await assetList(active);\n  let pendingRequestsPromise=null;",
    """  const assets=await assetList(active);
  const targets=new Set(assets.map(a=>a.metadata?.drawing_id).filter(Boolean));
  const refs=(await currentPhotoKeys(targets)).keys;
  if(!refs.size){show('');return;}
  let pendingRequestsPromise=null;""")
# An already requested, still missing photo remains in the server queue.
# Avoid re-requesting it once per minute for months of retained old data.
replace(photo,"Date.now()-(lastRequested.get(a.id)||0)>25000","Date.now()-(lastRequested.get(a.id)||0)>600000")

# Legacy recovery and peer relay are auxiliary to the main durable sync. Never
# hammer them after focus/pageshow/peer notifications or while camera is open.
# A manual request is still allowed, but remains limited to 32 assets/cycle.
replace(photo, " async function run(){", " async function run(manual=false){")
replace(photo, "  if(s.expires_at&&s.expires_at*1000<Date.now()+5000)return;",
    """  if(s.expires_at&&s.expires_at*1000<Date.now()+5000)return;
  if(!IS_PC){
   const scope=JSON.stringify([s.user?.id||'',id]);
   if(photoAutoScope!==scope){photoAutoScope=scope;nextPhotoAutoAt=0;photoScanCursor='';photoScanScope='';photoScanGroup=0;}
   if(document.getElementById('sentlogContinuousCamera')?.hidden===false)return;
   if(manual!==true&&Date.now()<nextPhotoAutoAt)return;
   nextPhotoAutoAt=Date.now()+60000;
  }""")
replace(photo,
    "ready.then(()=>{mount();setTimeout(run,2500);setInterval(run,60000);})",
    "ready.then(()=>{mount();setTimeout(run,IS_PC?2500:18000);setInterval(run,60000);})")
replace(photo,
    " window.sentlogCheckPhotoRecovery=run;",
    """ window.sentlogCheckPhotoRecovery=()=>run(true);
 window.sentlogCheckPhotoRecoveryAuto=()=>run(false);""")

# Limit the normal reconciliation timer, not edit-triggered, realtime or manual
# sync. Camera remains usable while the periodic fallback would have fired.
replace(cloud,
    "syncTimer=setInterval(()=>{if(session&&navigator.onLine&&!document.hidden)syncNow()},15000);",
    """const mobileSync=/iPhone|iPad|iPod/i.test(navigator.userAgent||'')||
  (navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
syncTimer=setInterval(()=>{if(session&&navigator.onLine&&!document.hidden&&
  document.getElementById('sentlogContinuousCamera')?.hidden!==false)syncNow()},mobileSync?60000:30000);""")

# The v2.24 peer scanner still invokes the full legacy recovery after each
# round. Route this via the bounded AUTO entry instead of force-bypassing its
# cooldown. Do not run transfer scans while a native camera is visible.
replace(peer,"window.sentlogCheckPhotoRecovery?.();","window.sentlogCheckPhotoRecoveryAuto?.();")
replace(peer,
    "if(busy||document.hidden||!navigator.onLine||window.sentlogImporting||!window.SentlogRecords?.ready)return;",
    "if(busy||document.hidden||!navigator.onLine||window.sentlogImporting||!window.SentlogRecords?.ready||document.getElementById('sentlogContinuousCamera')?.hidden===false)return;")
replace(peer,
    "if(document.hidden||!navigator.onLine||Date.now()-started>45000||sent>=8||deliveryGuard.full())break outer;",
    "if(document.hidden||!navigator.onLine||document.getElementById('sentlogContinuousCamera')?.hidden===false||Date.now()-started>45000||sent>=8||deliveryGuard.full())break outer;")
replace(peer,
    "Promise.resolve(window.sentlogAppReady).then(()=>{setTimeout(run,4500);setInterval(run,60000);});",
    "Promise.resolve(window.sentlogAppReady).then(()=>{setTimeout(run,30000);setInterval(run,60000);});")

# The peer sender is still bounded to 15 metadata GETs per run but old pages
# could repeat a complete scan after each crash/reload. Persist only a small,
# non-secret cooldown stamp; storage exceptions never affect saved photos.
replace(peer,
    " if(force!==true&&Date.now()<nextScanAt)return;",
    """ if(force!==true){
     let stamp=null;
     try{stamp=JSON.parse(localStorage.getItem('sentlogPeerAutoScanV225')||'null');}catch{}
     if(Date.now()<nextScanAt||(stamp?.scope===scope&&Date.now()<stamp.until))return;
   }""")
replace(peer,
    "     nextScanAt=Date.now()+60000;",
    """     nextScanAt=Date.now()+60000;
     try{localStorage.setItem('sentlogPeerAutoScanV225',JSON.stringify({scope,until:nextScanAt}));}catch{}""")

# Version all changed resources as a unit. Both root code preflight and the
# PWA cache must reject mixed old/new workers on the next safe normal launch.
for path,pattern,token,count in [
    (index,r'(?<!peer-)photo-recovery\.js\?v=[A-Za-z0-9._-]+','photo-recovery.js?v=20261129-iphone-sync-225',2),
    (index,r'peer-photo-recovery\.js\?v=[A-Za-z0-9._-]+','peer-photo-recovery.js?v=20261129-iphone-sync-225',2),
    (index,r'cloud-sync\.js\?v=[A-Za-z0-9._-]+','cloud-sync.js?v=20261129-iphone-sync-225',2),
    (pc,r'(?<!peer-)photo-recovery\.js\?v=[A-Za-z0-9._-]+','photo-recovery.js?v=20261129-iphone-sync-225',1)]:
    before=read(path)
    revised,n=re.subn(pattern,token,before)
    if n!=count:
        raise RuntimeError(f'v2.25 resource token mismatch {path}: {n}/{count}')
    PENDING[path]=revised
replace(index,"['phone-runtime.js?v=222','v2.24']","['phone-runtime.js?v=222','v2.25']")
replace(sw,"sentlog-pwa-v266","sentlog-pwa-v267")
replace(phone,"v2.24","v2.25",4)
# PC display remains on its existing release because its upload loop did not
# change; only the shared module's URL is bumped for cache coherence.

# Earlier tests are deliberately run before this final release builder. For
# post-release checks, pin new identities without weakening old assertions.
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.py','.cjs') or path.name=='iphone_sync_backpressure_release.test.cjs':
        continue
    name=str(path.relative_to(ROOT));value=read(name)
    revised=value.replace('sentlog-pwa-v266','sentlog-pwa-v267')
    revised=revised.replace("['phone-runtime.js?v=222','v2.24']","['phone-runtime.js?v=222','v2.25']")
    for old,new in [('20261129-bounded-peer-224','20261129-iphone-sync-225'),
                    ('20261127-storage-recovery-204','20261129-iphone-sync-225'),
                    ('20261129-iphone-register-222','20261129-iphone-sync-225')]:
        revised=revised.replace(old,new)
    if revised!=value:PENDING[name]=revised

# Validate every source boundary before writing any file.
assert "async function currentPhotoKeys(allowedDrawings)" in read(photo)
assert "const refs=(await currentPhotoKeys(targets)).keys" in read(photo)
assert "window.sentlogCheckPhotoRecoveryAuto=()=>run(false)" in read(photo)
assert "setInterval(run,60000)" in read(photo)
assert "window.sentlogCheckPhotoRecoveryAuto?.();" in read(peer)
assert "mobileSync?60000:30000" in read(cloud)
for name,text in PENDING.items():
    (ROOT/name).write_text(text,encoding='utf-8')
for name in [photo,peer,cloud,phone]:
    subprocess.run(['node','--check',name],cwd=ROOT,check=True)
print('PASS v2.25: 32-photo round-robin legacy batches; 60s gated retries; 60s iPhone reconciliation; camera gate; verified cache identities')
