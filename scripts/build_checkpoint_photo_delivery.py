"""Integrate bounded repair with the final, assembled Pages client."""
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1] / 'sentlog'
cloud = (root / 'cloud-sync.js').read_text()
def change(old, new, count=1):
    global cloud
    if cloud.count(old) != count:
        raise ValueError('Unexpected sync integration point: '+old[:100])
    cloud = cloud.replace(old,new)

# Keep the status visible after an explicit sync so users can follow real progress.
change("onclick=()=>{closeModal();syncNow({force:true})}", "onclick=()=>{void syncNow({force:true})}")
change("updateCloudUI();closeModal();syncNow();", "updateCloudUI();syncNow();")
change('async function collaborationMetadataRound(ids,context){',
       (root / 'checkpoint-photo-delivery.txt').read_text()+'\nasync function collaborationMetadataRound(ids,context){')
# A device still migrating may need checkpoint photos before it can open the
# project. Already active replicas can exchange every drawing edit first.
change('  for(const id of roundCandidates){', """  const activePhotoProjects=[];
  for(const id of roundCandidates){""")
change('    const previous=collaborationMetadataFailures.get(id);', """    if(cp&&lp){
      if(checkpointReplicaActive(cp,deviceId,context.owner))activePhotoProjects.push(cp);
      else await checkCheckpointPhotos(cp,deviceId,context);
    }
    const previous=collaborationMetadataFailures.get(id);""")
change('  for(const id of needsFiles)', """  for(const cp of activePhotoProjects){
    context.assertCurrent();
    await checkCheckpointPhotos(cp,deviceId,context);
  }
  for(const id of needsFiles)""")
change('  sentlogDrawingReview.clear();sentlogDeltaApp.reset();','  checkpointPhotoPages.clear();sentlogDrawingReview.clear();sentlogDeltaApp.reset();')
# A WebKit process killed during one project must not start with that same
# candidate indefinitely on reload. The saved ID is only a scheduling hint.
change('  const roundCandidates=iphoneBackgroundWildcard?', """  if(iphoneBackgroundWildcard&&candidates.length>1){
    try{
      const last=localStorage.getItem('sentlogAuditPosition:'+context.owner+':'+deviceId);
      const at=candidates.indexOf(last);
      if(at>=0)candidates.push(...candidates.splice(0,at+1));
    }catch{}
  }
  const roundCandidates=iphoneBackgroundWildcard?""")
change('  for(const id of roundCandidates){\n    iphoneAuditRemainder.delete(id);', '''  for(const id of roundCandidates){
    iphoneAuditRemainder.delete(id);
    if(iphoneAutoSync&&!context.force)try{
      localStorage.setItem('sentlogAuditPosition:'+context.owner+':'+deviceId,id);
    }catch{}''')
# Legacy PDF/CAD handling never consumes the delta photo rows it was listing.
change('async function readProjectAssets(projectId,fields,{availableOnly=false}={})',
       'async function readProjectAssets(projectId,fields,{availableOnly=false,withoutPhotos=false}={})')
change("(availableOnly?'&status=neq.storage_deleted':'')+'&select='+enc(select)", "(withoutPhotos?'&kind=neq.photo':'')+(availableOnly?'&status=neq.storage_deleted':'')+'&select='+enc(select)")
change('const assets=await readProjectAssets(cloudProject.id,fields);',
       'const assets=await readProjectAssets(cloudProject.id,fields,{withoutPhotos:window.sentlogDeltaOwnsProject(cloudProject.id)});')
# On mobile a successful bounded page is normal progress. Keep genuine
# missing/corrupt files visible and retain the legacy failure backoff.
change("if(!photos.complete)throw Object.assign(", """if(!photos.complete&&!photos.issues.length){
            deferred.add(id);retryById[id]=Date.now()+3000;
          }else if(!photos.complete)throw Object.assign(""",2)
# Metadata notifications can arrive while the file worker holds a lazy project.
change('const iphoneAuditRemainder=new Set();','const iphoneAuditRemainder=new Set();\nconst readingProjectFiles=new Set();')
change("      let stage='図面・写真の受信';context.report(stage,id);","      readingProjectFiles.add(id);\n      let stage='図面・写真の受信';context.report(stage,id);")
change('\n    }finally{window.SentlogRecords?.evictProject?.(id);}', '\n    }finally{if(!readingProjectFiles.has(id))window.SentlogRecords?.evictProject?.(id);}')
change('\n      }finally{window.SentlogRecords?.evictProject?.(id);}', '\n      }finally{readingProjectFiles.delete(id);window.SentlogRecords?.evictProject?.(id);}')
# Background jobs retain their position on COLLAB_PAUSED. Yield only
# between completed units, including when several projects share one audit.
change('  for(const id of roundCandidates){\n', '  for(const id of roundCandidates){\n    yieldToManualMerge();\n')
change('  for(const cp of activePhotoProjects){\n', '  for(const cp of activePhotoProjects){\n    yieldToManualMerge();\n')
change("      readingProjectFiles.add(id);","      yieldToManualMerge();\n      readingProjectFiles.add(id);")
change("context.assertCurrent();const r=await uploadDrawing(cp,metadata.deviceId", "yieldToManualMerge();context.assertCurrent();const r=await uploadDrawing(cp,metadata.deviceId")
change("context.assertCurrent();const r=await collaborationUploadPhoto(cp,metadata.deviceId", "yieldToManualMerge();context.assertCurrent();const r=await collaborationUploadPhoto(cp,metadata.deviceId")
change("window.sentlogCloudIdle=async()=>", "window.sentlogCloudIdle=async({onMergeWait}={})=>")
change('const deadline=Date.now()+30000;while(syncing||collaborationMetadataWorker.running||collaborationFileWorker.running){if(Date.now()>deadline)',
       "const deadline=Date.now()+(onMergeWait?120000:30000);while(syncing||collaborationMetadataWorker.running||collaborationFileWorker.running){if(onMergeWait){onMergeWait();if(Date.now()>deadline)throw Error('処理中の記録・ファイルから応答がないため、統合を開始できませんでした。端末の記録を保持しています。');}if(Date.now()>deadline)")
(root / 'cloud-sync.js').write_text(cloud)
# Complete a multi-page photo run on one replica before idle eviction.
app=root/'delta-sync-app-runtime.js'
source=app.read_text()
assert source.count('const synced=await c.assets.sync(currentState);')==1
app.write_text(source.replace('const synced=await c.assets.sync(currentState);',
    'const synced=await c.assets.sync({...currentState,finishPages:true});'))

phone=root/'phone-runtime.js'
assert phone.read_text().count('v2.29')==4
phone.write_text(phone.read_text().replace('v2.29','v2.38'))
# Each changed module has its own preflight marker as well as its versioned URL.
index=(root/'index.html').read_text()
updated={'cloud-sync','phone-runtime','delta-sync-drawing-review','delta-sync-migration-recovery'}
for name in ('cloud-sync','delta-sync-app-bridge','record-store','delta-sync-migration-recovery','delta-sync-drawing-review','delta-sync-app-runtime','delta-sync-asset-runtime','delta-sync-asset-transport','delta-sync-transport','phone-runtime'):
    pattern=rf'{name}\.js\?v=[A-Za-z0-9._-]+'
    found=re.findall(pattern,index)
    if len(found)!=2 or len(set(found))!=1:
        raise ValueError('Inconsistent resources: '+name)
    module=root/(name+'.js')
    marker='v2.38' if name=='phone-runtime' else ('sentlog-235-' if name in updated else 'sentlog-233-')+name
    if name=='delta-sync-app-bridge':marker='sentlog-ipad-record-replay'
    if name in ('cloud-sync','delta-sync-asset-runtime','delta-sync-app-runtime'):marker='sentlog-manual-merge-yield-'+name
    if name!='phone-runtime':
        module.write_text('// '+marker+'\n'+module.read_text())
    index,n=re.subn(r"\['"+re.escape(found[0])+r"','[^']+'\]", "['"+found[0]+"','"+marker+"']",index)
    assert n==1
    version='20261203-drawing-candidates' if name in updated else '20261203-iphone-live-sync'
    if name=='delta-sync-app-bridge':version='20261205-ipad-replay'
    if name in ('cloud-sync','phone-runtime','delta-sync-asset-runtime','delta-sync-app-runtime'):version='20261205-merge-wait'
    index=index.replace(found[0],name+'.js?v='+version)
(root/'index.html').write_text(index)
worker=(root/'sw.js').read_text()
assert worker.count("sentlog-pwa-v273")==1
(root/'sw.js').write_text(worker.replace("sentlog-pwa-v273","sentlog-pwa-v281"))
