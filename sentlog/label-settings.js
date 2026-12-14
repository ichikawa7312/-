/* v1.25: per-drawing label size, independent of PDF scale and touch targets. */
(function () {
  'use strict';
  const sidebar=document.getElementById('sidebar');
  if(!sidebar || document.getElementById('sentlogLabelSize'))return;
  const factors=Object.freeze({small:0.8,normal:1,large:1.2});
  const names={small:'小',normal:'標準',large:'大'};
  const valid=value=>Object.prototype.hasOwnProperty.call(factors,value);
  const choice=()=>valid(state.labelSize)?state.labelSize:'normal';
  const factor=()=>factors[choice()];
  const originalBind=bindLabelTarget;
  const originalRender=render;

  // Screen-pixel font size, not PDF/world-point font size. At 25% / 50%
  // zoom use 8.5px / 9.5px (standard), while at 100% and above preserve the
  // existing compact 12px+ sizing. At extreme fit-to-page zoom cap at 8.5px.
  // Do not rewrite old drawings or change the transparent 44px drag target.
  labelFontSize=function(){
    const z=Math.max(scale,.001);
    const screenPx=z>=1
      ? Math.min(14.5,12+0.65*Math.log2(z))
      : z>=0.5
        ? 9.5+2.5*Math.log2(z/0.5)
        : Math.max(8.5,9.5+Math.log2(z/0.5));
    return screenPx*factor()/z;
  };

  // The visible text shrinks; the invisible drag area must not shrink with it.
  bindLabelTarget=function(hit,id){
    const shape=state.shapes.find(s=>s.id===id);
    const label=shape?(shape.autoLabel || shape.no || ''):'';
    const zoom=Math.max(0.001,scale),fs=labelFontSize();
    const coarse=matchMedia('(any-pointer:coarse)').matches || navigator.maxTouchPoints>0;
    const minimumPx=coarse?44:24,paddingPx=coarse?6:4;
    // The old base hit width includes 32 unscaled world units; at 800% that
    // expands an invisible grab box to >=256 screen pixels. Never inherit it.
    // Measure the displayed SVG text in world units, then add pixel padding.
    // Normal renderer appends its name text directly before binding the hit.
    // Prefer that O(1) reference on crowded sheets; retain lookup fallback.
    const last=svg.lastElementChild;
    const text=last?.localName==='text'&&last.dataset?.damageLabelId===id
      ?last:[...svg.querySelectorAll('text[data-damage-label-id][data-damage-label-role="name"]')]
        .find(t=>t.dataset.damageLabelId===id);
    let measured=0;try{measured=Number(text?.getComputedTextLength?.())||0;}catch{}
    const glyphWidth=measured>0?measured:label.length*fs*0.72;
    const w=Number(hit.getAttribute('width')),h=Number(hit.getAttribute('height'));
    const cx=Number(hit.getAttribute('x'))+w/2,cy=Number(hit.getAttribute('y'))+h/2;
    const targetWidth=Math.max(minimumPx/zoom,glyphWidth+2*paddingPx/zoom);
    const targetHeight=Math.max(minimumPx/zoom,fs+2*paddingPx/zoom);
    hit.setAttribute('x',String(cx-targetWidth/2));hit.setAttribute('y',String(cy-targetHeight/2));
    hit.setAttribute('width',String(targetWidth));hit.setAttribute('height',String(targetHeight));
    hit.dataset.labelTarget='true';
    return originalBind.call(this,hit,id);
  };

  // SVG label hits deliberately remain >=44px for fingers, but on a crowded
  // drawing a later transparent rectangle may cover an earlier visible name.
  // Resolve close presses against the *rendered glyph bounds* (CSS pixels),
  // not DOM paint order, old approximate font metrics, or the padded hit area.
  function nearestVisibleDamageLabel(event,preferredId=''){
    const x=Number(event.clientX),y=Number(event.clientY);
    if(!Number.isFinite(x)||!Number.isFinite(y)||!svg?.querySelectorAll)return null;
    // Retain finger tolerance, but do not use the 44px transparent pad as a
    // selection vote (including on touch-capable Windows with a mouse).
    const tolerance=event.pointerType==='touch'?8:event.pointerType==='pen'?5:3;
    const visible=new Set(state.shapes.filter(s=>(s.page||1)===state.currentPage && s.recordKind!=='field-record').map(s=>s.id));
    let best=null;
    for(const text of svg.querySelectorAll('text[data-damage-label-id][data-damage-label-role="name"]')){
      const id=text.dataset?.damageLabelId;
      if(!id||!visible.has(id))continue;
      let rect;try{rect=text.getBoundingClientRect?.();}catch{continue;}
      if(!rect||![rect.left,rect.top,rect.right,rect.bottom].every(Number.isFinite)||
         rect.right<=rect.left||rect.bottom<=rect.top)continue;
      const dx=Math.max(rect.left-x,0,x-rect.right),dy=Math.max(rect.top-y,0,y-rect.bottom);
      const outside=Math.hypot(dx,dy);
      if(outside>tolerance)continue;
      const cx=(rect.left+rect.right)/2,cy=(rect.top+rect.bottom)/2;
      // A press *inside* A's text must outrank B's nearby padding, even if
      // B's center happens to be closer. Center distance only breaks ties.
      const inside=dx===0&&dy===0;
      const score=(inside?0:1000)+outside*32+
        Math.hypot((cx-x)/Math.max(8,(rect.right-rect.left)/2),
                   (cy-y)/Math.max(8,(rect.bottom-rect.top)/2));
      if(!best||score<best.score-0.001||
         (Math.abs(score-best.score)<=0.001 && id===preferredId && best.id!==preferredId))
        best={id,score};
    }
    return best?.id||null;
  }
  const labelStage=document.getElementById('stageWrap');
  labelStage?.addEventListener('pointerdown',event=>{
    if(currentView!=='editor'||tool!=='pan'||gestureLock||activeTouches.size>1||
       (event.pointerType==='mouse'&&event.button!==0))return;
    // Other editing tools have their own independent pointer contracts.
    const target=event.target;
    if(target?.closest?.('[data-field-record-label-id],[data-memo-id],[data-shape-dimension-id],[data-shape-summary-id],[data-crack-width-id]'))return;
    const hit=target?.closest?.('[data-label-target]');
    const originalId=hit?.dataset?.id||'';
    const intended=nearestVisibleDamageLabel(event,originalId);
    if(!intended&&hit){
      // The old code fell back to the topmost *invisible* padded rectangle.
      // Treat this region as canvas panning instead of selecting a wrong
      // neighbouring damage name. No records are changed or saved.
      event.preventDefault();event.stopImmediatePropagation();
      panStart={x:event.clientX,y:event.clientY,tx,ty,moved:false};
      try{labelStage.setPointerCapture(event.pointerId)}catch{}
      return;
    }
    if(!intended||intended===originalId)return; // original text drag path
    const shape=state.shapes.find(s=>s.id===intended&&(s.page||1)===state.currentPage);
    if(!shape)return;
    const start=point(event),displayPos=getLabelPos(shape);
    // The normal label handler stores a 100%-equivalent drag baseline. Route
    // overlapping hits through the same coordinates, not the zoomed preview.
    const origin=shape.labelPos&&Number.isFinite(shape.labelPos.x)&&Number.isFinite(shape.labelPos.y)
      ?{x:shape.labelPos.x,y:shape.labelPos.y}:displayPos;
    // This intercept happens on the stage in the capture phase, after the
    // existing pinch guard, before a different overlapping hit can act.
    event.preventDefault();event.stopImmediatePropagation();
    selectShape(intended);
    labelDrag={id:intended,pointerId:event.pointerId,start,origin,moved:false,historyPushed:false};
    try{labelStage.setPointerCapture(event.pointerId)}catch{}
  },{capture:true,passive:false});

  const box=document.createElement('section');box.id='sentlogLabelSize';
  box.style.cssText='margin:8px 0;padding:12px 0;border-top:1px solid var(--line);';
  const title=document.createElement('div');title.id='sentlogLabelSizeTitle';
  title.className='section-title';title.style.margin='0 0 8px';title.textContent='変状の文字サイズ';
  const row=document.createElement('div');row.className='row';row.setAttribute('role','group');
  row.setAttribute('aria-labelledby',title.id);
  const help=document.createElement('div');help.className='meta';help.style.marginTop='8px';
  help.textContent='この図面の全ページに適用。全体表示でも拡大しても文字が大きくなりすぎない設定です。';
  const buttons=[];
  function updateControls(){
    const selectedSize=choice();
    for(const button of buttons){
      const active=button.dataset.labelSize===selectedSize;
      button.classList.toggle('active',active);
      button.setAttribute('aria-pressed',String(active));
      button.disabled=!activeDrawingId;
    }
  }
  for(const key of Object.keys(factors)){
    const button=document.createElement('button');button.type='button';
    button.textContent=names[key];button.dataset.labelSize=key;
    button.style.cssText='min-height:44px;padding:8px 4px;touch-action:manipulation;';
    button.setAttribute('aria-label','変状の文字サイズ：'+names[key]);
    button.onclick=()=>{
      if(!activeDrawingId || choice()===key)return;
      state.labelSize=key;
      // No fit(), page navigation, or PDF redraw: only the annotation text changes.
      render();
      try{persist();}catch(error){
        console.error('Sentlog label size save',error);
        showError('文字サイズを保存できませんでした。端末の空き容量を確認してください。');
      }
    };
    buttons.push(button);row.appendChild(button);
  }
  box.append(title,row,help);
  const marker=document.getElementById('leaderMarkerSelect')?.parentElement;
  if(marker)marker.before(box);else sidebar.appendChild(box);

  render=function(){
    const result=originalRender.apply(this,arguments);
    // Constant, fine screen-pixel outline: the old 4 world-pixel stroke
    // became a bulky halo on zoom. The photo badge uses its own thinner halo.
    const z=Math.max(scale,.001);
    for(const text of svg.querySelectorAll('text[dominant-baseline="middle"]')){
      const photo=String(text.textContent||'').startsWith('📷');
      text.setAttribute('stroke-width',String((photo?1.6:2.2)/z));
    }
    updateControls();
    return result;
  };
  updateControls();
  if(currentView==='editor')render();
})();
