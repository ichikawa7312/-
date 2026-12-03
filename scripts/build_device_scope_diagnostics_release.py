"""v2.31: read-only per-project iPhone saved-binding diagnostic, from the existing PWA scope.

Run after the complete v2.29 build. Publish only new static source and a
navigation link in the existing app. No Supabase changes, user-data writes,
device-id replacement, WAL migration or photo/photo-original changes.
"""
from pathlib import Path
import subprocess

ROOT=Path(__file__).resolve().parents[1]
INDEX=ROOT/'sentlog/index.html'
CLOUD=ROOT/'sentlog/cloud-sync.js'
SW=ROOT/'sentlog/sw.js'
REPORT=ROOT/'sentlog/device-scope-recovery.html'
TOKEN='20261130-iphone-scope-restore-233'
OLD_CACHE='sentlog-pwa-v271'
NEW_CACHE='sentlog-pwa-v275'
OLD_URL='cloud-sync.js?v=20261129-iphone-idle-budget-229'
NEW_URL='cloud-sync.js?v='+TOKEN

html=REPORT.read_text(encoding='utf-8')
assert 'sentlog-device-binding-recovery-v231' in html
assert "const DB='surveyFieldNoteDB',CONTROL='sentlog_delta_control_v1'" in html
assert "'readonly'" in html and "indexedDB.databases()" in html
assert 'localStorage.getItem(' in html and "method:'GET'" in html
assert all(bad not in html for bad in (
    'localStorage.setItem(', 'localStorage.removeItem(', '.objectStore(PHOTOS).put(',
    ".objectStore(CONTROL).put(", 'indexedDB.deleteDatabase(', 'method:\'POST\'',
    'id="restore"', 'id="undo"'
)), 'A diagnostic must never mutate stored files, bindings or devices'

cloud=CLOUD.read_text(encoding='utf-8')
anchor="""  document.getElementById('sentlogSyncProjectNow').onclick=syncSelectedProject;
  updateCloudUI();installMergeHistory();"""
if cloud.count(anchor)!=1:
    raise RuntimeError('Exact v2.29 cloud modal integration point is missing')
inject="""  document.getElementById('sentlogSyncProjectNow').onclick=syncSelectedProject;
  // Diagnostics are a separate lightweight document in the *same installed
  // PWA*. Opening them in an external Safari tab could show another store.
  // This link performs no record/save/session/device mutation.
  const scopeLink=document.createElement('a');
  scopeLink.id='sentlogDeviceScopeLink';
  scopeLink.href='./device-scope-recovery.html';
  scopeLink.textContent='端末登録・未送信記録を照合（変更なし）';
  scopeLink.style.cssText='display:block;margin:12px 0;padding:10px 12px;border:1px solid #a5b4c9;border-radius:8px;color:#17365c;background:#f4f7fb;text-decoration:none;font-size:13px;text-align:center;';
  document.getElementById('sentlogCloudDetails').after(scopeLink);
  if(/iPhone|iPod/i.test(navigator.userAgent||'')){
    const head=document.querySelector('#projectsView .manager-head');
    if(head&&!document.getElementById('sentlogDeviceScopeShortcut')){
      const quick=scopeLink.cloneNode(true);
      quick.id='sentlogDeviceScopeShortcut';
      quick.textContent='端末登録を照合';
      quick.style.cssText='display:block;max-width:260px;margin:10px auto;padding:8px;text-align:center;font-size:12px;color:#153755;border:1px solid #a5b4c9;border-radius:7px;text-decoration:none;';
      head.after(quick);
    }
  }
  updateCloudUI();installMergeHistory();"""
cloud=cloud.replace(anchor,inject)
index=INDEX.read_text(encoding='utf-8')
if index.count(OLD_URL)!=2:
    raise RuntimeError('The actual script URL and preflight version do not match v2.29')
index=index.replace(OLD_URL,NEW_URL)
worker=SW.read_text(encoding='utf-8')
if worker.count(OLD_CACHE)!=1 or worker.count("'device-scope-recovery.html'")!=0:
    raise RuntimeError('Unexpected prior PWA cache/asset identity')
needle="const FILES=["
if worker.count(needle)!=1:raise RuntimeError('Missing static-file list')
worker=worker.replace(needle,"const FILES=['device-scope-recovery.html',").replace(OLD_CACHE,NEW_CACHE)
pending={}
for path in (ROOT/'tests').iterdir():
    if path.suffix not in ('.cjs','.py') or path.name=='device_scope_diagnostics.test.cjs':continue
    old=path.read_text(encoding='utf-8')
    new=old.replace(OLD_CACHE,NEW_CACHE).replace(OLD_URL,NEW_URL)
    new=new.replace(OLD_URL.replace('.','\\.').replace('?','\\?'),
                    NEW_URL.replace('.','\\.').replace('?','\\?'))
    if new!=old:pending[path]=new
CLOUD.write_text(cloud,encoding='utf-8')
INDEX.write_text(index,encoding='utf-8')
SW.write_text(worker,encoding='utf-8')
for path,value in pending.items():path.write_text(value,encoding='utf-8')
subprocess.run(['node','--check',str(CLOUD)],cwd=ROOT,check=True)
subprocess.run(['node','tests/device_scope_diagnostics.test.cjs'],cwd=ROOT,check=True)
print('PASS v2.31: in-PWA, strictly read-only registered-device diagnostic, exact cloud URL and versioned service worker')
# Apply the final guarded photo receiver after the diagnostic's own regression.
subprocess.run(['python3','scripts/build_legacy_photo_lifecycle.py'],cwd=ROOT,check=True)

# Keep historical archive/management SHA guards intact. Apply this layout-only
# change after the canonical builders have verified their original baselines.
PHONE=ROOT/'sentlog/phone-runtime.js'
phone=PHONE.read_text(encoding='utf-8')
old_header="  if (phone && header) {\n    const measure = () => document.documentElement.style.setProperty('--sl-header-height', header.getBoundingClientRect().height + 'px');\n    measure();\n    if ('ResizeObserver' in window) new ResizeObserver(measure).observe(header);\n  }\n"
new_header="  if (phone && header) {\n    const rootStyle = document.documentElement.style;\n    const measure = () => {\n      const next = header.getBoundingClientRect().height + 'px';\n      if (rootStyle.getPropertyValue('--sl-header-height') !== next)\n        rootStyle.setProperty('--sl-header-height', next);\n    };\n    measure();\n    // Do not write layout-dependent styles during ResizeObserver delivery.\n    // Camera rotation and PDF layout can otherwise trigger nested resize delivery.\n    let measureFrame = null;\n    const scheduleMeasure = () => {\n      if (measureFrame !== null) return;\n      measureFrame = requestAnimationFrame(() => {\n        measureFrame = null;\n        measure();\n      });\n    };\n    if ('ResizeObserver' in window) new ResizeObserver(scheduleMeasure).observe(header);\n  }\n"
if phone.count(old_header)!=1 or new_header in phone:
    raise RuntimeError('Unexpected final phone header resize integration point')
PHONE.write_text(phone.replace(old_header,new_header,1),encoding='utf-8')
subprocess.run(['node','--check',str(PHONE)],cwd=ROOT,check=True)
subprocess.run(['node','tests/iphone_header_resize_generated.test.cjs'],cwd=ROOT,check=True)
