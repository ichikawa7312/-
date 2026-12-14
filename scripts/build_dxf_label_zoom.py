"""DXF editor zoom-only label layout: keep saved geometry intact.

This is a guarded, final-stage build transformation (after legacy feature builders).
No schema, project records, cloud sync, photographs, CAD source, or persisted
coordinates are rewritten by deployment. Existing labels at 100% are unchanged.
"""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
src = ROOT / 'sentlog/part09.txt'
swfile = ROOT / 'sentlog/sw.js'
s = src.read_text(encoding='utf-8')
sw = swfile.read_text(encoding='utf-8')

old_position = """function getLabelPos(s){
  const a=shapeAnchorPoint(s);
  return s.labelPos?{x:s.labelPos.x,y:s.labelPos.y}:a;
}"""
new_position = """function getLabelPos(s){
  const a=shapeAnchorPoint(s);
  if(!s.labelPos)return a;
  const x=Number(s.labelPos.x),y=Number(s.labelPos.y);
  if(!Number.isFinite(x)||!Number.isFinite(y))return a;
  // sentrace-dxf-label-zoom-v1: at 100% preserve the exact saved position.
  // At >100% keep the on-screen label offset stable rather than expanding it
  // with the source CAD geometry. Display-only: neither position nor zoom is
  // persisted by changing magnification; exports render at scale 1.
  const z=state.sourceType==='dxf'&&currentView==='editor'?Math.max(1,scale):1;
  return {x:a.x+(x-a.x)/z,y:a.y+(y-a.y)/z};
}"""
old_start = "labelDrag={id,pointerId:ev.pointerId,start:p,origin:lp,moved:false,historyPushed:false};"
new_start = """// Preserve the saved, scale-1 position as the drag baseline, not the
    // zoom-adjusted display coordinate (which would jump on pointermove).
    const original=s.labelPos&&Number.isFinite(s.labelPos.x)&&Number.isFinite(s.labelPos.y)
      ?{x:s.labelPos.x,y:s.labelPos.y}:lp;
    labelDrag={id,pointerId:ev.pointerId,start:p,origin:original,moved:false,historyPushed:false};"""
old_move = "s.labelPos={x:labelDrag.origin.x+dx,y:labelDrag.origin.y+dy};"
new_move = """// Convert pointer movement back to the 100%-equivalent stored position.
    // The visible label then tracks the pointer at 100%, 200% or 800%.
    const labelZoom=state.sourceType==='dxf'?Math.max(1,scale):1;
    s.labelPos={x:labelDrag.origin.x+dx*labelZoom,y:labelDrag.origin.y+dy*labelZoom};"""

for before,after in [(old_position,new_position),(old_start,new_start),(old_move,new_move)]:
    if s.count(before)!=1:
        raise RuntimeError('Zoom-name source anchor mismatch: '+repr(before[:90])+'; occurrences '+str(s.count(before)))
    s=s.replace(before,after,1)

versions=re.findall(r'sentlog-pwa-v(\d+)',sw)
if len(versions)!=1:
    raise RuntimeError('PWA offline cache release anchor missing or ambiguous')
old_cache='sentlog-pwa-v'+versions[0]
new_cache='sentlog-pwa-v'+str(int(versions[0])+1)
if "'part09.txt'" not in sw and not ("Array.from({length:9}" in sw and "part0" in sw):
    raise RuntimeError('The drawing editor must remain cached offline')
sw=sw.replace(old_cache,new_cache)
src.write_text(s,encoding='utf-8')
swfile.write_text(sw,encoding='utf-8')
print('PASS DXF label zoom display: exact 100% placement, stable zoomed screen offsets, drag inverse, offline cache '+new_cache)
