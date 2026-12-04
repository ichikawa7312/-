/* Isolated use of the actual annotation renderers; no project writes or sync. */
(function(){'use strict';
const input=window.sentlogExportInput;if(!input)return;
const C=window.SentlogDrawingExportCore;
const F=window.SentlogDisplayFilterCore;
if(input.filter){
 if(!F)throw Error('表示フィルターを読み込めません。');
 const originalRender=render;
 render=function(){
  const all=state.shapes||[];
  state.shapes=all.filter(s=>F.isVisible(s,input.filter));
  try{return originalRender.apply(this,arguments);}finally{state.shapes=all;}
 };
}
const makeBlob=(canvas,type='image/png')=>new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('図面を画像化できません。')),type));
async function trimmedOverlay(canvas){
 const w=canvas.width,h=canvas.height,ctx=canvas.getContext('2d');
 const rgba=ctx.getImageData(0,0,w,h).data;
 let left=w,top=h,right=-1,bottom=-1;
 for(let y=0;y<h;y++)for(let x=0,i=(y*w)*4+3;x<w;x++,i+=4){
  if(rgba[i]!==0){if(x<left)left=x;if(x>right)right=x;if(y<top)top=y;if(y>bottom)bottom=y;}
 }
 if(right<left)return {overlay:null,overlayBounds:null};
 // Keep a transparent pixel border so interpolation at the crop boundary is unchanged.
 left=Math.max(0,left-2);top=Math.max(0,top-2);right=Math.min(w-1,right+2);bottom=Math.min(h-1,bottom+2);
 const bounds={x:left,y:top,width:right-left+1,height:bottom-top+1};
 if(bounds.width*bounds.height>=w*h*.9)return {overlay:await makeBlob(canvas),overlayBounds:null};
 const cropped=document.createElement('canvas');cropped.width=bounds.width;cropped.height=bounds.height;
 try{
  cropped.getContext('2d').putImageData(ctx.getImageData(left,top,bounds.width,bounds.height),0,0);
  return {overlay:await makeBlob(cropped),overlayBounds:bounds};
 }finally{cropped.width=cropped.height=1;}
}
let fontData='';
const fontReady=(async()=>{
 const response=await fetch('./vendor/dxf-font.woff');if(!response.ok)throw Error('日本語の出力用フォントを取得できません。');
 const blob=await response.blob();fontData=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(blob);});
 const font=new FontFace('SentlogExportJP','url('+fontData+')');await font.load();document.fonts.add(font);
 const style=document.createElement('style');style.textContent='svg text,svg tspan{font-family:SentlogExportJP,sans-serif!important}';document.head.append(style);
})();
persist=()=>{};saveWorkspace=()=>{};updateActiveMeta=()=>{};
getDBFile=async key=>{
 if(key==='background:'+input.drawing.id)return input.file;
 const prefix='dxf-raster:'+input.drawing.id+':';
 if(!key.startsWith(prefix))return null;
 const result=await input.readRaster?.(key.slice(prefix.length));
 return result?.size ? new File([result],result.name||'参照画像',{type:result.type}):null;
};
renderSelectedPhotos=async()=>{};
pdfjsLib.GlobalWorkerOptions.workerSrc='./vendor/export-pdf.worker.min.js';
// PDF backgrounds are embedded from the original PDF by the parent, not this
// canvas. Keep the exact editor coordinate system without painting a throwaway
// background or scheduling a zoom-detail render. The interactive editor is unchanged.
renderPdfPage=async function(pageNo){
 const doc=pdfDoc;if(!doc)throw Error('元PDFを確認できません。');
 pageNo=Number(pageNo);
 if(!Number.isInteger(pageNo)||pageNo<1||pageNo>doc.numPages)throw Error('ページ番号を確認できません。');
 const page=await doc.getPage(pageNo),intrinsic=normalizeRotation(page.rotate||0);
 const base=page.getViewport({scale:1,rotation:intrinsic});
 const targetScale=Math.min(2.2,Math.max(1.35,1800/base.width));
 const viewport=page.getViewport({scale:targetScale,rotation:normalizeRotation(intrinsic+getPageRotation(pageNo))});
 state.currentPage=pageNo;state.pdfPageInfo=state.pdfPageInfo||{};
 state.pdfPageInfo[String(pageNo)]={wMm:base.width*25.4/72,hMm:base.height*25.4/72};
 state.width=Math.max(1,Math.round(viewport.width));state.height=Math.max(1,Math.round(viewport.height));
 canvas.width=canvas.height=1;
 canvas.style.width=state.width+'px';canvas.style.height=state.height+'px';
 svg.setAttribute('width',state.width);svg.setAttribute('height',state.height);
 svg.setAttribute('viewBox',`0 0 ${state.width} ${state.height}`);
 empty.style.display='none';selected=null;drawing=null;fit();render();
 updatePageUI();updateScaleStatus();updateRotationUI();
};
// Full-sheet image backing stays bounded; editor viewport crops are not exported.
renderImage=async function(file){
 const url=URL.createObjectURL(file),image=new Image();
 try{
  await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(Error('元の画像を開けません。'));image.src=url;});
  state.width=input.state.width>0?input.state.width:image.naturalWidth;state.height=input.state.height>0?input.state.height:image.naturalHeight;
  const size=C.pixels(state.width,state.height,842,842*state.height/state.width);canvas.width=size.width;canvas.height=size.height;
  canvas.style.width=state.width+'px';canvas.style.height=state.height+'px';svg.setAttribute('width',state.width);svg.setAttribute('height',state.height);svg.setAttribute('viewBox',`0 0 ${state.width} ${state.height}`);
  ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(image,0,0,canvas.width,canvas.height);
  empty.style.display='none';fit();render();updateScaleStatus();
 }finally{image.src='';URL.revokeObjectURL(url);}
};
const prepared=(async()=>{
 await fontReady;
 workspace={projects:[JSON.parse(JSON.stringify(input.project))]};activeProjectId=input.project.id;activeDrawingId=input.drawing.id;
 state=JSON.parse(JSON.stringify(input.state));state.currentPage=1;state.shapes=state.shapes||[];
 state.pageSettings=state.pageSettings||{};state.pdfPageInfo=state.pdfPageInfo||{};state.pageRotations=state.pageRotations||{};
 showEditor();await openFile(new File([input.file],input.state.fileName||input.drawing.fileName||input.file.name,{type:input.file.type}),false);
 if(empty.style.display!=='none'||!state.sourceType)throw Error(document.getElementById('errorBanner').textContent||'元図を開けません。');
 if(state.sourceType==='pdf'&&state.pageCount!==pdfDoc.numPages)throw Error('PDFのページ数を確認できません。');
 const count=state.sourceType==='pdf'?pdfDoc.numPages:1;
 if(state.shapes.some(s=>!Number.isInteger(Number(s.page||1))||Number(s.page||1)<1||Number(s.page||1)>count))throw Error('元図にないページの記録があります。図面を確認してください。');
 return {count,type:state.sourceType};
})();
// All style values must accompany the SVG when it is decoded as an image.
function svgCopy(){
 return SentlogDrawingMemos.captureForExport(input.includeMemos,()=>{
  scale=1;tx=ty=0;applyTransform();render();
  // A genuinely empty annotation layer does not need font serialization or PNG encoding.
  // Unknown/complex graphic elements conservatively count as content.
  const paint=svg.querySelectorAll('path,rect,line,polyline,polygon,circle,ellipse,text,image,use,foreignObject');
  if(!Array.from(paint).some(e=>!e.closest('defs,marker,clipPath,mask,pattern,symbol')&&!e.closest('[data-memo-ui]')))return null;
  const copy=svg.cloneNode(true),originals=[svg,...svg.querySelectorAll('*')],copies=[copy,...copy.querySelectorAll('*')];
  const props=['fill','fill-opacity','stroke','stroke-width','stroke-opacity','stroke-dasharray','stroke-linecap','stroke-linejoin','opacity','font-family','font-size','font-weight','font-style','text-anchor','dominant-baseline','paint-order','visibility','display'];
  originals.forEach((e,i)=>{const style=getComputedStyle(e);for(const prop of props){let value=style.getPropertyValue(prop);value=value.replace(/url\(["']?[^)#]*#([^)'"\s]+)["']?\)/g,'url(#$1)');if(value)copies[i].style.setProperty(prop,value);}});
  copy.querySelectorAll('[data-memo-ui]').forEach(e=>e.remove());copy.setAttribute('xmlns','http://www.w3.org/2000/svg');
  copy.querySelectorAll('[data-dxf-photo-count-id]').forEach(e=>{e.textContent=e.textContent.replace('📷','写真');});
  const font=document.createElementNS('http://www.w3.org/2000/svg','style');font.textContent='@font-face{font-family:SentlogExportJP;src:url("'+fontData+'")}';copy.prepend(font);
  copy.setAttribute('width',state.width);copy.setAttribute('height',state.height);copy.setAttribute('viewBox',`0 0 ${state.width} ${state.height}`);
  copy.style.width=state.width+'px';copy.style.height=state.height+'px';copy.style.transform='none';copy.style.overflow='hidden';
  return new XMLSerializer().serializeToString(copy);
 });
}
async function page(number){
 await prepared;
 if(state.sourceType==='pdf'){if(state.currentPage!==number)await renderPdfPage(number);}else if(number!==1)throw Error('ページ番号を確認できません。');
 await document.fonts.ready;
 const paper=getPaperMm(),width=(paper?.w||297)*72/25.4,height=(paper?.h||297*state.height/state.width)*72/25.4;
 const size=C.pixels(state.width,state.height,width,height),out=document.createElement('canvas');out.width=size.width;out.height=size.height;
 let url=null;try{
  const source=svgCopy(),context=out.getContext('2d');let overlay=null,overlayBounds=null;
  if(source){
   const image=new Image();url=URL.createObjectURL(new Blob([source],{type:'image/svg+xml;charset=utf-8'}));
   await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=()=>reject(Error('書き込みを画像化できません。'));image.src=url;});
   context.drawImage(image,0,0,out.width,out.height);
   ({overlay,overlayBounds}=await trimmedOverlay(out));image.src='';
  }
  let background=null,box=null,rotation=0;
  if(state.sourceType==='pdf'){const p=await pdfDoc.getPage(number);box=Array.from(p.view);rotation=normalizeRotation((p.rotate||0)+getPageRotation(number));}
  else {
   context.fillStyle='white';context.fillRect(0,0,out.width,out.height);
   if(state.sourceType==='dxf'){
    const data=SentlogDxf.pdfBackground(out.width,out.height),bg=new Image();await new Promise((resolve,reject)=>{bg.onload=resolve;bg.onerror=reject;bg.src=data;});context.drawImage(bg,0,0,out.width,out.height);
    window.SentlogDxfRaster?.paintExport(context,out.width,out.height);
   }else context.drawImage(canvas,0,0,out.width,out.height);
   background=await makeBlob(out);
  }
  return {page:number,paper:{width,height},box,rotation,overlay,overlayBounds,background,pixels:size};
 }finally{if(url)URL.revokeObjectURL(url);out.width=out.height=1;}
}
window.SentlogExportRenderer={ready:prepared,page};
})();
