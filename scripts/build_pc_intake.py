"""Select the sync protocol before loading any legacy receiving module."""
from pathlib import Path

root = Path('sentlog')
tag = '20261206-intake-refresh'
files = ['pc-intake-records.js', 'pc-intake-files.js', 'pc-intake-round.js', 'pc-intake-batch.js', 'pc-intake-entry.js']

def replace(path, old, new, count=1):
    data = path.read_text()
    if data.count(old) != count:
        raise RuntimeError(f'{path}: changed assembly anchor {old[:80]!r}')
    path.write_text(data.replace(old, new))

def script(name, module=False):
    kind = ' type="module"' if module else ''
    return f'<script{kind} src="./{name}"><\\/script>'

prior = ['cloud-sync.js?v=20261205-merge-wait', 'pdf-recovery.js?v=20261127-pdf-save-failure-gate-211',
         'peer-photo-recovery.js?v=20261129-iphone-sync-225', 'photo-recovery.js?v=20261129-iphone-sync-225']
replace(root/'index.html', ''.join(script(name, True) for name in prior),
        ''.join(script(name+'?v='+tag, name==files[-1]) for name in files))
replace(root/'index.html', "['cloud-sync.js?v=20261205-merge-wait'",
        ''.join(f"['{name}?v={tag}','{marker}']," for name,marker in zip(files,['SentlogPcIntakeRecords','SentlogPcIntakeFiles','SentlogPcIntakeRound','SentlogPcIntakeBatch','sentlogPcIntakeStatus']))+
        "['cloud-sync.js?v=20261205-merge-wait'")
replace(root/'phone-runtime.js','v2.38','v2.42',4)
replace(root/'index.html','v2.38','v2.42')
replace(root/'index.html','session-guard.js?v=20261121-heavy-sync','session-guard.js?v='+tag,2)
replace(root/'index.html','phone-runtime.js?v=20261205-merge-wait','phone-runtime.js?v='+tag,2)
replace(root/'sw.js',"'sentlog-pwa-v281'","'sentlog-pwa-v285'")
replace(root/'sw.js','const FILES=[','const FILES=['+','.join(repr(name) for name in files)+',')
pc=Path('sentlog-pc/index.html')
replace(pc,'<button id="permissionBtn">保存許可を確認</button>',
        '<button id="permissionBtn">保存許可を確認</button>\n      <button id="intakeReceiverBtn" type="button">このPCを現場記録の受取先に指定</button>\n      <span id="intakeReceiverStatus" role="status"></span>')
replace(pc,"$('folderBtn').onclick=chooseFolder;",Path('sentlog-pc/pc-intake-claim.txt').read_text()+"$('folderBtn').onclick=chooseFolder;")
# Legacy folder delivery remains available for previously sent assets only on the selected PC.
replace(pc,'const list=await pendingAssets();',"""const target=await rest('/rest/v1/rpc/sentlog_pc_intake_receiver_v1',{method:'POST',body:JSON.stringify({p_action:'inspect'})});
  if(target.receiver&&(!target.active||localStorage.getItem(DEVICE_KEY)!==target.receiver)){
    setSync('受取先は別の会社PCです','warn');return;
  }
  const list=await pendingAssets();""")

# Prevent a running legacy worker from completing a receive under a newly selected route.
blocked = "window.sentlogLegacyScopeAllowed?.()===false"
for anchor in ['function collaborationAvailable(){','function editSyncAvailable(){']:
    replace(root/'cloud-sync.js',anchor,anchor+'if('+blocked+')return false;')
replace(root/'cloud-sync.js','function collaborationAssertOwner(owner){','function collaborationAssertOwner(owner){if('+blocked+")throw Error('同期先を再確認してください。');")
replace(root/'cloud-sync.js','  const validate=()=>{\n    const currentGeneration=', '  const validate=()=>{\n    if('+blocked+")throw Error('同期先を再確認してください。');\n    const currentGeneration=")
for name, anchor in [('pdf-recovery.js','async function run(){'),('photo-recovery.js','async function run(manual=false){'),
                     ('peer-photo-recovery.js','async function run(force=false){')]:
    replace(root/name,anchor,anchor+'if('+blocked+')return;')
# A legacy-only account can find the selection screen from the normal desktop app.
replace(root/'cloud-sync.js','  updateCloudUI();installMergeHistory();', '''  if(deviceType()==='browser'){
    const receiverLink=document.createElement('a');receiverLink.href='../sentlog-pc/';receiverLink.textContent='会社PCの受取先を設定';
    scopeLink.after(receiverLink);
  }
  updateCloudUI();installMergeHistory();''')

replace(root/'record-store.js','    async applyProjection({scope:inputScope,',
        (root/'pc-intake-store.txt').read_text()+'    async applyProjection({scope:inputScope,')
replace(root/'sync-view.js','const applied=await window.SentlogRecords.deltaJournal.applyProjection({...mergeOptions.deltaProjection,writes,validate});',
        '''const journal=window.SentlogRecords.deltaJournal;
        const apply=mergeOptions.deltaProjection.companyIntake?journal.applyCompanyIntake:journal.applyProjection;
        const applied=await apply.call(journal,{...mergeOptions.deltaProjection,writes,validate});''')
for resource, previous in [('record-store.js','20261203-iphone-live-sync'),('sync-view.js','20261128-iphone-cutoff-memory-219')]:
    replace(root/'index.html',resource+'?v='+previous,resource+'?v='+tag,2)

replace(root/'collaboration-editor.js',"if(navigator.onLine&&localFirst)","if(navigator.onLine&&localFirst&&!root.sentlogPcIntakeLocalEdits?.())")
replace(root/'collaboration-editor.js','if(!localOnly&&navigator.onLine){', '''if(!localOnly&&navigator.onLine&&root.sentlogPcIntakeLocalEdits?.()&&d.kind==='comment-edit'){
        await root.SentlogRecords.flush();root.SentlogRecords.assertSafe();
      }else if(!localOnly&&navigator.onLine){''')
replace(root/'collaboration-editor.js',"const checked=await root.sentlogCollabRefresh?.(c.projectId);if(checked?.fresh!==true)throw Error('最新の候補をまだ確認できていません。');", '''const local=root.sentlogPcIntakeLocalEdits?.();
      if(local){await root.SentlogRecords.flush();root.SentlogRecords.assertSafe();}
      else if((await root.sentlogCollabRefresh?.(c.projectId))?.fresh!==true)throw Error('最新の候補をまだ確認できていません。');''')
replace(root/'index.html','collaboration-editor.js?v=20261128-local-damage-decisions-221','collaboration-editor.js?v='+tag,2)
