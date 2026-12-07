
const $=id=>document.getElementById(id);
const svg=$('svg'), canvas=$('bgCanvas'), ctx=canvas.getContext('2d'), empty=$('empty'), loading=$('loading'), saveStatus=$('saveStatus');
let tool='pan', scale=1, tx=0, ty=0, selected=null, drawing=null, panStart=null, labelDrag=null, pdfDoc=null, activeBlobUrl=null;
let photoRenderSeq=0,photoThumbUrls=[],viewerPhotoUrl=null;
const activeTouches=new Map();let pinchStart=null, gestureLock=false;
function freshDrawingState(projectName=''){return {project:projectName,sourceType:null,fileName:'',pageCount:1,currentPage:1,width:1200,height:800,shapes:[],nextGlobalNo:1,typeCounters:{},pageSettings:{},pdfPageInfo:{},pageRotations:{},leaderMarker:'open-circle'}}
let state=freshDrawingState('');
const WORKSPACE_KEY='surveyFieldNoteWorkspaceV1';
const DRAWING_KEY_PREFIX='surveyFieldNoteDrawingV1:';
let workspace={projects:[]},activeProjectId=null,activeDrawingId=null,currentView='projects';
const pageHistory={};
function cloneShapes(v){return JSON.parse(JSON.stringify(v))}
function historyFor(page=state.currentPage){const k=String(page);return pageHistory[k]||(pageHistory[k]={undo:[],redo:[]})}
function snapshotPage(page=state.currentPage){return cloneShapes(state.shapes.filter(s=>(s.page||1)===page))}
function pushHistory(page=state.currentPage){const h=historyFor(page);h.undo.push(snapshotPage(page));if(h.undo.length>80)h.undo.shift();h.redo=[];updateHistoryButtons()}
// type-only-history-v156: the global-number input is no longer present.
function restorePageSnapshot(snapshot,page=state.currentPage){
  // Preserve original cross-page order when an edit (such as reclassification)
  // leaves the number of shapes unchanged. Type numbering uses this order.
  const originals=cloneShapes(snapshot),count=state.shapes.filter(s=>(s.page||1)===page).length;
  if(count===originals.length){
    let i=0;state.shapes=state.shapes.map(s=>(s.page||1)===page?originals[i++]:s);
  }else state.shapes=state.shapes.filter(s=>(s.page||1)!==page).concat(originals);
  rebuildNumberingState();selected=null;$('typeNo').value='未選択';setSelectionControls();updateMeasureResult();render();persist();updateHistoryButtons();
}
function updateHistoryButtons(){const h=historyFor();const u=$('undoBtn'),r=$('redoBtn');if(u)u.disabled=h.undo.length===0;if(r)r.disabled=h.redo.length===0}
function clearAllHistory(){Object.keys(pageHistory).forEach(k=>delete pageHistory[k]);updateHistoryButtons()}
function undo(){const h=historyFor();if(!h.undo.length)return;h.redo.push(snapshotPage());const prev=h.undo.pop();restorePageSnapshot(prev)}
function redo(){const h=historyFor();if(!h.redo.length)return;h.undo.push(snapshotPage());const next=h.redo.pop();restorePageSnapshot(next)}
const NS='http://www.w3.org/2000/svg';
if(window.pdfjsLib){pdfjsLib.GlobalWorkerOptions.workerSrc='./vendor/export-pdf.worker.min.js'}

function uid(){return crypto.randomUUID?crypto.randomUUID():'id-'+Date.now()+'-'+Math.random().toString(16).slice(2)}
function drawingStorageKey(id){return DRAWING_KEY_PREFIX+id}
function saveWorkspace(){window.SentlogRecords.setItem(WORKSPACE_KEY,JSON.stringify(workspace))}
function getProject(id=activeProjectId){return workspace.projects.find(p=>p.id===id)||null}
function getDrawingMeta(projectId=activeProjectId,drawingId=activeDrawingId){const p=getProject(projectId);return p?.drawings?.find(d=>d.id===drawingId)||null}
function nowText(ts){if(!ts)return '';try{return new Intl.DateTimeFormat('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(ts))}catch{return ''}}
function updateActiveMeta(){
  const p=getProject(),d=getDrawingMeta();if(!p||!d)return;
  d.fileName=state.fileName||d.fileName||'';d.sourceType=state.sourceType||d.sourceType||'';d.pageCount=state.pageCount||1;d.shapeCount=(state.shapes||[]).length;d.photoCount=(state.shapes||[]).reduce((n,s)=>n+(s.photos?.length||0),0);d.updatedAt=Date.now();p.updatedAt=d.updatedAt;saveWorkspace();
}
function persist(){
  if(activeDrawingId){window.SentlogRecords.setItem(drawingStorageKey(activeDrawingId),JSON.stringify(state));updateActiveMeta()}
  // Writes are batched atomically before the microtask queue drains.
}
function showError(msg){const el=$('errorBanner');el.textContent=msg;el.style.display=msg?'block':'none'}
function setLoading(on){loading.style.display=on?'grid':'none'}

async function putDBFile(key, file) { return window.SentlogRecords.writeFile(key, file); }
async function getDBFile(key) { return window.SentlogRecords.readFile(key); }
async function saveBackgroundFile(file,drawingId=activeDrawingId){if(!drawingId)return;return putDBFile('background:'+drawingId,file)}
async function getBackgroundFile(drawingId=activeDrawingId){if(!drawingId)return null;return getDBFile('background:'+drawingId)}
function photoDBKey(photoId,drawingId=activeDrawingId){return `photo:${drawingId}:${photoId}`}
async function savePhotoBlob(photoId,blob,drawingId=activeDrawingId){if(!drawingId||!photoId)return;return putDBFile(photoDBKey(photoId,drawingId),blob)}
async function getPhotoBlob(photoId,drawingId=activeDrawingId){if(!drawingId||!photoId)return null;return getDBFile(photoDBKey(photoId,drawingId))}
function revokePhotoThumbUrls(){photoThumbUrls.forEach(u=>URL.revokeObjectURL(u));photoThumbUrls=[]}
async function preparePhoto(file){
  if(!file||!String(file.type||'').startsWith('image/'))return file;
  try{
    const url=URL.createObjectURL(file);
    const img=await new Promise((resolve,reject)=>{const im=new Image();im.onload=()=>resolve(im);im.onerror=reject;im.src=url});
    const maxSide=1920,ratio=Math.min(1,maxSide/Math.max(img.naturalWidth||img.width,img.naturalHeight||img.height));
    const w=Math.max(1,Math.round((img.naturalWidth||img.width)*ratio)),h=Math.max(1,Math.round((img.naturalHeight||img.height)*ratio));
    const c=document.createElement('canvas');c.width=w;c.height=h;const cctx=c.getContext('2d');cctx.drawImage(img,0,0,w,h);URL.revokeObjectURL(url);
    const blob=await new Promise(resolve=>c.toBlob(resolve,'image/jpeg',0.84));return blob||file;
  }catch{return file}
}
function selectedShape(){return state.shapes.find(x=>x.id===selected)||null}
async function addPhotosToSelected() { throw new Error('写真の保存を準備中です。'); }
async function removeSelectedPhoto(photoId){
  const s=selectedShape();if(!s)return;pushHistory();s.photos=(s.photos||[]).filter(p=>p.id!==photoId);persist();await renderSelectedPhotos();
}
async function openPhotoViewer(photoId,name=''){
  const blob=await getPhotoBlob(photoId);if(!blob)return; if(viewerPhotoUrl)URL.revokeObjectURL(viewerPhotoUrl);viewerPhotoUrl=URL.createObjectURL(blob);$('photoViewerImg').src=viewerPhotoUrl;$('photoViewerName').textContent=name||'変状写真';$('photoViewer').classList.add('open');$('photoViewer').setAttribute('aria-hidden','false');
}
function closePhotoViewer(){$('photoViewer').classList.remove('open');$('photoViewer').setAttribute('aria-hidden','true');$('photoViewerImg').removeAttribute('src');if(viewerPhotoUrl){URL.revokeObjectURL(viewerPhotoUrl);viewerPhotoUrl=null}}
// sentlog-camera-order-return-v1
// sentlog-photo-grid-layout-v1
async function renderSelectedPhotos(){
  const seq=++photoRenderSeq;revokePhotoThumbUrls();const grid=$('photoGrid'),emptyEl=$('photoEmpty'),count=$('photoCount');if(!grid)return;grid.innerHTML='';const s=selectedShape();const photos=window.SentlogPhotoDisplayOrder?.ordered(s?.photos||[])||(s?.photos||[]).slice();count.textContent=`${photos.length}枚`;
  $('cameraBtn').disabled=!s;$('photoAddBtn').disabled=!s;
  if(!s){emptyEl.textContent='変状を選択すると写真を登録できます。';emptyEl.classList.remove('hidden');return}
  if(!photos.length){emptyEl.textContent='写真はまだありません。';emptyEl.classList.remove('hidden');return}emptyEl.classList.add('hidden');
  // Reserve every known fixed-aspect slot before any Blob wait.
  const slots=[];
  for(const meta of photos){
    if(seq!==photoRenderSeq)return;const item=document.createElement('div');item.className='photo-thumb';item.title=meta.name||'変状写真';const img=document.createElement('img');img.alt=meta.name||'変状写真';const del=document.createElement('button');del.type='button';del.className='photo-del';del.textContent='×';del.title='この写真を外す';del.onclick=e=>{e.stopPropagation();removeSelectedPhoto(meta.id)};item.onclick=()=>openPhotoViewer(meta.id,meta.name);item.append(img,del);grid.appendChild(item);
    slots.push({meta,img});
  }
  for(const {meta,img} of slots){
    if(seq!==photoRenderSeq)return;
    try{const blob=await getPhotoBlob(meta.id);if(seq!==photoRenderSeq)return;if(blob){const url=URL.createObjectURL(blob);photoThumbUrls.push(url);img.src=url}else{img.alt='写真データなし'}}catch{img.alt='読込エラー'}
  }
}

function setManagerHeader(title,back=false){$('headerTitle').textContent=title;$('navBackBtn').classList.toggle('hidden',!back);$('mobileSidebarBtn').classList.add('hidden')}
function hideAllViews(){$('projectsView').classList.add('hidden');$('drawingsView').classList.add('hidden');$('editorView').classList.add('hidden')}
function renderProjects(){
  const grid=$('projectsGrid');grid.innerHTML='';const items=workspace.projects||[];$('projectsEmpty').classList.toggle('hidden',items.length>0);
  items.slice().sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).forEach(p=>{
    const card=document.createElement('div');card.className='manager-card';card.tabIndex=0;
    const icon=document.createElement('div');icon.className='manager-folder';icon.textContent='📁';
    const title=document.createElement('div');title.className='manager-card-title';title.textContent=p.name;
    const meta=document.createElement('div');meta.className='manager-card-meta';meta.textContent=`図面 ${p.drawings?.length||0}枚`+(p.updatedAt?` / 更新 ${nowText(p.updatedAt)}`:'');
    const bottom=document.createElement('div');bottom.className='manager-card-bottom';const badge=document.createElement('span');badge.className='manager-badge';badge.textContent='案件を開く';bottom.appendChild(badge);
    card.append(icon,title,meta,bottom);card.onclick=()=>showDrawings(p.id);card.onkeydown=e=>{if(e.key==='Enter'||e.key===' ')card.click()};grid.appendChild(card);
  });
}
function renderDrawings(){
  const p=getProject();if(!p){showProjects();return}
  $('drawingProjectTitle').textContent=p.name;$('drawingProjectSummary').textContent=`${p.name}　図面 ${p.drawings?.length||0}枚`;
  const grid=$('drawingsGrid');grid.innerHTML='';const items=p.drawings||[];$('drawingsEmpty').classList.toggle('hidden',items.length>0);
  items.slice().sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)).forEach(d=>{
    const card=document.createElement('div');card.className='manager-card';card.tabIndex=0;
    const thumb=document.createElement('div');thumb.className='manager-drawing-thumb';thumb.textContent=(d.sourceType==='image'?'🖼️':'📄');
    const title=document.createElement('div');title.className='manager-card-title';title.textContent=d.name;
    const file=document.createElement('div');file.className='manager-card-meta';file.textContent=d.fileName||'図面ファイル';
    const bottom=document.createElement('div');bottom.className='manager-card-bottom';const badge=document.createElement('span');badge.className='manager-badge';badge.textContent=`${d.pageCount||1}頁 / 変状 ${d.shapeCount||0}件 / 写真 ${d.photoCount||0}枚`;const updated=document.createElement('span');updated.className='manager-card-meta';updated.textContent=d.updatedAt?nowText(d.updatedAt):'';bottom.append(badge,updated);
    card.append(thumb,title,file,bottom);card.onclick=()=>openDrawing(p.id,d.id);card.onkeydown=e=>{if(e.key==='Enter'||e.key===' ')card.click()};grid.appendChild(card);
  });
}
function showProjects(){
  if(currentView==='editor'&&activeDrawingId){persist();window.SentlogRecords.unpinDrawing?.(activeDrawingId);}currentView='projects';hideAllViews();$('projectsView').classList.remove('hidden');activeProjectId=null;activeDrawingId=null;setManagerHeader('セントレース',false);renderProjects();
}
function showDrawings(projectId){
  if(currentView==='editor'&&activeDrawingId){persist();window.SentlogRecords.unpinDrawing?.(activeDrawingId);}activeProjectId=projectId;activeDrawingId=null;currentView='drawings';hideAllViews();$('drawingsView').classList.remove('hidden');const p=getProject();setManagerHeader(p?.name||'案件',true);renderDrawings();
}
function showEditor(){
  currentView='editor';hideAllViews();$('editorView').classList.remove('hidden');const p=getProject(),d=getDrawingMeta();setManagerHeader(`${p?.name||'案件'} / ${d?.name||'図面'}`,true);$('mobileSidebarBtn').classList.remove('hidden');
}
let drawingOpenSequence=0;
async function openDrawing(projectId,drawingId){
  const opening=++drawingOpenSequence;
  const current=()=>opening===drawingOpenSequence&&activeProjectId===projectId&&activeDrawingId===drawingId&&currentView==='editor';
  const p=getProject(projectId),d=getDrawingMeta(projectId,drawingId);if(!p||!d)return;
  if(window.SentlogRecords.lazyStartup){window.SentlogRecords.pinDrawing?.(drawingId);
    try{await window.SentlogRecords.ensureDrawingLoaded(drawingId);}
    catch(error){window.SentlogRecords.unpinDrawing?.(drawingId);console.warn('Protected drawing load',error);alert('端末内の図面記録を読み込めません。上書きせず停止しました。');return;}
    if(opening!==drawingOpenSequence){window.SentlogRecords.unpinDrawing?.(drawingId);return;}}
  activeProjectId=projectId;activeDrawingId=drawingId;
  try{const saved=JSON.parse(window.SentlogRecords.getItem(drawingStorageKey(drawingId))||'null');state={...freshDrawingState(p.name),...(saved||{})}}
  catch(error){throw new Error('保存した図面の記録を読み込めません。', {cause:error})}
  state.project=p.name;state.pageSettings=state.pageSettings||{};state.pdfPageInfo=state.pdfPageInfo||{};state.pageRotations=state.pageRotations||{};state.leaderMarker=state.leaderMarker||'open-circle';state.shapes=state.shapes||[];state.shapes.forEach(s=>s.photos=s.photos||[]);
  selected=null;drawing=null;panStart=null;labelDrag=null;pdfDoc=null;clearAllHistory();showEditor();$('fileName').textContent=state.fileName||d.fileName||'未読込';syncLeaderMarkerUI();rebuildNumberingState();
  empty.style.display='grid';svg.innerHTML='';ctx.clearRect(0,0,canvas.width,canvas.height);updatePageUI();
  if (!/\.pdf$/i.test(d.fileName || d.name || '')) {render();renderSelectedPhotos();}
  const file = await getBackgroundFile(drawingId);
  if (!current()) return;
  if (!file) throw new Error('この端末に元の図面がありません。通信できる状態で取り込んでください。');
  await openFile(file, false);
}
function setupStage(w,h){state.width=Math.max(1,Math.round(w));state.height=Math.max(1,Math.round(h));canvas.width=state.width;canvas.height=state.height;canvas.style.width=state.width+'px';canvas.style.height=state.height+'px';svg.setAttribute('width',state.width);svg.setAttribute('height',state.height);svg.setAttribute('viewBox',`0 0 ${state.width} ${state.height}`);empty.style.display='none';fit();render();persist()}
const MIN_ZOOM=.05,MAX_ZOOM=8;
function clampZoom(v){return Math.min(MAX_ZOOM,Math.max(MIN_ZOOM,v))}
function updateZoomUI(){const el=$('zoomValue');if(el)el.textContent=`${Math.round(scale*100)}%`}
function fit(){if(!state.sourceType)return;const r=$('stageWrap').getBoundingClientRect();scale=Math.min((r.width-20)/state.width,(r.height-20)/state.height);scale=clampZoom(scale);tx=(r.width-state.width*scale)/2;ty=(r.height-state.height*scale)/2;applyTransform()}
function applyTransform(){$('stage').style.transform=`translate(${tx}px,${ty}px) scale(${scale})`;updateZoomUI()}
function zoomAt(nextScale,clientX,clientY){if(!state.sourceType)return;const r=$('stageWrap').getBoundingClientRect();const fx=clientX-r.left,fy=clientY-r.top;const wx=(fx-tx)/scale,wy=(fy-ty)/scale;scale=clampZoom(nextScale);tx=fx-wx*scale;ty=fy-wy*scale;applyTransform();render()}
function zoomCenter(factor){const r=$('stageWrap').getBoundingClientRect();zoomAt(scale*factor,r.left+r.width/2,r.top+r.height/2)}
function point(e){const r=$('stageWrap').getBoundingClientRect();return{x:(e.clientX-r.left-tx)/scale,y:(e.clientY-r.top-ty)/scale}}
function makeEl(tag,attrs){const el=document.createElementNS(NS,tag);Object.entries(attrs).forEach(([k,v])=>el.setAttribute(k,v));return el}
function currentShapes(){return state.shapes.filter(s=>(s.page||1)===state.currentPage)}
function formatTypeNo(n){
  if(typeof n!=='number'&&typeof n!=='string')return '';
  const value=Number(n);
  return Number.isSafeInteger(value)&&value>0?String(value):'';
}
function autoLabelFor(s){
  if(!s)return '';
  // Numeric fields are authoritative; ignore a stale cached circled autoLabel.
  // Pure formatting: never assign numbers, mutate a record, or parse a user name.
  const number=formatTypeNo(s.typeNo);
  return number?`${s.type||'変状'}-${number}`:(s.autoLabel||s.no||'');
}
function formatGlobalNo(n){return String(Number(n||0)).padStart(3,'0')}
const PAPER_SIZES={A4:[210,297],A3:[297,420],A2:[420,594],A1:[594,841],A0:[841,1189]};
function getPageSetting(page=state.currentPage){
  const key=String(page);return state.pageSettings[key]||{paperSize:'auto',orientation:'auto',scaleDenom:null,customW:null,customH:null};
}
function normalizeRotation(v){return ((Number(v)||0)%360+360)%360}
function getPageRotation(page=state.currentPage){return normalizeRotation(state.pageRotations?.[String(page)]||0)}
function updateRotationUI(){
  const isPdf=state.sourceType==='pdf',rot=getPageRotation();
  const controls=$('rotationControls'),status=$('rotationStatus');
  if(controls)controls.style.display=isPdf?'grid':'none';
  if(status){status.style.display=isPdf?'block':'none';status.textContent=`回転 ${rot}°`;}
  if($('rotateLeftBtn'))$('rotateLeftBtn').disabled=!isPdf;
  if($('rotateRightBtn'))$('rotateRightBtn').disabled=!isPdf;
}
function rotatePoint90(p,w,h,dir){
  return dir>0?{x:h-p.y,y:p.x}:{x:p.y,y:w-p.x};
}
function rotateShapeGeometry(s,w,h,dir){
  if(s.points?.length){s.points=s.points.map(p=>rotatePoint90(p,w,h,dir));}
  else if(s.kind==='rect'){
    const corners=[{x:s.x,y:s.y},{x:s.x+s.w,y:s.y},{x:s.x+s.w,y:s.y+s.h},{x:s.x,y:s.y+s.h}].map(p=>rotatePoint90(p,w,h,dir));
    const xs=corners.map(p=>p.x),ys=corners.map(p=>p.y);
    s.x=Math.min(...xs);s.y=Math.min(...ys);s.w=Math.max(...xs)-s.x;s.h=Math.max(...ys)-s.y;
  }
}
async function rotateCurrentPage(dir){
  if(state.sourceType!=='pdf'||!pdfDoc)return;
  const page=state.currentPage,oldW=state.width,oldH=state.height;
  state.shapes.filter(s=>(s.page||1)===page).forEach(s=>rotateShapeGeometry(s,oldW,oldH,dir));
  state.pageRotations=state.pageRotations||{};
  state.pageRotations[String(page)]=normalizeRotation(getPageRotation(page)+(dir>0?90:-90));
  selected=null;drawing=null;panStart=null;
  await renderPdfPage(page);
  updateRotationUI();persist();
}
function getPaperMm(page=state.currentPage,setting=getPageSetting(page)){
  let w=null,h=null,source='';
  if(setting.paperSize==='custom'){
    w=Number(setting.customW)||null;h=Number(setting.customH)||null;source='任意';
  }else if(setting.paperSize && setting.paperSize!=='auto' && PAPER_SIZES[setting.paperSize]){
    [w,h]=PAPER_SIZES[setting.paperSize];source=setting.paperSize;
  }else{
    const meta=state.pdfPageInfo?.[String(page)];if(meta){w=Number(meta.wMm)||null;h=Number(meta.hMm)||null;source='PDF自動';}
  }
  if(!w||!h)return null;
  const orientation=setting.orientation||'auto';
  const rot=getPageRotation(page),quarterTurn=rot===90||rot===270;
  if(orientation==='landscape' && h>w)[w,h]=[h,w];
  if(orientation==='portrait' && w>h)[w,h]=[h,w];
  if(orientation==='auto'){
    // Determine the page orientation before the user's display rotation, then rotate the physical paper dimensions with the PDF.
    let landscape=state.width>state.height;if(quarterTurn)landscape=!landscape;
    if(landscape&&h>w)[w,h]=[h,w];if(!landscape&&w>h)[w,h]=[h,w];
  }
  if(quarterTurn)[w,h]=[h,w];
  return {w,h,source};
}
function pageScaleDenom(page=state.currentPage){const d=Number(getPageSetting(page).scaleDenom);return d>0?d:null}
function pointPaperMm(p,page=state.currentPage){
  const paper=getPaperMm(page);if(!paper||!state.width||!state.height)return null;
  return {x:p.x*paper.w/state.width,y:p.y*paper.h/state.height};
}
function lineLengthMm(points,page=state.currentPage){
  const denom=pageScaleDenom(page);if(!denom||!points?.length)return null;let total=0;
  for(let i=1;i<points.length;i++){const a=pointPaperMm(points[i-1],page),b=pointPaperMm(points[i],page);if(!a||!b)return null;total+=Math.hypot(b.x-a.x,b.y-a.y)}
  return total*denom;
}
function polygonAreaMm2(points,page=state.currentPage){
  const denom=pageScaleDenom(page);if(!denom||!points?.length)return null;const pts=points.map(p=>pointPaperMm(p,page));if(pts.some(p=>!p))return null;let sum=0;
  for(let i=0;i<pts.length;i++){const a=pts[i],b=pts[(i+1)%pts.length];sum+=a.x*b.y-b.x*a.y}
  return Math.abs(sum)/2*denom*denom;
}
function shapeMeasurement(s){
  if(!s)return null;const page=s.page||1;if(!pageScaleDenom(page)||!getPaperMm(page))return null;
  if(s.kind==='polygon'||s.kind==='freehand'||s.kind==='freehand-area')return {kind:'area',value:polygonAreaMm2(s.points,page)};
  if(s.kind==='rect'){
    const pts=[{x:s.x,y:s.y},{x:s.x+s.w,y:s.y},{x:s.x+s.w,y:s.y+s.h},{x:s.x,y:s.y+s.h}];return {kind:'area',value:polygonAreaMm2(pts,page)};
  }
  return {kind:'length',value:lineLengthMm(s.points,page)};
}
function formatMeasurement(m){
  if(!m||m.value==null||!Number.isFinite(m.value))return '縮尺未設定';
  if(m.kind==='length'){const mm=m.value;return mm>=1000?`${(mm/1000).toFixed(mm>=10000?2:3)} m`:`${mm.toFixed(0)} mm`}
  const mm2=m.value;return mm2>=1e6?`${(mm2/1e6).toFixed(3)} m²`:`${(mm2/100).toFixed(1)} cm²`;
}
function updateMeasureResult(){const s=state.shapes.find(x=>x.id===selected);$('measureResult').textContent=s?formatMeasurement(shapeMeasurement(s)):(pageScaleDenom()?'変状を選択してください':'縮尺未設定')}
function updateScaleStatus(){
  const setting=getPageSetting(),paper=getPaperMm(),den=pageScaleDenom();
  $('scaleStatus').textContent=den&&paper?`${paper.source} ${paper.w.toFixed(0)}×${paper.h.toFixed(0)}mm / 1:${den}`:'縮尺未設定';
  updateMeasureResult();
}
function syncSettingVisibility(){
  $('customWRow').classList.toggle('hidden',$('paperSize').value!=='custom');$('customHRow').classList.toggle('hidden',$('paperSize').value!=='custom');$('customScaleRow').classList.toggle('hidden',$('drawingScale').value!=='custom');
  const paperChoice=$('paperSize').value,orient=$('paperOrientation').value;let expected=null;
  if(paperChoice==='custom')expected={w:Number($('customPaperW').value),h:Number($('customPaperH').value)};
  else if(PAPER_SIZES[paperChoice]){let [w,h]=PAPER_SIZES[paperChoice];if(orient==='landscape'&&h>w)[w,h]=[h,w];if(orient==='portrait'&&w>h)[w,h]=[h,w];if(orient==='auto'){const landscape=state.width>state.height;if(landscape&&h>w)[w,h]=[h,w];if(!landscape&&w>h)[w,h]=[h,w];}expected={w,h};}
  const actualRatio=state.width/state.height;const warn=$('aspectWarning');
  if(expected?.w&&expected?.h){const diff=Math.abs(actualRatio-(expected.w/expected.h))/(expected.w/expected.h);if(diff>.025){warn.textContent='選択した用紙の縦横比とPDF表示の縦横比に差があります。スキャンPDF等では数量に誤差が出る可能性があります。';warn.classList.remove('hidden')}else warn.classList.add('hidden')}else warn.classList.add('hidden');
}
function openPageSettings(){
  if(!state.sourceType)return;const s=getPageSetting();$('paperSize').value=s.paperSize||'auto';$('paperOrientation').value=s.orientation||'auto';$('customPaperW').value=s.customW||'';$('customPaperH').value=s.customH||'';
  const d=Number(s.scaleDenom)||null;const presets=['20','30','50','100','200','250','500'];$('drawingScale').value=d?(presets.includes(String(d))?String(d):'custom'):'';$('customScale').value=d&&!presets.includes(String(d))?d:'';
  const meta=state.pdfPageInfo?.[String(state.currentPage)];$('detectedPaperInfo').textContent=meta?`PDF検出サイズ：約 ${meta.wMm.toFixed(1)} × ${meta.hMm.toFixed(1)} mm`:'PDFから用紙実寸を取得できないため、数量換算する場合は用紙サイズを指定してください。';
  syncSettingVisibility();$('pageSettingsModal').classList.add('open');$('pageSettingsModal').setAttribute('aria-hidden','false');
}
function closePageSettings(){$('pageSettingsModal').classList.remove('open');$('pageSettingsModal').setAttribute('aria-hidden','true')}
function savePageSettings(){
  let denom=null;if($('drawingScale').value==='custom')denom=Number($('customScale').value)||null;else denom=Number($('drawingScale').value)||null;
  const setting={paperSize:$('paperSize').value,orientation:$('paperOrientation').value,scaleDenom:denom,customW:Number($('customPaperW').value)||null,customH:Number($('customPaperH').value)||null};
  if(denom && !getPaperMm(state.currentPage,setting)){alert('縮尺を使う場合は、用紙サイズを設定してください。');return}
  state.pageSettings[String(state.currentPage)]=setting;
  const reconciliation=denom?window.SentlogShapeDimensions?.reconcileManualDimensions?.(state.currentPage):null;
  const memoWarnings=denom?window.SentlogDrawingMemos?.reconcileManualDimensions?.(state.currentPage):[];
  persist();updateScaleStatus();render();closePageSettings();
  const warning=window.SentlogShapeDimensions?.reconcileWarningMessage?.(reconciliation)||'';
  if(warning)setTimeout(()=>alert(warning),0);
  if(memoWarnings?.length)setTimeout(()=>alert('記録した寸法を保持しました。図面の外に出る寸法線は、始点を移動してから寸法を確定してください。'),0);
}
function resetPageSettings(){state.pageSettings[String(state.currentPage)]={paperSize:'auto',orientation:'auto',scaleDenom:null,customW:null,customH:null};persist();updateScaleStatus();openPageSettings()}
function rebuildNumberingState(target=state){
  // Visible numbering is always rebuilt from the shapes that currently exist.
  // Deleted draft shapes therefore do not consume numbers. The shape ID remains stable.
  const seenByType=Object.create(null);
  target.typeCounters=Object.create(null);
  target.shapes.forEach((s,i)=>{
    const type=s.type||'腐食';
    s.type=type;
    s.globalNo=i+1;
    seenByType[type]=(seenByType[type]||0)+1;
    s.typeNo=seenByType[type];
    target.typeCounters[type]=seenByType[type];
    s.autoLabel=autoLabelFor(s);
  });
  target.nextGlobalNo=target.shapes.length+1;
}
function assignNumbers(s){
  const type=s.type||'腐食';
  s.globalNo=state.shapes.length+1;
  s.typeNo=state.shapes.filter(x=>(x.type||'腐食')===type).length+1;
  s.autoLabel=autoLabelFor(s);
}
function reassignTypeNumber(s,newType){
  if(!s||s.type===newType)return;
  s.type=newType;
  rebuildNumberingState();
}

function shapeAnchorPoint(s){
  if(s.points?.length){
    return {x:s.points.reduce((a,p)=>a+p.x,0)/s.points.length,y:s.points.reduce((a,p)=>a+p.y,0)/s.points.length};
  }
  return {x:s.x+s.w/2,y:s.y+s.h/2};
}
function getLabelPos(s){
  return s.labelPos?{x:s.labelPos.x,y:s.labelPos.y}:shapeAnchorPoint(s);
}
function nearestPointOnSegment(p,a,b){
  const abx=b.x-a.x, aby=b.y-a.y;
  const ab2=abx*abx+aby*aby;
  if(!ab2)return {x:a.x,y:a.y,d2:(p.x-a.x)*(p.x-a.x)+(p.y-a.y)*(p.y-a.y)};
  let t=((p.x-a.x)*abx+(p.y-a.y)*aby)/ab2;
  t=Math.max(0,Math.min(1,t));
  const x=a.x+abx*t, y=a.y+aby*t;
  const dx=p.x-x, dy=p.y-y;
  return {x,y,d2:dx*dx+dy*dy};
}
function nearestPointOnPath(p,points,closed=false){
  if(!points?.length)return null;
  if(points.length===1)return {x:points[0].x,y:points[0].y};
  let best=null;
  for(let i=1;i<points.length;i++){
    const cand=nearestPointOnSegment(p,points[i-1],points[i]);
    if(!best||cand.d2<best.d2)best=cand;
  }
  if(closed){
    const cand=nearestPointOnSegment(p,points[points.length-1],points[0]);
    if(!best||cand.d2<best.d2)best=cand;
  }
  return best?{x:best.x,y:best.y}:null;
}
function leaderAnchorPoint(s){
  const lp=getLabelPos(s);
  if(s.kind==='line'||s.kind==='freehand-line')return nearestPointOnPath(lp,s.points,false)||shapeAnchorPoint(s);
  if(s.kind==='polygon'||s.kind==='freehand'||s.kind==='freehand-area')return nearestPointOnPath(lp,s.points,true)||shapeAnchorPoint(s);
  if(s.kind==='rect'){
    const pts=[{x:s.x,y:s.y},{x:s.x+s.w,y:s.y},{x:s.x+s.w,y:s.y+s.h},{x:s.x,y:s.y+s.h}];return nearestPointOnPath(lp,pts,true)||shapeAnchorPoint(s);
  }
  return shapeAnchorPoint(s);
}
function labelFontSize(){return Math.max(16,18/scale)}
function labelMetrics(label){
  const fs=labelFontSize();
  return {fontSize:fs,width:Math.max(32,label.length*fs*0.72+16),height:fs+10};
}
function drawLeaderMarker(anchor,labelPos,selectedNow){
  const marker=state.leaderMarker||'open-circle';
  if(marker==='none')return null;
  const color=selectedNow?'#2563eb':'#374151';
  const size=Math.max(3.5,5/Math.max(scale,.001));
  if(marker==='open-circle'){
    return makeEl('circle',{cx:anchor.x,cy:anchor.y,r:size,fill:'#fff',stroke:color,'stroke-width':Math.max(1,1.2/Math.max(scale,.001))});
  }
  if(marker==='filled-circle'){
    return makeEl('circle',{cx:anchor.x,cy:anchor.y,r:size,fill:color,stroke:'#fff','stroke-width':Math.max(.8,0.8/Math.max(scale,.001))});
  }
  if(marker==='arrow'){
    const dx=anchor.x-labelPos.x, dy=anchor.y-labelPos.y;
    const len=Math.hypot(dx,dy)||1;
    const ux=dx/len, uy=dy/len;
    const px=-uy, py=ux;
    const head=Math.max(10,12/Math.max(scale,.001));
    const spread=head*0.55;
    const bx=anchor.x-ux*head, by=anchor.y-uy*head;
    const p1=`${anchor.x},${anchor.y}`;
    const p2=`${bx+px*spread},${by+py*spread}`;
    const p3=`${bx-px*spread},${by-py*spread}`;
    return makeEl('polygon',{points:`${p1} ${p2} ${p3}`,fill:color,stroke:color,'stroke-width':Math.max(.6,0.8/Math.max(scale,.001))});
  }
  return null;
}
function syncLeaderMarkerUI(){const el=$('leaderMarkerSelect');if(el)el.value=state.leaderMarker||'open-circle'}
function visualStroke(s){const base=Number(s?.strokeWidth||1.2);return base/Math.max(scale,.001)}
function hitStroke(){return 18/Math.max(scale,.001)}
function setSelectionControls(){const has=!!state.shapes.find(x=>x.id===selected);$('applyBtn').disabled=!has;$('deleteBtn').disabled=!has;if($('cameraBtn'))$('cameraBtn').disabled=!has;if($('photoAddBtn'))$('photoAddBtn').disabled=!has}
// type-only-selection-v156: keep legacy record fields, not a second visible number.
function clearSelection(){selected=null;$('typeNo').value='未選択';setSelectionControls();updateMeasureResult();render();renderSelectedPhotos()}
function bindHitTarget(hit,id){
  hit.dataset.id=id;
  hit.style.cursor='pointer';
  hit.addEventListener('pointerdown',ev=>{
    if(tool!=='pan')return;
    ev.preventDefault();ev.stopPropagation();
    selectShape(id);
  });
}
function drawDamageLeader(host,s,lp,selectedNow){
  const a=leaderAnchorPoint(s);
  if(Math.hypot(lp.x-a.x,lp.y-a.y)<=22/Math.max(scale,.001))return;
  const leader=makeEl('line',{
    x1:a.x,y1:a.y,x2:lp.x,y2:lp.y,
    stroke:selectedNow?'#2563eb':'#374151',
    'stroke-width':0.6/Math.max(scale,.001)
  });
  leader.dataset.damageLabelId=s.id;leader.dataset.damageLabelRole='leader';
  leader.style.pointerEvents='none';
  host.appendChild(leader);
  const markerEl=drawLeaderMarker(a,lp,selectedNow);
  if(markerEl){markerEl.dataset.damageLabelId=s.id;markerEl.dataset.damageLabelRole='marker';markerEl.dataset.damageMarkerKind=state.leaderMarker||'open-circle';markerEl.style.pointerEvents='none';host.appendChild(markerEl)}
}

// Move only this record's rendered parts. Keep their original stacking order and rotated dimensions.
function damageDragPreview(shape,labelOnly){
  const id=CSS.escape(String(shape.id));
  const labelAttrs=['damage-label-id','dxf-photo-count-id','shape-summary-id','crack-width-id','line-length-id','line-length-hit','label-hit-id'];
  const attrs=labelOnly?labelAttrs:[...labelAttrs,'id','shape-dimension-id','shape-dimension-hit-id'];
  const selector=attrs.map(attr=>'[data-'+attr+'="'+id+'"]').join(',');
  let entries=[],leaderGroup=null,frame=0,dx=0,dy=0,active=true;
  const origin=labelOnly?getLabelPos(shape):null;
  function paint(){
    frame=0;
    if(!active||currentView!=='editor'||selected!==shape.id||(shape.page||1)!==state.currentPage)return;
    if(!entries.length||!entries[0].node.isConnected){
      const nodes=[...svg.querySelectorAll(selector)];
      if(!labelOnly)nodes.push(...svg.querySelectorAll('[data-damage-selection]'));
      entries=[];
      leaderGroup=null;
      for(const node of nodes){
        if(labelOnly&&['leader','marker'].includes(node.dataset.damageLabelRole)){
          node.style.visibility='hidden';
          continue;
        }
        entries.push({node,base:node.getAttribute('transform')||''});
        if(labelOnly&&node.dataset.damageLabelRole==='name'){
          leaderGroup=makeEl('g',{'pointer-events':'none'});node.before(leaderGroup);
        }
      }
    }
    for(const {node,base} of entries)node.setAttribute('transform','translate('+dx+' '+dy+') '+base);
    if(leaderGroup){
      const labelPos={x:origin.x+dx,y:origin.y+dy};
      leaderGroup.replaceChildren();
      drawDamageLeader(leaderGroup,{...shape,labelPos},labelPos,true);
      window.SentlogLabelColors?.paintNodes(leaderGroup,[shape],getProject(),window.SentlogDamageStyles?.getMode(),scale);
    }
  }
  function schedule(){if(active&&!frame)frame=requestAnimationFrame(paint);}
  return {
    move(x,y){dx=x;dy=y;schedule();},
    refresh:schedule,
    stop(){active=false;cancelAnimationFrame(frame);}
  };
}
function updateLabelDrag(event){
  const d=labelDrag,p=point(event);
  d.dx=p.x-d.start.x;d.dy=p.y-d.start.y;
  if(!d.moved&&Math.hypot(d.dx,d.dy)*scale<=4)return;
  d.moved=true;
  if(!d.preview)d.preview=damageDragPreview(d.shape,true);
  d.preview.move(d.dx,d.dy);
}
function finishLabelDrag(markEdited){
  const d=labelDrag;labelDrag=null;
  if(!d)return;
  d.preview?.stop();
  if(!d.moved||currentView!=='editor'||d.drawingId!==activeDrawingId||
     (d.shape.page||1)!==state.currentPage||!state.shapes.includes(d.shape))return;
  pushHistory();
  d.shape.labelPos={x:d.origin.x+d.dx,y:d.origin.y+d.dy};
  if(markEdited)d.shape.labelPosEditedAt=Math.max(Date.now(),Number(d.shape.labelPosEditedAt)||0)+1;
  persist();render();
}

function startLabelDrag(shape,event){
  labelDrag={id:shape.id,shape,drawingId:activeDrawingId,pointerId:event.pointerId,start:point(event),
    origin:getLabelPos(shape),dx:0,dy:0,moved:false,preview:null};
  try{$('stageWrap').setPointerCapture(event.pointerId)}catch{}
}
function bindLabelTarget(hit,id){
  hit.dataset.labelHitId=id;
  hit.dataset.id=id;
  hit.style.cursor='grab';
  hit.addEventListener('pointerdown',ev=>{
    if(tool!=='pan')return;
    ev.preventDefault();ev.stopPropagation();
    const s=state.shapes.find(x=>x.id===id);if(!s)return;
    selectShape(id);
    startLabelDrag(s,ev);
  });
}
function render(){
  labelDrag?.preview?.refresh();
  svg.innerHTML='';
  currentShapes().forEach(s=>{
    let el,hit;
    const selectedNow=s.id===selected;
    const strokeColor=selectedNow?'#2563eb':'#b91c1c';
    const fillColor=selectedNow?'rgba(37,99,235,.13)':'rgba(239,68,68,.10)';
    if(s.kind==='polygon'||s.kind==='freehand'||s.kind==='freehand-area'){
      const pts=s.points.map(p=>`${p.x},${p.y}`).join(' ');
      el=makeEl('polygon',{points:pts,fill:fillColor,stroke:strokeColor,'stroke-width':visualStroke(s)});
      hit=makeEl('polygon',{points:pts,fill:'rgba(0,0,0,0.001)',stroke:'rgba(0,0,0,0)','stroke-width':hitStroke(),'pointer-events':'all'});
    }else if(s.kind==='rect'){
      el=makeEl('rect',{x:s.x,y:s.y,width:s.w,height:s.h,fill:fillColor,stroke:strokeColor,'stroke-width':visualStroke(s)});
      hit=makeEl('rect',{x:s.x,y:s.y,width:s.w,height:s.h,fill:'rgba(0,0,0,0.001)',stroke:'rgba(0,0,0,0)','stroke-width':hitStroke(),'pointer-events':'all'});
    }else{
      const pts=s.points.map(p=>`${p.x},${p.y}`).join(' ');
      el=makeEl('polyline',{points:pts,fill:'none',stroke:strokeColor,'stroke-width':visualStroke(s),'stroke-linecap':'round','stroke-linejoin':'round'});
      hit=makeEl('polyline',{points:pts,fill:'none',stroke:'rgba(0,0,0,0.001)','stroke-width':hitStroke(),'stroke-linecap':'round','stroke-linejoin':'round','pointer-events':'stroke'});
    }
    el.dataset.id=s.id;
    el.style.pointerEvents='none';
    svg.appendChild(el);
    if(tool==='pan'){
      bindHitTarget(hit,s.id);
      svg.appendChild(hit);
    }
    const label=autoLabelFor(s);
    if(label){
      const lp=getLabelPos(s), m=labelMetrics(label);
      drawDamageLeader(svg,s,lp,selectedNow);
      const t=makeEl('text',{x:lp.x,y:lp.y,'font-size':m.fontSize,'text-anchor':'middle','dominant-baseline':'middle',fill:selectedNow?'#1d4ed8':'#111827','font-weight':'700','paint-order':'stroke','stroke':'#fff','stroke-width':4,'pointer-events':'none'});
      t.dataset.damageLabelId=s.id;t.dataset.damageLabelRole='name';t.textContent=label;svg.appendChild(t);
      if(tool==='pan'){
        const labelHit=makeEl('rect',{
          x:lp.x-m.width/2,y:lp.y-m.height/2,width:m.width,height:m.height,rx:6,ry:6,
          fill:'rgba(0,0,0,0.001)','pointer-events':'all'
        });
        bindLabelTarget(labelHit,s.id);
        svg.appendChild(labelHit);
      }
      const photoN=s.photos?.length||0;if(photoN){
        // Position the badge just beyond the actual text, not the padded label hit area.
        const width=Number(t.getComputedTextLength?.())||Math.max(0,m.width-16);
        const b=makeEl('text',{x:lp.x+width/2+4/Math.max(scale,.001),y:lp.y,'font-size':m.fontSize*0.85,'text-anchor':'start','dominant-baseline':'middle',fill:'#374151','font-weight':'700','paint-order':'stroke','stroke':'#fff','stroke-width':3,'pointer-events':'none'});
        b.dataset.dxfPhotoCountId=s.id;b.textContent=`📷${photoN}`;svg.appendChild(b);
      }
    }
  });
  setSelectionControls();
}
function selectShape(id){selected=id;const s=state.shapes.find(x=>x.id===id);if(!s)return;$('damageType').value=s.type||'腐食';$('typeNo').value=autoLabelFor(s);$('member').value=s.member||'';$('lineWidth').value=String(s.strokeWidth||1.2);$('memo').value=s.memo||'';setSelectionControls();updateMeasureResult();render();renderSelectedPhotos();if(innerWidth<900)$('inspector').classList.add('open')}
// no-symbol-editor-v157: retain old record symbols, never copy one to a new shape.
// Release the drawing tool while keeping the new record selected for notes and photos.
function finishDrawingTool(){
  tool='pan';
  document.querySelectorAll('[data-tool].active,[data-field-record-tool].active,[data-memo-tool].active')
    .forEach(button=>button.classList.remove('active'));
}
function addShape(s){pushHistory();s.no='';s.id=crypto.randomUUID?crypto.randomUUID():Date.now()+'';s.page=state.currentPage;s.type=$('damageType').value;s.member=$('member').value;s.memo=$('memo').value;s.strokeWidth=Number($('lineWidth').value||1.2);s.photos=[];assignNumbers(s);state.shapes.push(s);if(tool===s.kind)finishDrawingTool();selected=s.id;selectShape(s.id);persist()}

let drawingFileOpenSequence=0;
function invalidateDrawingFileOpen(){drawingFileOpenSequence++;}
async function openFile(file,save=true){
 const sequence=++drawingFileOpenSequence,drawingId=activeDrawingId;
 const current=()=>sequence===drawingFileOpenSequence&&drawingId===activeDrawingId&&currentView==='editor';
 let ownsLoading=true;
 showError('');setLoading(true);try{
  const isPDF=file.type==='application/pdf'||/\.pdf$/i.test(file.name||'');
  state.fileName=file.name||state.fileName||'図面';$('fileName').textContent=state.fileName;
  if(save)await saveBackgroundFile(file);
  if(!current())return;
  if(isPDF){
    state.sourceType='pdf';if(!window.pdfjsLib)throw new Error('PDF表示エンジンを読み込めません。初回のみ通信できる状態でこの画面を開いてください。');
    const buf=await file.arrayBuffer();if(!current())return;
    const task=pdfjsLib.getDocument({data:new Uint8Array(buf),isEvalSupported:false});let doc;
    try{doc=await task.promise;}
    catch(error){try{await task.destroy?.();}catch(cleanup){console.warn('Sentlog failed PDF release',cleanup);}throw error;}
    if(!current()){
      try{await doc.destroy?.();}catch(error){console.warn('Sentlog stale PDF release',error);}
      return;
    }
    pdfDoc=doc;state.pageCount=pdfDoc.numPages;state.currentPage=Math.min(Math.max(1,state.currentPage||1),state.pageCount);
    const rendered=await renderPdfPage(state.currentPage,{persist:false,opening:true});
    if(rendered===false){ownsLoading=false;return;}
  }
  else{state.sourceType='image';state.pageCount=1;state.currentPage=1;await renderImage(file)}
  if(current()){updatePageUI();persist();}
}catch(e){if(current()){console.error(e);showError('読み込みに失敗しました：'+(e?.message||e));empty.style.display='grid';throw e}}finally{if(current()&&ownsLoading)setLoading(false)}}

async function renderPdfPage(pageNo){if(!pdfDoc)return;setLoading(true);try{const page=await pdfDoc.getPage(pageNo);state.currentPage=pageNo;const intrinsic=normalizeRotation(page.rotate||0);const base=page.getViewport({scale:1,rotation:intrinsic});state.pdfPageInfo=state.pdfPageInfo||{};state.pdfPageInfo[String(pageNo)]={wMm:base.width*25.4/72,hMm:base.height*25.4/72};const targetScale=Math.min(2.2,Math.max(1.35,1800/base.width));const viewport=page.getViewport({scale:targetScale,rotation:normalizeRotation(intrinsic+getPageRotation(pageNo))});setupStage(viewport.width,viewport.height);ctx.clearRect(0,0,canvas.width,canvas.height);await page.render({canvasContext:ctx,viewport}).promise;selected=null;drawing=null;updatePageUI();updateScaleStatus();updateRotationUI();render();renderSelectedPhotos();persist()}finally{setLoading(false)}}
async function renderImage(file){const url=URL.createObjectURL(file);if(activeBlobUrl)URL.revokeObjectURL(activeBlobUrl);activeBlobUrl=url;await new Promise((resolve,reject)=>{const img=new Image();img.onload=()=>{setupStage(img.naturalWidth,img.naturalHeight);ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0);state.pdfPageInfo=state.pdfPageInfo||{};delete state.pdfPageInfo['1'];updateScaleStatus();resolve()};img.onerror=reject;img.src=url})}
function updatePageUI(){const isPdf=state.sourceType==='pdf';updateHistoryButtons();$('pageControls').style.display=isPdf?'flex':'none';$('pageIndicator').textContent=`${state.currentPage} / ${state.pageCount}`;$('prevPageBtn').disabled=!isPdf||state.currentPage<=1;$('nextPageBtn').disabled=!isPdf||state.currentPage>=state.pageCount;$('mobilePageInfo').textContent=isPdf?`${state.currentPage}/${state.pageCount}頁`:'';updateRotationUI();updateScaleStatus()}


$('prevPageBtn').onclick=async()=>{if(pdfDoc&&state.currentPage>1)await renderPdfPage(state.currentPage-1)};
$('nextPageBtn').onclick=async()=>{if(pdfDoc&&state.currentPage<state.pageCount)await renderPdfPage(state.currentPage+1)};
$('rotateLeftBtn').onclick=()=>rotateCurrentPage(-1);
$('rotateRightBtn').onclick=()=>rotateCurrentPage(1);
$('fitBtn').onclick=fit;
$('zoomInBtn').onclick=()=>zoomCenter(1.25);
$('zoomOutBtn').onclick=()=>zoomCenter(1/1.25);
$('stageWrap').addEventListener('wheel',e=>{if(!state.sourceType)return;e.preventDefault();const factor=Math.exp(-e.deltaY*0.0015);zoomAt(scale*factor,e.clientX,e.clientY)},{passive:false});
$('clearBtn').onclick=()=>{if(confirm(`${state.currentPage}ページ目の描画をすべて削除しますか？`)){pushHistory();state.shapes=state.shapes.filter(s=>(s.page||1)!==state.currentPage);rebuildNumberingState();selected=null;render();renderSelectedPhotos();persist()}};
$('undoBtn').onclick=undo;
$('redoBtn').onclick=redo;
$('applyBtn').onclick=()=>{const s=state.shapes.find(x=>x.id===selected);if(!s)return;pushHistory();const newType=$('damageType').value;if(s.type!==newType)reassignTypeNumber(s,newType);s.member=$('member').value;s.memo=$('memo').value;s.strokeWidth=Number($('lineWidth').value||1.2);rebuildNumberingState();selectShape(s.id);persist()};
// A change of damage category should not require pressing "選択変状へ反映".
// Reuse the canonical type counters, keeping geometry, labelPos, photos and
// unsaved text inputs exactly as they were. One choice = one undo step.
$('damageType').onchange=()=>{
  if(currentView!=='editor'||!selected)return;
  const s=state.shapes.find(x=>x.id===selected&&(x.page||1)===state.currentPage);
  const next=$('damageType').value;
  if(!s||!next||s.type===next)return;
  pushHistory();
  reassignTypeNumber(s,next);
  $('typeNo').value=autoLabelFor(s);
  render();
  persist();
};
$('deleteBtn').onclick=()=>{if(!selected)return;pushHistory();state.shapes=state.shapes.filter(x=>x.id!==selected);rebuildNumberingState();selected=null;$('typeNo').value='未選択';setSelectionControls();updateMeasureResult();render();renderSelectedPhotos();persist()};
$('cameraBtn').onclick=()=>{if(selected)$('cameraInput').click()};
$('photoAddBtn').onclick=()=>{if(selected)$('photoInput').click()};
$('cameraInput').onchange=async e=>{const files=[...e.target.files];e.target.value='';await addPhotosToSelected(files)};
$('photoInput').onchange=async e=>{const files=[...e.target.files];e.target.value='';await addPhotosToSelected(files)};
$('photoViewerClose').onclick=closePhotoViewer;
$('photoViewer').addEventListener('pointerdown',e=>{if(e.target===$('photoViewer'))closePhotoViewer()});
$('pageSettingsSideBtn').onclick=openPageSettings;
$('leaderMarkerSelect').onchange=e=>{state.leaderMarker=e.target.value||'open-circle';render();persist()};
$('mobileSidebarBtn').onclick=()=>$('sidebar').classList.toggle('open');
$('closeSettingsBtn').onclick=closePageSettings;
$('saveSettingsBtn').onclick=savePageSettings;
$('resetSettingsBtn').onclick=resetPageSettings;
$('paperSize').onchange=syncSettingVisibility;$('paperOrientation').onchange=syncSettingVisibility;$('drawingScale').onchange=syncSettingVisibility;$('customPaperW').oninput=syncSettingVisibility;$('customPaperH').oninput=syncSettingVisibility;
$('pageSettingsModal').addEventListener('pointerdown',e=>{if(e.target===$('pageSettingsModal'))closePageSettings()});
$('mobileHandle').onclick=()=>$('inspector').classList.toggle('open');
document.querySelectorAll('[data-tool]').forEach(b=>b.onclick=()=>{
  const clicked=b.dataset.tool;
  const wasActive=b.classList.contains('active') && tool===clicked;
  document.querySelectorAll('[data-tool]').forEach(x=>x.classList.remove('active'));
  drawing=null;polygonDraftCursor=null;polygonTouch=null;
  if(wasActive){
    tool='pan'; // 何も選択されていない状態＝図面移動
  }else{
    tool=clicked;
    b.classList.add('active');
  }
  render();
});

// Octilinear ("CAD-style") polygon geometry. Every newly placed edge lies
// along 0°, 45°, 90°, 135°... relative to the drawing, not the iPad screen.
// Projection (instead of raw touch coordinates) avoids accidental skew.
const POLYGON_DIRECTIONS=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];
let polygonDraftCursor=null,polygonTouch=null;
function snapPolygonPoint(anchor,raw){
  const dx=raw.x-anchor.x,dy=raw.y-anchor.y;
  if(!Number.isFinite(dx)||!Number.isFinite(dy))return {...anchor};
  const step=Math.round(Math.atan2(dy,dx)/(Math.PI/4));
  const [vx,vy]=POLYGON_DIRECTIONS[((step%8)+8)%8];
  const projection=(dx*vx+dy*vy)/(vx*vx+vy*vy);
  return {x:anchor.x+vx*projection,y:anchor.y+vy*projection};
}
function polygonAligned(a,b){
  const dx=Math.abs(b.x-a.x),dy=Math.abs(b.y-a.y);
  const tolerance=1e-7*Math.max(1,dx,dy);
  return dx<=tolerance||dy<=tolerance||Math.abs(dx-dy)<=tolerance;
}
function polygonArea2(points){
  let a=0;
  for(let i=0;i<points.length;i++){
    const p=points[i],q=points[(i+1)%points.length];
    a+=p.x*q.y-q.x*p.y;
  }
  return Math.abs(a);
}
function polygonSegmentsCross(a,b,c,d){
  const orient=(p,q,r)=>(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
  const tol=1e-8*Math.max(1,Math.hypot(b.x-a.x,b.y-a.y)*Math.hypot(d.x-c.x,d.y-c.y));
  const sign=x=>x>tol?1:x< -tol?-1:0;
  const o1=sign(orient(a,b,c)),o2=sign(orient(a,b,d));
  const o3=sign(orient(c,d,a)),o4=sign(orient(c,d,b));
  const on=(p,q,r)=>r.x>=Math.min(p.x,q.x)-1e-7&&r.x<=Math.max(p.x,q.x)+1e-7&&
    r.y>=Math.min(p.y,q.y)-1e-7&&r.y<=Math.max(p.y,q.y)+1e-7;
  if(o1===0&&on(a,b,c))return true;
  if(o2===0&&on(a,b,d))return true;
  if(o3===0&&on(c,d,a))return true;
  if(o4===0&&on(c,d,b))return true;
  return o1!==o2&&o3!==o4;
}
function polygonSimple(points){
  const n=points.length;
  if(n<3||polygonArea2(points)<1e-5)return false;
  for(let i=0;i<n;i++){
    const a=points[i],b=points[(i+1)%n];
    if(Math.hypot(b.x-a.x,b.y-a.y)<1e-6)return false;
    for(let j=i+1;j<n;j++){
      if(j===i+1||(i===0&&j===n-1))continue; // Adjacent edges meet at a vertex.
      if(polygonSegmentsCross(a,b,points[j],points[(j+1)%n]))return false;
    }
  }
  return true;
}
function polygonClosingRoute(points){
  if(points.length<3)return null;
  const first=points[0],last=points[points.length-1];
  if(polygonAligned(last,first))return polygonSimple(points)?[]:null;
  const dx=first.x-last.x,dy=first.y-last.y;
  const sx=Math.sign(dx),sy=Math.sign(dy);
  const diag=Math.min(Math.abs(dx),Math.abs(dy));
  // At most one new vertex, selected so both final edges remain 0/45/90.
  // Include diagonal+straight as well as orthogonal closing routes.
  const choices=[
    {x:last.x+sx*diag,y:last.y+sy*diag},
    {x:first.x-sx*diag,y:first.y-sy*diag},
    {x:first.x,y:last.y},
    {x:last.x,y:first.y}
  ];
  let best=null;
  for(const bend of choices){
    if(Math.hypot(bend.x-last.x,bend.y-last.y)<1e-6||
       Math.hypot(bend.x-first.x,bend.y-first.y)<1e-6||
       !polygonAligned(last,bend)||!polygonAligned(bend,first))continue;
    const polygon=[...points,bend];
    if(!polygonSimple(polygon))continue;
    const distance=Math.hypot(bend.x-last.x,bend.y-last.y)+
      Math.hypot(first.x-bend.x,first.y-bend.y);
    if(!best||distance<best.distance-1e-7)best={bend,distance};
  }
  return best?[best.bend]:null;
}
function polygonPreviewAt(raw){
  if(!drawing||drawing.kind!=='polygon'||!drawing.points?.length)return null;
  const pts=drawing.points,first=pts[0],last=pts[pts.length-1],z=Math.max(scale,.001);
  if(pts.length>=3&&Math.hypot(raw.x-first.x,raw.y-first.y)<=18/z){
    const route=polygonClosingRoute(pts);
    return {closing:true,valid:route!==null,points:route?[last,...route,first]:[]};
  }
  const snapped=snapPolygonPoint(last,raw);
  return {closing:false,valid:true,points:[last,snapped]};
}
function commitPolygonVertex(p){
  polygonDraftCursor=null;
  if(!drawing)drawing={kind:'polygon',points:[p]};
  else{
    const points=drawing.points,first=points[0],last=points[points.length-1];
    if(points.length>=3&&Math.hypot(p.x-first.x,p.y-first.y)<=18/Math.max(scale,.001)){
      const finish=polygonClosingRoute(points);
      if(finish!==null){
        addShape({kind:'polygon',points:[...points,...finish]});
        drawing=null;
      }
    }else{
      const snapped=snapPolygonPoint(last,p);
      if(Math.hypot(snapped.x-last.x,snapped.y-last.y)>6/Math.max(scale,.001))
        points.push(snapped);
    }
  }
  renderPreview();
}

// sentlog-polygon-pointer-stability-v1
// A tiny movement when lifting a finger must not change the already displayed
// edge to a different 45-degree direction. This tolerance is in screen pixels
// and applies only to the same live touch/pen candidate, never dimension input.
const POLYGON_RELEASE_SLOP=6;
function rememberPolygonPointer(e,raw){
  const pts=drawing?.kind==='polygon'?drawing.points:null,last=pts?.[pts.length-1];
  return {pointerId:e.pointerId,pointerType:e.pointerType,raw:{x:raw.x,y:raw.y},
    draft:drawing,count:pts?.length||0,anchor:last?{x:last.x,y:last.y}:null,
    preview:polygonDraftCursor,scale,tx,ty,project:activeProjectId,
    drawingId:activeDrawingId,page:state.currentPage};
}
function polygonPointerRelease(e){
  const raw=point(e),sample=polygonTouch;
  const pts=drawing?.kind==='polygon'?drawing.points:null,last=pts?.[pts.length-1];
  if(!sample||!sample.preview||sample.pointerId!==e.pointerId||sample.pointerType!==e.pointerType||
     (e.pointerType!=='touch'&&e.pointerType!=='pen')||currentView!=='editor'||
     sample.draft!==drawing||sample.count!==pts?.length||!last||!sample.anchor||
     sample.anchor.x!==last.x||sample.anchor.y!==last.y||sample.preview!==polygonDraftCursor||
     sample.scale!==scale||sample.tx!==tx||sample.ty!==ty||sample.project!==activeProjectId||
     sample.drawingId!==activeDrawingId||sample.page!==state.currentPage||
     ![raw.x,raw.y,sample.raw.x,sample.raw.y].every(Number.isFinite))return raw;
  const distance=Math.hypot(raw.x-sample.raw.x,raw.y-sample.raw.y)*Math.max(scale,.001);
  return distance<=POLYGON_RELEASE_SLOP?{...sample.raw}:raw;
}

// Keep each live contact until its own up/cancel event. A second finger is not stale data.
let pinchFrame=0;
function cancelPointerDraft(){
  finishLabelDrag(false);
  drawing=null;polygonDraftCursor=null;polygonTouch=null;panStart=null;
}
function resetTouchGesture(){
  if(pinchFrame){cancelAnimationFrame(pinchFrame);pinchFrame=0;}
  const ids=[...activeTouches.keys()];
  activeTouches.clear();pinchStart=null;gestureLock=false;
  cancelPointerDraft();
  for(const id of ids){try{$('stageWrap').releasePointerCapture(id)}catch{}}
}
function beginPinchIfReady(){
  if(pinchStart)return true;
  if(activeTouches.size!==2)return false;
  const ids=[...activeTouches.keys()],pts=ids.map(id=>activeTouches.get(id));
  const r=$('stageWrap').getBoundingClientRect();
  const midX=(pts[0].x+pts[1].x)/2-r.left,midY=(pts[0].y+pts[1].y)/2-r.top;
  const dist=Math.hypot(pts[1].x-pts[0].x,pts[1].y-pts[0].y);
  cancelPointerDraft();gestureLock=true;
  // Nearly coincident contacts must not amplify a tiny movement into a large zoom.
  if(dist<12)return true;
  pinchStart={ids,dist,scale,worldX:(midX-tx)/scale,worldY:(midY-ty)/scale,zooming:false};
  render();return true;
}
function updatePinch(){
  if(!pinchStart)return;
  const pts=pinchStart.ids.map(id=>activeTouches.get(id));
  if(pts.some(p=>!p))return;
  const r=$('stageWrap').getBoundingClientRect();
  const midX=(pts[0].x+pts[1].x)/2-r.left,midY=(pts[0].y+pts[1].y)/2-r.top;
  const dist=Math.max(1,Math.hypot(pts[1].x-pts[0].x,pts[1].y-pts[0].y));
  if(Math.abs(dist-pinchStart.dist)>Math.max(4,pinchStart.dist*.02))pinchStart.zooming=true;
  scale=pinchStart.zooming?clampZoom(pinchStart.scale*(dist/pinchStart.dist)):pinchStart.scale;
  tx=midX-pinchStart.worldX*scale;ty=midY-pinchStart.worldY*scale;
  applyTransform();render();
}
// Coalesce the two pointermove events from a single touch frame before measuring distance.
function queuePinchUpdate(){
  if(pinchFrame)return;
  pinchFrame=requestAnimationFrame(()=>{pinchFrame=0;updatePinch()});
}
function flushPinchUpdate(){
  if(!pinchFrame)return;
  cancelAnimationFrame(pinchFrame);pinchFrame=0;updatePinch();
}
// 図面操作中にEdge/Safari等の長押し・右クリック・選択メニューが出るのを抑止
const stageWrapEl=$('stageWrap');
['contextmenu','selectstart','dragstart'].forEach(name=>{
  stageWrapEl.addEventListener(name,e=>{e.preventDefault();e.stopPropagation();},{capture:true});
});
// 一部のブラウザでは長押し後にauxclickが発火するため、図面エリアでは無効化
stageWrapEl.addEventListener('auxclick',e=>{e.preventDefault();e.stopPropagation();},{capture:true});
// iPad / iPhone Safari のブラウザ側ピンチ・ダブルタップ拡大を図面エリアでは無効化
['gesturestart','gesturechange','gestureend'].forEach(name=>{
  stageWrapEl.addEventListener(name,e=>{e.preventDefault();e.stopPropagation();},{passive:false,capture:true});
});

// Capture before SVG hit targets stop propagation, so a pinch can start on a label too.
stageWrapEl.addEventListener('pointerdown',e=>{
  if(e.pointerType!=='touch'||!state.sourceType)return;
  // isPrimary marks a new touch sequence, not the second contact of an existing one.
  if(e.isPrimary&&(activeTouches.size||gestureLock))resetTouchGesture();
  activeTouches.set(e.pointerId,{x:e.clientX,y:e.clientY});
  try{stageWrapEl.setPointerCapture(e.pointerId)}catch{}
  if(beginPinchIfReady()||gestureLock){
    if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();
  }
},{capture:true,passive:false});
stageWrapEl.addEventListener('pointermove',e=>{
  if(e.pointerType!=='touch'||!activeTouches.has(e.pointerId))return;
  activeTouches.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(gestureLock){
    if(!pinchStart&&activeTouches.size===2)beginPinchIfReady();
    queuePinchUpdate();
    if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();
  }
},{capture:true,passive:false});

$('stageWrap').addEventListener('pointerdown',e=>{
  if(!state.sourceType)return;
  if(gestureLock)return;
  const p=point(e);
  if(tool==='pan'){panStart={x:e.clientX,y:e.clientY,tx,ty,moved:false};try{$('stageWrap').setPointerCapture(e.pointerId)}catch{};return}
  if(tool==='freehand-line'){drawing={kind:'freehand-line',points:[p]};try{$('stageWrap').setPointerCapture(e.pointerId)}catch{};return}
  if(tool==='freehand-area'){drawing={kind:'freehand-area',points:[p]};try{$('stageWrap').setPointerCapture(e.pointerId)}catch{};return}
  if(tool==='rect'){drawing={kind:'rect',x:p.x,y:p.y,w:0,h:0};return}
  if(tool==='line'){drawing={kind:'line',points:[p,p]};return}
  if(tool==='polygon'){
    if(e.pointerType==='mouse'&&e.button!==0)return;
    // Finger/Pencil: touch and SLIDE to preview, release to commit the
    // snapped vertex. Plain taps also work. Mouse: hover previews, click commits.
    if(e.pointerType==='touch'||e.pointerType==='pen'){
      polygonDraftCursor=polygonPreviewAt(p);
      polygonTouch=rememberPolygonPointer(e,p);
      renderPreview();
      try{$('stageWrap').setPointerCapture(e.pointerId)}catch{}
    }else commitPolygonVertex(p);
    return;
  }
});
$('stageWrap').addEventListener('pointermove',e=>{
  if(!state.sourceType)return;
  if(gestureLock || (e.pointerType==='touch'&&!activeTouches.has(e.pointerId)))return;
  if(labelDrag && e.pointerId===labelDrag.pointerId){
    updateLabelDrag(e);
    return;
  }
  if(tool==='pan'&&panStart){const dx=e.clientX-panStart.x,dy=e.clientY-panStart.y;if(Math.hypot(dx,dy)>5)panStart.moved=true;tx=panStart.tx+dx;ty=panStart.ty+dy;applyTransform();return}
  if(!drawing)return;
  const p=point(e);
  if(tool==='polygon'){
    if(polygonTouch&&polygonTouch.pointerId!==e.pointerId)return;
    polygonDraftCursor=polygonPreviewAt(p);
    if(polygonTouch)polygonTouch=rememberPolygonPointer(e,p);
    renderPreview();return;
  }
  if(tool==='freehand-line'||tool==='freehand-area')drawing.points.push(p);
  if(tool==='rect'){drawing.w=p.x-drawing.x;drawing.h=p.y-drawing.y}
  if(tool==='line')drawing.points[1]=p;
  renderPreview();
});
function finishPointer(e,cancelled=false){
  if(e.pointerType==='touch'){
    if(!activeTouches.has(e.pointerId))return;
    flushPinchUpdate();
    activeTouches.delete(e.pointerId);
    if(pinchStart||gestureLock){
      if(pinchStart?.ids.includes(e.pointerId))pinchStart=null;
      panStart=null;drawing=null;polygonDraftCursor=null;polygonTouch=null;labelDrag=null;
      if(activeTouches.size===0)gestureLock=false;
      try{stageWrapEl.releasePointerCapture(e.pointerId)}catch{}
      return;
    }
  }
  if(polygonTouch && e.pointerId===polygonTouch.pointerId){
    const releasedPoint=cancelled?null:polygonPointerRelease(e);
    polygonTouch=null;
    if(!cancelled&&tool==='polygon')commitPolygonVertex(releasedPoint);
    else{polygonDraftCursor=null;renderPreview();}
    try{stageWrapEl.releasePointerCapture(e.pointerId)}catch{}
    return;
  }
  if(labelDrag && e.pointerId===labelDrag.pointerId){
    if(!cancelled)updateLabelDrag(e);
    finishLabelDrag(!cancelled);
    try{$('stageWrap').releasePointerCapture(e.pointerId)}catch{}
    return;
  }
  if(cancelled){panStart=null;drawing=null;polygonDraftCursor=null;polygonTouch=null;return}
  if(tool==='pan'){const wasTap=panStart&&!panStart.moved;panStart=null;if(wasTap)clearSelection();return}
  if(!drawing)return;
  if(tool==='freehand-line'&&drawing.points.length>1){addShape({kind:'freehand-line',points:drawing.points});drawing=null}
  else if(tool==='freehand-area'&&drawing.points.length>3){addShape({kind:'freehand-area',points:drawing.points});drawing=null}
  else if(tool==='rect'){let{x,y,w,h}=drawing;if(w<0){x+=w;w=-w}if(h<0){y+=h;h=-h}if(w>3&&h>3)addShape({kind:'rect',x,y,w,h});drawing=null}
  else if(tool==='line'){
    const [a,b]=drawing.points;
    if(a.x!==b.x||a.y!==b.y)addShape({kind:'line',points:drawing.points});
    drawing=null;
  }
  try{$('stageWrap').releasePointerCapture(e.pointerId)}catch{}
}
// Observe touch endings at window capture, even if a finger leaves the canvas or an SVG node vanishes.
window.addEventListener('pointerup',e=>{if(e.pointerType==='touch')finishPointer(e,false)},{capture:true});
window.addEventListener('pointercancel',e=>{if(e.pointerType==='touch')finishPointer(e,true)},{capture:true});
stageWrapEl.addEventListener('pointerup',e=>{if(e.pointerType!=='touch')finishPointer(e,false)});
stageWrapEl.addEventListener('pointercancel',e=>{if(e.pointerType!=='touch')finishPointer(e,true)});
stageWrapEl.addEventListener('lostpointercapture',e=>{
  if(e.pointerType==='touch'&&activeTouches.has(e.pointerId)&&!stageWrapEl.hasPointerCapture(e.pointerId))finishPointer(e,true);
  if(polygonTouch?.pointerId===e.pointerId){
    polygonTouch=null;polygonDraftCursor=null;renderPreview();
  }
});
window.addEventListener('blur',resetTouchGesture);
window.addEventListener('pagehide',resetTouchGesture);
document.addEventListener('visibilitychange',()=>{if(document.hidden)resetTouchGesture()});
function renderPreview(){
  render();
  if(!drawing)return;
  const z=Math.max(scale,.001),strokeWidth=Number($('lineWidth').value||1.2)/z;
  if(drawing.kind==='polygon'){
    const pts=drawing.points;
    const confirmed=makeEl('polyline',{
      points:pts.map(p=>`${p.x},${p.y}`).join(' '),
      fill:'none',stroke:'#ef4444','stroke-width':strokeWidth,
      'stroke-linecap':'round','stroke-linejoin':'round'
    });
    confirmed.style.pointerEvents='none';svg.appendChild(confirmed);
    const first=pts[0];
    const firstMarker=makeEl('circle',{
      cx:first.x,cy:first.y,r:Math.max(3,6/z),
      fill:'#fff',stroke:'#ef4444','stroke-width':1.5/z
    });
    firstMarker.style.pointerEvents='none';svg.appendChild(firstMarker);
    if(polygonDraftCursor){
      const ghost=polygonDraftCursor;
      if(ghost.points.length>=2){
        const suggested=makeEl('polyline',{
          points:ghost.points.map(p=>`${p.x},${p.y}`).join(' '),
          fill:'none',stroke:ghost.closing?'#16a34a':'#2563eb',
          'stroke-width':1.7/z,'stroke-dasharray':`${6/z} ${4/z}`,
          'stroke-linecap':'round','stroke-linejoin':'round'
        });
        suggested.style.pointerEvents='none';svg.appendChild(suggested);
        if(ghost.closing){
          firstMarker.setAttribute('stroke','#16a34a');
          firstMarker.setAttribute('stroke-width',2.5/z);
        }else{
          const end=ghost.points[ghost.points.length-1];
          const dot=makeEl('circle',{cx:end.x,cy:end.y,r:3.5/z,
            fill:'#2563eb',stroke:'#fff','stroke-width':1/z});
          dot.style.pointerEvents='none';svg.appendChild(dot);
        }
      }else if(ghost.closing&&!ghost.valid){
        firstMarker.setAttribute('stroke','#f97316');
      }
    }
    return;
  }
  let el;
  if(drawing.kind==='freehand-area'){
    el=makeEl('polyline',{points:drawing.points.map(p=>`${p.x},${p.y}`).join(' '),
      fill:'none',stroke:'#ef4444','stroke-width':strokeWidth,
      'stroke-linecap':'round','stroke-linejoin':'round'});
  }else if(drawing.kind==='rect'){
    let{x,y,w,h}=drawing;if(w<0){x+=w;w=-w}if(h<0){y+=h;h=-h}
    el=makeEl('rect',{x,y,width:w,height:h,fill:'rgba(239,68,68,.06)',
      stroke:'#ef4444','stroke-width':strokeWidth});
  }else{
    el=makeEl('polyline',{points:drawing.points.map(p=>`${p.x},${p.y}`).join(' '),
      fill:'none',stroke:'#ef4444','stroke-width':strokeWidth,
      'stroke-linecap':'round','stroke-linejoin':'round'});
  }
  svg.appendChild(el);
}








// Safariはアドレスバー等の表示変化でもresizeを発火するため、通常resizeでは倍率を変更しない
let cameraViewportPending=false,cameraFitPending=false;
window.addEventListener('resize',()=>{
  if(!state.sourceType)return;
  if(window.SentlogContinuousCamera?.isOpen?.()){cameraViewportPending=true;return;}
  applyTransform();
});
// 端末回転だけは、新しい画面サイズに合わせて再フィット
window.addEventListener('orientationchange',()=>{setTimeout(()=>{
  if(!state.sourceType)return;
  if(window.SentlogContinuousCamera?.isOpen?.()){cameraFitPending=true;return;}
  fit();
},250)});
window.addEventListener('sentlog-camera-visibility',event=>{
  if(event.detail?.open)return;
  const refit=cameraFitPending,redraw=cameraViewportPending;
  cameraFitPending=false;cameraViewportPending=false;
  if(currentView!=='editor' || !state.sourceType)return;
  if(refit)fit();else if(redraw)applyTransform();
});
