"""Limit continuous iPhone peer-photo candidate scans without dropping recovery.

Run after the v2.23 original-first release and all pinned legacy builders.
One scan covers <=1,200 pending receipt rows, no more than 15 asset-list RPCs.
The cursor continues on the next pass and rotates even if no photo can send.
No original/photo/PDF data or server schema mutation.
"""
from pathlib import Path
import re,subprocess
ROOT=Path(__file__).resolve().parents[1]
PATH=ROOT/'sentlog/peer-photo-recovery.js'
INDEX=ROOT/'sentlog/index.html'
SW=ROOT/'sentlog/sw.js'
PHONE=ROOT/'sentlog/phone-runtime.js'
PC=ROOT/'sentlog-pc/index.html'
s=PATH.read_text(encoding='utf-8')
def change(old,new,count=1):
    global s
    n=s.count(old)
    if n!=count:raise RuntimeError(f'Peer scan integration changed ({n}/{count}): {old[:120]!r}')
    s=s.replace(old,new)

assert 'function createSentlogDeliveryGuard(' in s
assert "const deliveryGuard=createSentlogDeliveryGuard();" in s
assert "status=eq.storage_deleted&id=in." in s
change(" let busy=false,message='',uploadedTotal=0;",
""" // A receiver with 4,000+ old photo requests must not make hundreds of
 // irrelevant asset metadata requests every minute.
 let requestCursor=null,requestCursorScope='',peerScanOwner='',nextScanAt=0,scanFailures=0;
 let busy=false,message='',uploadedTotal=0;""")
change("   const out=[];let last=null;\n   for(;;){",
"""   const scope=JSON.stringify([sessions()?.user?.id||'',localStorage.getItem('sentlogCloudDeviceV1')||'',...peerIds.slice().sort()]);
   if(scope!==requestCursorScope){requestCursorScope=scope;requestCursor=null;}
   const out=[];let last=requestCursor,exhausted=false;
   for(let page=0;page<3;page++){""")
change("     if(!Array.isArray(rows))throw Object.assign(new TypeError('写真の受信待ち一覧の応答形式を確認できません。次回の確認で再試行します。'),\n       {code:'PEER_PHOTO_REQUESTS_FORMAT'});if(!rows.length)return out;",
"""     if(!Array.isArray(rows))throw Object.assign(new TypeError('写真の受信待ち一覧の応答形式を確認できません。次回の確認で再試行します。'),
       {code:'PEER_PHOTO_REQUESTS_FORMAT'});if(!rows.length){exhausted=true;break;}""")
change("       last=row;out.push(row);\n     }\n   }\n }\n async function readLocal(key){",
"""       last=row;out.push(row);
     }
     if(rows.length<400){exhausted=true;break;}
   }
   // Only complete, validated pages advance the request cursor.
   // No receipt is marked received or removed by this scan.
   requestCursor=exhausted?null:last;
   return out;
 }
 async function readLocal(key){""")
change(""" async function run(){
   if(busy||document.hidden||!navigator.onLine||window.sentlogImporting||!window.SentlogRecords?.ready)return;
   const id=localStorage.getItem('sentlogCloudDeviceV1');if(!id||!sessions()?.access_token)return;
   if(!deliveryGuard.begin(JSON.stringify([sessions()?.user?.id,id])))return;
   busy=true;let cycleFailed=false;""",
""" async function run(force=false){
   if(busy||document.hidden||!navigator.onLine||window.sentlogImporting||!window.SentlogRecords?.ready)return;
   const id=localStorage.getItem('sentlogCloudDeviceV1'),owner=sessions()?.user?.id;
   if(!id||!sessions()?.access_token||!owner)return;
   const scope=JSON.stringify([owner,id]);
   if(peerScanOwner!==scope){
     peerScanOwner=scope;requestCursor=null;requestCursorScope='';
     nextScanAt=0;scanFailures=0;
   }
   if(force!==true&&Date.now()<nextScanAt)return;
   if(!deliveryGuard.begin(scope))return;
   busy=true;let cycleFailed=false;""")
change("     const devices=await allRows('sentlog_devices','active=eq.true&select=id,last_seen_at,device_type');",
"""     const devices=await allRows('sentlog_devices','active=eq.true&select=id,last_seen_at,device_type');
     nextScanAt=Date.now()+60000;""")
change("     const pending=await requests(peers.map(d=>d.id));",
"""     const pending=await requests(peers.map(d=>d.id));
     scanFailures=0;""")
change("   }catch(e){cycleFailed=true;deliveryGuard.fail(e);show('写真補完の確認：'+(e.name==='AbortError'?'通信が途中で止まりました。次回の確認で再試行します。':e.message));}",
"""   }catch(e){
     cycleFailed=true;deliveryGuard.fail(e);
     scanFailures=Math.min(scanFailures+1,5);
     nextScanAt=Date.now()+Math.min(300000,30000*2**(scanFailures-1));
     show('写真補完の確認：'+(e.name==='AbortError'?'通信が途中で止まりました。次回の確認で再試行します。':e.message));
   }""")
change(" window.sentlogCheckPeerPhotos=run;\n Promise.resolve(window.sentlogAppReady).then(()=>{setTimeout(run,4500);setInterval(run,15000);});",
""" window.sentlogCheckPeerPhotos=()=>run(true);
 Promise.resolve(window.sentlogAppReady).then(()=>{setTimeout(run,4500);setInterval(run,60000);});""")
change(" document.addEventListener('click',e=>{if(e.target?.closest?.('#sentlogCloudSyncNow'))run();if(message)show(message);});",
" document.addEventListener('click',e=>{if(e.target?.closest?.('#sentlogCloudSyncNow'))run(true);if(message)show(message);});")
index=INDEX.read_text(encoding='utf-8')
old='peer-photo-recovery.js?v=20261127-storage-recovery-204'
new='peer-photo-recovery.js?v=20261129-bounded-peer-224'
assert index.count(old)==2 and new not in index
assert "['peer-photo-recovery.js?v=20261127-storage-recovery-204','sentlog-drawing-recovery-v201']" in index
index=index.replace(old,new)
assert index.count("['phone-runtime.js?v=222','v2.23']")==1
index=index.replace("['phone-runtime.js?v=222','v2.23']","['phone-runtime.js?v=222','v2.24']")
sw=SW.read_text(encoding='utf-8')
phone=PHONE.read_text(encoding='utf-8')
pc=PC.read_text(encoding='utf-8')
assert sw.count('sentlog-pwa-v265')==1
assert 'v2.23' in phone and 'v2.23' in pc
# Validation is complete before files are written.
PATH.write_text(s,encoding='utf-8')
INDEX.write_text(index,encoding='utf-8')
SW.write_text(sw.replace('sentlog-pwa-v265','sentlog-pwa-v266'),encoding='utf-8')
PHONE.write_text(phone.replace('v2.23','v2.24'),encoding='utf-8')
PC.write_text(pc.replace('v2.23','v2.24'),encoding='utf-8')
for p in (ROOT/'tests').iterdir():
    if p.suffix not in ('.py','.cjs') or p.name=='peer_scan_budget.test.cjs':continue
    before=p.read_text(encoding='utf-8')
    after=before.replace(old,new).replace(
      r'peer-photo-recovery\.js\?v=20261127-storage-recovery-204',
      r'peer-photo-recovery\.js\?v=20261129-bounded-peer-224')
    after=after.replace('sentlog-pwa-v265','sentlog-pwa-v266').replace('v2.23','v2.24')
    if after!=before:p.write_text(after,encoding='utf-8')
subprocess.run(['node','--check','sentlog/peer-photo-recovery.js'],cwd=ROOT,check=True)
subprocess.run(['node','tests/peer_photos.test.cjs'],cwd=ROOT,check=True)
subprocess.run(['node','tests/peer_scan_budget.test.cjs'],cwd=ROOT,check=True)
print('PASS v2.24 bounded peer backlog scans: 1200 requests/60s, cursor fairness, preserved SHA/photo source')
