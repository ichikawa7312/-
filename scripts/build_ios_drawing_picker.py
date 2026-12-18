"""Final-stage iOS/iPadOS drawing picker fix; no record or sync changes."""
from pathlib import Path
import re

ROOT=Path(__file__).resolve().parents[1]
dxf=ROOT/'sentlog/dxf.js'
index=ROOT/'sentlog/index.html'
sw=ROOT/'sentlog/sw.js'
source=dxf.read_text(encoding='utf-8')
html=index.read_text(encoding='utf-8')
worker=sw.read_text(encoding='utf-8')
old="""for(const id of ['fileInput','drawingAddInput']){const input=$(id);if(input)input.accept=(input.accept||'application/pdf,image/*')+',.dxf,application/dxf';}"""
new=r"""// sentrace-ios-drawing-picker-v1: iOS Files can disable uncommon extensions
// even when .dxf is listed in accept. Let the native picker show all files;
// reject unsupported types before the existing create/replace handlers run.
const appleMobilePicker=/iPhone|iPad|iPod/i.test(navigator.userAgent||'') ||
 (/Mac/i.test(navigator.platform||'') && navigator.maxTouchPoints>1);
for(const id of ['fileInput','drawingAddInput']){
 const input=$(id);if(!input)continue;
 if(!appleMobilePicker){
  input.accept=(input.accept||'application/pdf,image/*')+',.dxf,application/dxf';
  continue;
 }
 input.removeAttribute('accept');
 input.addEventListener('change',event=>{
  const file=input.files?.[0];if(!file)return;
  const name=file.name||'',type=file.type||'';
  const supported=isDxf(file)||/\.(pdf|png|jpe?g|webp)$/i.test(name)||
   /^(application\/pdf|image\/(png|jpeg|webp))$/i.test(type);
  if(supported)return;
  event.stopImmediatePropagation();
  input.value='';
  alert('図面にはDXF・PDF・PNG・JPEG・WebPファイルを選択してください。');
 },true);
}
// end sentrace-ios-drawing-picker-v1"""
if source.count(old)!=1:
    raise RuntimeError('DXF drawing input anchor missing or ambiguous')
source=source.replace(old,new,1)
# Version the same module in the final assembled loader and rotate only
# the app's static PWA cache. Never clear IndexedDB or user assets.
versions=re.findall(r'dxf\.js\?v=[\w.-]+',html)
if len(versions)!=2 or len(set(versions))!=1:
    raise RuntimeError('DXF loader version anchors missing or inconsistent')
html=html.replace(versions[0],'dxf.js?v=ios-picker-20261218')
# Version the camera in both loader locations in this same final cache rotation.
camera_versions=re.findall(r'continuous-camera\.js\?v=[\w.-]+',html)
if len(camera_versions)!=2 or len(set(camera_versions))!=1 or "'continuous-camera.js'" not in worker:
    raise RuntimeError('Continuous camera loader or offline cache anchor missing')
html=html.replace(camera_versions[0],'continuous-camera.js?v=iphone-resume-20261218')
caches=re.findall(r'sentlog-pwa-v(\d+)',worker)
if len(caches)!=1 or "'dxf.js'" not in worker:
    raise RuntimeError('DXF offline cache anchor missing or ambiguous')
before='sentlog-pwa-v'+caches[0]
after='sentlog-pwa-v'+str(int(caches[0])+1)
worker=worker.replace(before,after)
dxf.write_text(source,encoding='utf-8')
index.write_text(html,encoding='utf-8')
sw.write_text(worker,encoding='utf-8')
print('PASS iOS drawing picker release: supported file gate before handlers, cache '+after)
