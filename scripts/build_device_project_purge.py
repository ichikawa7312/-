"""Final build stage: isolated device purge page, durable replay fences, and PWA delivery."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
S = ROOT / 'sentlog'
TAG = '20261210-device-project-purge-throughput'
MARKER = 'sentlog-device-project-purge-fence-v1'
FENCE = 'window.SentlogDeviceProjectPurgeFence'

def replace(name, old, new, count=1):
    path = S / name
    data = path.read_text(encoding='utf-8')
    if data.count(old) != count:
        raise RuntimeError(f'{name}: expected {count} purge anchors, got {data.count(old)}: {old[:90]!r}')
    path.write_text(data.replace(old, new), encoding='utf-8')

for name in ['device-project-purge.html','device-project-purge-page.js','device-project-purge-store.js','device-project-purge-fence.js']:
    if not (S/name).is_file():
        raise RuntimeError(f'Incomplete purge release: {name}')

# The first check runs before record-store migration, deferred journal replay or any cloud module.
replace('index.html','<script src="./blob-sha256.js',f'<script src="./device-project-purge-fence.js?v={TAG}"></script><script src="./blob-sha256.js')
replace('index.html','(async()=>{try{',f'(async()=>{{try{{if(!{FENCE}||{FENCE}.version!==1||{FENCE}.stateVersion!==2)throw Error("端末の案件削除機能を読み込めません。通信できる場所で画面を更新してください。");{FENCE}.assertReady();if(window.SentlogRecords?.projectPurgeFenceVersion!==1)throw Error("端末の案件削除に対応した保存処理を読み込めません。画面を更新してください。");')
replace('index.html',"const deps=[",f"const deps=[['device-project-purge-fence.js?v={TAG}','{MARKER}'],")
replace('index.html',"[[5,'sentlog-photo-grid-layout-v1']",f"[[6,'{MARKER}'],[5,'sentlog-photo-grid-layout-v1']")
replace('index.html',"let html=parts.join('');",f"let html=parts.join('');html=html.replace('</head>','<script src=\"./device-project-purge-fence.js?v={TAG}\"></'+'script></head>');html=html.replace('</body>','<script>window.SentlogDeviceProjectPurgeFence.installEntry();</'+'script></body>');")
replace('index.html',"box.append(title,message,retry,storageMaintenance,storageCheck,storageRestore,cloudCheck);", "const purgeLink=document.createElement('a');purgeLink.href='./device-project-purge.html';purgeLink.textContent='端末の案件データを削除・中断した削除を再開';purgeLink.style.cssText=storageCheck.style.cssText;box.append(title,message,retry,purgeLink,storageMaintenance,storageCheck,storageRestore,cloudCheck);")

replace('part07.txt','async function initApp(){',f'// {MARKER}\nasync function initApp(){{\n  {FENCE}.assertReady();')
replace('part07.txt','workspace.projects=workspace.projects||[];workspace.projects.forEach',f'workspace={FENCE}.filterWorkspace(workspace);workspace.projects=workspace.projects||[];workspace.projects.forEach')
replace('part07.txt','async function migrateLegacyIfNeeded(){',f'async function migrateLegacyIfNeeded(){{\n  if({FENCE}.read().length)return;')

# Archive decisions are consulted by every legacy metadata/file sync cycle.
replace('archive.js','const isAuto=id=>fresh&&C.maySync(byCloud(id),null);',f'const isAuto=id=>!{FENCE}.isBlocked(byCloud(id)||{{projectId:id}})&&fresh&&C.maySync(byCloud(id),null);')
replace('archive.js','for(const row of rows)if(row.checking)await report(row);',f'for(const row of rows)if(row.checking&&!{FENCE}.isBlocked(row))await report(row);')
replace('archive.js','function canSync(cp,manual){',f'function canSync(cp,manual){{\n    if({FENCE}.isBlocked(cp))return false;')
replace('archive.js','function includeLocal(id,manual){',f'function includeLocal(id,manual){{if({FENCE}.isBlocked(id))return false;')
replace('archive.js',"const items=[...all.values()].filter(p=>(byLocal(p.id)?.status==='archived')===archiveView)",f"const items=[...all.values()].filter(p=>!{FENCE}.isBlocked(p.id)&&(byLocal(p.id)?.status==='archived')===archiveView)")
replace('archive.js','card.append(actions);grid.append(card);',f'if(getProject(p.id))actions.append({FENCE}.makeButton(p));card.append(actions);grid.append(card);')

# Defense at entry points, including one-shot/manual imports; deleted IDs do not reappear.
replace('pc-intake-entry.js',"await import('./cloud-sync.js?v=20261205-merge-wait');",f"await import('./cloud-sync.js?v={TAG}');")
for anchor, ref in [
    ('async function ensureCloudProject(localProject){','localProject.id'),
    ('async function collaborationEnsureProject(lp,context){','lp.id'),
    ('async function collaborationPullProject(cp,context){','cp'),
    ('async function pullProjectAssets(cloudProject,deviceId,cycleAssets=null){','cloudProject'),
]:
    replace('cloud-sync.js',anchor,anchor+f'\n  {FENCE}.assertProjectAllowed({ref});')
replace('cloud-sync.js',"return [...knownCloudProjects.values()].filter(cp=>ids.includes('*')||ids.includes(cp.client_key));",f"return [...knownCloudProjects.values()].filter(cp=>!{FENCE}.isBlocked(cp)&&(ids.includes('*')||ids.includes(cp.client_key)));")
replace('delta-sync-app-runtime.js','function current(c){',"function current(c){\n      if(root.SentlogDeviceProjectPurgeFence?.isBlocked(c.cp))return null;")
replace('delta-sync-app-runtime.js','async function context(cp){',"async function context(cp){\n      root.SentlogDeviceProjectPurgeFence?.assertProjectAllowed(cp);")
replace('pc-intake-records.js','async function commit(target,edit,ctx,options={}){',"async function commit(target,edit,ctx,options={}){\n   root.SentlogDeviceProjectPurgeFence?.assertProjectAllowed(target);")
replace('pc-intake-round.js','async function ownerCheck(ctx,t){',"async function ownerCheck(ctx,t){\n   root.SentlogDeviceProjectPurgeFence?.assertProjectAllowed(t);")
replace('pc-intake-round.js','sheets.push(...page);',"sheets.push(...page.filter(t=>!root.SentlogDeviceProjectPurgeFence?.isBlocked(t)));")
replace('pc-intake-batch.js','const pid=e.project_key,did=e.drawing_key,exists=presence(pid,did);',"const pid=e.project_key,did=e.drawing_key;root.SentlogDeviceProjectPurgeFence?.assertProjectAllowed(pid);const exists=presence(pid,did);")
replace('pc-intake-batch.js',"check(Number.isSafeInteger(e.seq)&&e.seq>after,'受信順序が一致しません。');after=e.seq;", "check(Number.isSafeInteger(e.seq)&&e.seq>after,'受信順序が一致しません。');after=e.seq;if(root.SentlogDeviceProjectPurgeFence?.isBlocked(e.project_key))continue;")

replace('pc-intake-records.js','async function addEmpty(target,ctx){',"async function addEmpty(target,ctx){\n   root.SentlogDeviceProjectPurgeFence?.assertProjectAllowed(target);")
replace('sync-view.js','async function applyCommit(cloudProject,snapshot,expectedLocal,mergeOptions=null){',f'async function applyCommit(cloudProject,snapshot,expectedLocal,mergeOptions=null){{\n    {FENCE}?.assertProjectAllowed(cloudProject);')
for anchor, drawing in [
    ('async function saveOriginal(drawingId,photoId,file,meta){','drawingId'),
    ('async function stageOriginal(drawingId,photoId,file,meta){','drawingId'),
    ('async function updatePhotoAssociation(drawingId,photoId,association){','drawingId'),
    ('async function rebindPendingOriginal(fromDrawingId,toDrawingId,photoId,meta){','toDrawingId'),
]:
    replace('original-photo-store.js',anchor,anchor+f"\n    root.SentlogDeviceProjectPurgeFence?.assertFileAllowed('photo:'+{drawing}+':'+photoId);")

# The normal durable writer cannot bypass the page's per-device tombstone.
replace('record-store.js','  function init(){',f'''  function projectPurgeStartupGuard(){{
    if(localStorage.getItem('sentlogDeviceProjectPurgesV1')!==null){{
      if(!{FENCE})throw Error('端末の案件削除状態を確認する機能が未更新です。セントログの案件一覧を開き直してください。');
      {FENCE}.assertReady();
    }}
  }}
  function init(){{
    projectPurgeStartupGuard();''')
replace('record-store.js','  function initForMaintenance(){','  function initForMaintenance(){\n    projectPurgeStartupGuard();')
replace('storage-maintenance.html','  <script src="./record-store.js?v=20261128-iphone-cutoff-memory-219" defer></script>',f'  <script src="./device-project-purge-fence.js?v={TAG}" defer></script>\n  <script src="./record-store.js?v={TAG}" defer></script>')
replace('record-store.js','    const entries=[...writes];',f'    const entries=[...writes];\n    {FENCE}?.assertWritesAllowed(entries);')
replace('record-store.js','      records=[...records];files=[...files];',f'      records=[...records];files=[...files];\n      {FENCE}?.assertWritesAllowed(records);for(const file of files){FENCE}?.assertFileAllowed(file.key);')
replace('record-store.js',"  function journalMutation(tx,{writes=[],fileWrites=[],fileDeletes=[],expectedFileStates=[],kind='batch',contexts=[],archiveRelease=null,unchangedFile=null}={},mutate){",f"  function journalMutation(tx,{{writes=[],fileWrites=[],fileDeletes=[],expectedFileStates=[],kind='batch',contexts=[],archiveRelease=null,unchangedFile=null}}={{}},mutate){{\n    {FENCE}?.assertWritesAllowed(writes);for(const file of fileWrites){FENCE}?.assertFileAllowed(file.key);")
replace('record-store.js','  function writeFile(key,value,options={}){',f'  function writeFile(key,value,options={{}}){{\n    {FENCE}?.assertFileAllowed(key);')
replace('record-store.js','    storageLifecycleVersion:1,','    projectPurgeFenceVersion:1,\n    storageLifecycleVersion:1,')

replace('phone-runtime.js','v2.43','v2.45',4)
replace('index.html',"'v2.43'","'v2.45'")

# Cache-bust every modified assembly resource and require its matching marker.
for name in ['record-store.js','archive.js','cloud-sync.js','delta-sync-app-runtime.js','pc-intake-records.js','pc-intake-round.js','pc-intake-batch.js','original-photo-store.js','sync-view.js','pc-intake-entry.js','phone-runtime.js']:
    path=S/name
    path.write_text('// '+MARKER+'\n'+path.read_text(),encoding='utf-8')
    index=S/'index.html';html=index.read_text()
    html,n=re.subn(re.escape(name)+r'\?v=[^\'\"]+',name+'?v='+TAG,html)
    if n<1:raise RuntimeError('Missing resource tag: '+name)
    html,n=re.subn(r"\['"+re.escape(name)+r"\?v="+TAG+r"','[^']+'\]",f"['{name}?v={TAG}','{MARKER}']",html)
    if n!=1:raise RuntimeError('Missing readiness resource: '+name)
    index.write_text(html,encoding='utf-8')
replace('sw.js',"'sentlog-pwa-v287'","'sentlog-pwa-v289'")
replace('sw.js','const FILES=[',"const FILES=['device-project-purge.html','device-project-purge-page.js','device-project-purge-store.js','device-project-purge-fence.js',")
print('PASS isolated device project purge and replay fences integrated')
