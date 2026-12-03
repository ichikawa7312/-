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
# Never run the independent checkpoint uploader before the protected binding
# guard. Its own scope validation also checks the current device on each I/O.
change("      restartTicket=window.SentlogIphoneSyncRestartGuard?.begin({owner:context.owner,device:deviceId,project:id,phase:'metadata'});",
       """      restartTicket=window.SentlogIphoneSyncRestartGuard?.begin({owner:context.owner,device:deviceId,project:id,phase:'metadata'});
      if(cp&&lp){
        try{await deliverCheckpointPhotos(cp,deviceId,context);}
        catch(error){context.assertCurrent();console.warn('未送信写真の確認を保留',error?.code||error?.name);}
      }""")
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
# The recovery branch adds a restart ticket to both workers. Preserve
# ticket completion and suppress only metadata eviction while files are read.
change("      let stage='図面・写真の受信',restartTicket=null;\n      try{",
       "      let stage='図面・写真の受信',restartTicket=null;\n      readingProjectFiles.add(id);\n      try{")
change('\n    }finally{window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);}',
       '\n    }finally{if(!readingProjectFiles.has(id))window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);}')
change('\n      }finally{window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);}',
       '\n      }finally{readingProjectFiles.delete(id);window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);}')
(root / 'cloud-sync.js').write_text(cloud)
# Complete a multi-page photo run on one replica before idle eviction.
app=root/'delta-sync-app-runtime.js'
source=app.read_text()
assert source.count('const synced=await c.assets.sync(currentState);')==1
app.write_text(source.replace('const synced=await c.assets.sync(currentState);',
    'const synced=await c.assets.sync({...currentState,finishPages:true});'))

phone=root/'phone-runtime.js'
assert phone.read_text().count('v2.29')==4
phone.write_text(phone.read_text().replace('v2.29','v2.35'))
# Each changed module has its own preflight marker as well as its versioned URL.
index=(root/'index.html').read_text()
updated={'cloud-sync','phone-runtime','delta-sync-drawing-review','delta-sync-migration-recovery'}
for name in ('cloud-sync','record-store','delta-sync-migration-recovery','delta-sync-drawing-review','delta-sync-app-runtime','delta-sync-asset-runtime','delta-sync-asset-transport','delta-sync-transport','phone-runtime'):
    pattern=rf'{name}\.js\?v=[A-Za-z0-9._-]+'
    found=re.findall(pattern,index)
    if len(found)!=2 or len(set(found))!=1:
        raise ValueError('Inconsistent resources: '+name)
    module=root/(name+'.js')
    marker='v2.35' if name=='phone-runtime' else ('sentlog-235-' if name in updated else 'sentlog-233-')+name
    if name!='phone-runtime':
        module.write_text('// '+marker+'\n'+module.read_text())
    index,n=re.subn(r"\['"+re.escape(found[0])+r"','[^']+'\]", "['"+found[0]+"','"+marker+"']",index)
    assert n==1
    version='20261203-drawing-candidates' if name in updated else '20261203-iphone-live-sync'
    index=index.replace(found[0],name+'.js?v='+version)
(root/'index.html').write_text(index)
worker=(root/'sw.js').read_text()
# The guarded legacy lifecycle build already advances v275 to v277.
# The integrated candidate must not reuse either parent's cache identity.
assert worker.count("sentlog-pwa-v277")==1
(root/'sw.js').write_text(worker.replace("sentlog-pwa-v277","sentlog-pwa-v279"))
