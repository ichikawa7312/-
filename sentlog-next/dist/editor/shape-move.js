/* Movement controls for the selected damage. Geometry and labels share the existing drag and undo paths. */
(function(){
 'use strict';
 if(typeof render!=='function'||typeof bindHitTarget!=='function'||
    typeof finishPointer!=='function'||typeof snapshotPage!=='function')throw Error('図面移動機能の読み込み順序が正しくありません。');
 const wrap=$('stageWrap');
 const COMMIT_SLOP=2;
 let ready=null,drag=null,layoutFrame=0;
 const controls=document.createElement('div');
 controls.className='damage-move-grips';controls.hidden=true;
 controls.setAttribute('role','group');controls.setAttribute('aria-label','変状の移動');
 const hint=document.createElement('div');
 hint.className='damage-move-hint';hint.setAttribute('role','status');
 let hintTimer=0;
 const labelGrip=makeGrip('M5 7V4h14v3 M12 4v16 M8 20h8','名称と番号だけを移動');
 const wholeGrip=makeGrip('M12 2v20 M2 12h20 M8.5 5.5 12 2l3.5 3.5 M8.5 18.5 12 22l3.5-3.5 M5.5 8.5 2 12l3.5 3.5 M18.5 8.5 22 12l-3.5 3.5','図形と名称を一緒に移動');
 wholeGrip.dataset.shapeMoveHandle='true';
 wrap.append(controls,hint);
 function makeGrip(path,description){
   const button=document.createElement('button');
   button.type='button';button.title=description;
   button.setAttribute('aria-label',description);
   const icon=makeEl('svg',{viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'});
   icon.append(makeEl('path',{d:path,fill:'none',stroke:'currentColor','stroke-width':2.1,
     'stroke-linecap':'round','stroke-linejoin':'round'}));
   button.append(icon);
   button.addEventListener('click',event=>{if(event.detail===0&&validReady())showHint(button);});
   controls.append(button);return button;
 }
 function hideHint(){
   if(hintTimer){clearTimeout(hintTimer);hintTimer=0;}
   if(hint.textContent)hint.textContent='';
 }
 function showHint(grip){
   hideHint();
   hint.textContent='ドラッグで'+grip.title;
   hintTimer=setTimeout(hideHint,2000);
 }
 function sourceShape(id){
   return state.shapes.find(s=>s.id===id && (s.page||1)===state.currentPage)||null;
 }
 function validReady(){
   return ready && tool==='pan' && currentView==='editor' &&
     ready.drawingId===activeDrawingId && ready.page===state.currentPage &&
     selected===ready.id && !!sourceShape(ready.id);
 }
 // Move only spatial coordinates. Photo IDs, number, type, memo and all
 // remaining shape metadata are deliberately left untouched.
 function translateShape(shape,dx,dy){
   if(Array.isArray(shape.points))shape.points=shape.points.map(p=>({...p,x:p.x+dx,y:p.y+dy}));
   if(Number.isFinite(shape.x))shape.x+=dx;
   if(Number.isFinite(shape.y))shape.y+=dy;
   if(shape.labelPos)shape.labelPos={...shape.labelPos,x:shape.labelPos.x+dx,y:shape.labelPos.y+dy};
 }
 function updateDrag(event){
   const p=point(event);
   drag.dx=p.x-drag.start.x;drag.dy=p.y-drag.start.y;
   drag.preview.move(drag.dx,drag.dy);
 }
 function stopDrag(commit){
   if(!drag)return;
   const d=drag;drag=null;
   d.preview.stop();
   if(currentView!=='editor'||activeDrawingId!==d.drawingId||state.currentPage!==d.page)return;
   if(commit&&selected===d.id&&sourceShape(d.id)===d.shape&&Math.hypot(d.dx,d.dy)*scale>=COMMIT_SLOP){
     pushHistory(d.page);
     translateShape(d.shape,d.dx,d.dy);
     if(ready?.id===d.id)ready.anchor={x:d.anchor.x+d.dx,y:d.anchor.y+d.dy};
     persist();updateMeasureResult();
   }
   render();
 }
 function dismiss(){
   const wasVisible=!!ready||!!drag;
   if(drag)stopDrag(false);
   ready=null;
   if(wasVisible&&currentView==='editor')render();
 }
 // This overlay is outside the drawing SVG. It keeps a finger-sized target at every zoom.
 function positionControls(){
   if(!ready){controls.hidden=true;hideHint();return;}
   const {x,y}=ready.anchor,sx=x*scale+tx,sy=y*scale+ty;
   const width=wrap.clientWidth,height=wrap.clientHeight;
   controls.hidden=sx<0||sy<0||sx>width||sy>height;
   if(controls.hidden){hideHint();return;}
   const w=controls.offsetWidth,h=controls.offsetHeight;
   const left=Math.max(4,Math.min(width-w-4,sx-w/2));
   const top=sy+h+28<=height-4?sy+28:Math.max(4,sy-h-28);
   controls.style.transform='translate('+Math.round(left)+'px,'+Math.round(top)+'px)';
 }
 function queuePosition(){
   if(ready&&!layoutFrame)layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;positionControls();});
 }
 const originalTransform=applyTransform;
 applyTransform=function(){const result=originalTransform.apply(this,arguments);queuePosition();return result;};
 if(typeof ResizeObserver==='function')new ResizeObserver(queuePosition).observe(wrap);

 const originalRender=render;
 render=function(){
   if(ready&&!validReady())ready=null;
   const result=originalRender.apply(this,arguments);
   positionControls();
   drag?.preview.refresh();
   return result;
 };
 function rememberTarget(hit,id){
   hit.addEventListener('pointerdown',event=>{
     if(tool!=='pan'||gestureLock||activeTouches.size>1||
        (event.pointerType==='mouse'&&event.button!==0))return;
     hideHint();
     ready={id,page:state.currentPage,drawingId:activeDrawingId,anchor:point(event)};
   },{capture:true});
 }
 const originalHit=bindHitTarget;
 bindHitTarget=function(hit,id){rememberTarget(hit,id);originalHit.call(this,hit,id);};
 const originalLabel=bindLabelTarget;
 bindLabelTarget=function(hit,id){rememberTarget(hit,id);originalLabel.call(this,hit,id);};
 const originalClear=clearSelection;
 clearSelection=function(){dismiss();return originalClear.apply(this,arguments);};

 function beginGrip(event){
   if(!validReady()||drag||labelDrag||gestureLock||activeTouches.size>1||
      (event.pointerType==='mouse'&&event.button!==0))return;
   const shape=sourceShape(ready.id);
   hideHint();
   event.preventDefault();event.stopPropagation();
   panStart=null;
   if(event.currentTarget===labelGrip){
     startLabelDrag(shape,event);
     labelDrag.fromGrip=true;
   }else{
     drag={id:shape.id,shape,pointerId:event.pointerId,preview:damageDragPreview(shape,false),
       start:point(event),dx:0,dy:0,anchor:{...ready.anchor},page:state.currentPage,drawingId:activeDrawingId};
     try{wrap.setPointerCapture(event.pointerId)}catch{}
   }
 }
 labelGrip.addEventListener('pointerdown',beginGrip);
 wholeGrip.addEventListener('pointerdown',beginGrip);
 // This is called by the existing pinch recognizer, pagehide and blur paths.
 // Cancel a preview without changing the undo stack or persisting anything.
 const originalCancelDraft=cancelPointerDraft;
 cancelPointerDraft=function(){
   dismiss();
   return originalCancelDraft.apply(this,arguments);
 };
 const originalFinish=finishPointer;
 finishPointer=function(event,cancelled=false){
   if(drag?.pointerId===event.pointerId){
     if(event.pointerType==='touch')activeTouches.delete(event.pointerId);
     const canCommit=!cancelled&&!gestureLock&&activeTouches.size<=1;
     if(canCommit)updateDrag(event);
     const tapped=canCommit&&validReady()&&Math.hypot(drag.dx,drag.dy)*scale<COMMIT_SLOP;
     stopDrag(canCommit);
     if(tapped)showHint(wholeGrip);
     if(event.pointerType==='touch'&&!activeTouches.size)gestureLock=false;
     try{wrap.releasePointerCapture(event.pointerId)}catch{}
     return;
   }
   const label=labelDrag?.pointerId===event.pointerId?labelDrag:null;
   const result=originalFinish.call(this,event,cancelled);
   if(label?.fromGrip&&!label.moved&&!cancelled&&!labelDrag&&validReady())showHint(labelGrip);
   if(label?.moved&&!cancelled&&ready?.id===label.id&&!labelDrag){
     ready.anchor=getLabelPos(label.shape);positionControls();
   }
   return result;
 };
 // These capture listeners run after the existing pinch guards. When the
 // second touch arrives, the pinch guard cancels the movement preview first.
 wrap.addEventListener('pointermove',event=>{
   if(!drag||drag.pointerId!==event.pointerId)return;
   if(gestureLock||activeTouches.size>1){ready=null;stopDrag(false);return;}
   if(event.cancelable)event.preventDefault();
   event.stopImmediatePropagation();
   if(currentView!=='editor'||activeDrawingId!==drag.drawingId||
      state.currentPage!==drag.page){ready=null;stopDrag(false);return;}
   updateDrag(event);
 },{capture:true,passive:false});
 // The editor's original window listener already finishes touch gestures.
 // Mouse/pen can be released outside the stage when browser capture is lost.
 window.addEventListener('pointerup',event=>{
   if(event.pointerType!=='touch'&&
      drag?.pointerId===event.pointerId)
     finishPointer(event,false);
 },{capture:true});
 window.addEventListener('pointercancel',event=>{
   if(event.pointerType!=='touch'&&
      drag?.pointerId===event.pointerId)
     finishPointer(event,true);
 },{capture:true});
 wrap.addEventListener('lostpointercapture',event=>{
   if(drag?.pointerId===event.pointerId){stopDrag(false);ready=null;render();}
 });
 // A stopped or hidden editor can never leave a move preview half committed.
 window.addEventListener('pagehide',()=>{dismiss();});
 document.addEventListener('visibilitychange',()=>{if(document.hidden)dismiss();});
 window.SentlogShapeMove={
   isEditing:()=>!!drag,
   dismiss:()=>{dismiss();render();},
   get active(){return !!ready;},
   get dragging(){return !!drag;}
 };
 if(currentView==='editor')render();
})();
