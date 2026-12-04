/* Sentlog v1.68: field-record selection follows manual mobile-inspector behavior; movement remains long-press.
 * Records live in state.shapes so existing persistence, sync, backup and photo storage keep working.
 */
(function(root){
  'use strict';

  const PHOTO_TYPE='全景';
  const SURVEY_TYPE='調査';
  const SURVEY_ITEMS=['写真記録','鉄筋探査','中性化','コア採取','塩化物','はつり','自然電位','圧縮強度','板厚測定','その他'];
  const PHOTO_CIRCLE_RADIUS=5;
  const PHOTO_ARROW_VISIBLE_LENGTH=20;
  const PHOTO_SCREEN_LENGTH=PHOTO_CIRCLE_RADIUS+PHOTO_ARROW_VISIBLE_LENGTH;
  const PHOTO_LABEL_GAP=4;
  const PHOTO_LABEL_VERTICAL_GAP=9;
  const PHOTO_LABEL_DIAGONAL_SHIFT=8;
  const RECORD_HOLD_MS=500;
  const RECORD_HOLD_SLOP=14;
  const RECORD_COMMIT_SLOP=2;
  const SURVEY_POINT_RADIUS=7;
  const SURVEY_ARROW_SHAFT=6;
  const SURVEY_ARROW_HEAD_LENGTH=20;
  const SURVEY_ARROW_HEAD_HALF=14;

  function isFieldRecord(s){return !!s&&s.recordKind==='field-record'&&(s.recordType==='photo'||s.recordType==='survey');}
  function recordLabel(s){
    if(!isFieldRecord(s))return '';
    const prefix=s.recordType==='photo'?PHOTO_TYPE:SURVEY_TYPE;
    const n=Number(s.typeNo)||Number(s.recordNo)||1;
    return prefix+'-'+n;
  }
  function normPoint(p){return {x:Number(p?.x)||0,y:Number(p?.y)||0};}
  function angleFrom(a,b){const p=normPoint(a),q=normPoint(b);return Math.atan2(q.y-p.y,q.x-p.x);}
  function photoEnd(origin,angle,scale=1){
    const z=Math.max(.001,Number(scale)||1),p=normPoint(origin),len=PHOTO_SCREEN_LENGTH/z;
    return {x:p.x+Math.cos(Number(angle)||0)*len,y:p.y+Math.sin(Number(angle)||0)*len};
  }
  function photoLabelPos(origin,angle,scale=1){
    const z=Math.max(.001,Number(scale)||1),p=normPoint(origin),a=Number(angle)||0;
    const ux=Math.cos(a),uy=Math.sin(a),r=PHOTO_CIRCLE_RADIUS/z;
    if(Math.abs(ux)>=Math.abs(uy)){
      const sign=ux>=0?1:-1;
      return {
        x:p.x-sign*(r+PHOTO_LABEL_GAP/z),
        y:p.y-uy*(PHOTO_LABEL_DIAGONAL_SHIFT/z),
        anchor:sign>0?'end':'start'
      };
    }
    const sign=uy>=0?1:-1;
    return {
      x:p.x-ux*(PHOTO_LABEL_DIAGONAL_SHIFT/z),
      y:p.y-sign*(r+PHOTO_LABEL_VERTICAL_GAP/z),
      anchor:'middle'
    };
  }
  function surveyArrowPolygon(tail,tip,scale=1){
    const a=normPoint(tail),b=normPoint(tip),z=Math.max(.001,Number(scale)||1);
    const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
    if(len<1e-7)return [];
    const ux=dx/len,uy=dy/len,px=-uy,py=ux;
    const shaft=SURVEY_ARROW_SHAFT/z,headLen=Math.min(len*.55,SURVEY_ARROW_HEAD_LENGTH/z),headHalf=SURVEY_ARROW_HEAD_HALF/z;
    const neck={x:b.x-ux*headLen,y:b.y-uy*headLen};
    return [
      {x:a.x+px*shaft,y:a.y+py*shaft},
      {x:neck.x+px*shaft,y:neck.y+py*shaft},
      {x:neck.x+px*headHalf,y:neck.y+py*headHalf},
      {x:b.x,y:b.y},
      {x:neck.x-px*headHalf,y:neck.y-py*headHalf},
      {x:neck.x-px*shaft,y:neck.y-py*shaft},
      {x:a.x-px*shaft,y:a.y-py*shaft},
    ];
  }
  function nextRecordNumber(shapes,type){
    return (Array.isArray(shapes)?shapes:[]).filter(s=>isFieldRecord(s)&&s.recordType===type).length+1;
  }
  function surveyPointFrom(s){
    if(!isFieldRecord(s)||s.recordType!=='survey')return null;
    if(s.displayKind==='arrow'&&Array.isArray(s.points)&&s.points[1])return normPoint(s.points[1]);
    return normPoint(s.point||s.points?.[0]);
  }
  // A movable text position is optional: existing markers and old records
  // keep the same appearance until their text is deliberately dragged.
  function recordLabelLayout(s,zoom=1){
    const z=Math.max(.001,Number(zoom)||1);
    if(!isFieldRecord(s))return {x:0,y:0,anchor:'middle'};
    let automatic;
    if(s.recordType==='photo'){
      automatic=photoLabelPos(s.point||s.points?.[0],s.angle,z);
    }else if(s.displayKind==='arrow'){
      const tail=normPoint(s.points?.[0]),tip=normPoint(s.points?.[1]);
      const dx=tip.x-tail.x,dy=tip.y-tail.y,len=Math.hypot(dx,dy)||1;
      automatic={x:tail.x-dy/len*15/z,y:tail.y+dx/len*15/z,anchor:'middle'};
    }else{
      const p=surveyPointFrom(s);
      automatic={x:p.x+30/z,y:p.y,anchor:'middle'};
    }
    if(!s.labelPos||!Number.isFinite(s.labelPos.x)||!Number.isFinite(s.labelPos.y))return automatic;
    return {x:s.labelPos.x,y:s.labelPos.y,
      anchor:['start','middle','end'].includes(s.labelPos.anchor)?s.labelPos.anchor:automatic.anchor};
  }
  function recordLeaderOrigin(s){
    if(!isFieldRecord(s))return null;
    return s.recordType==='photo'?normPoint(s.point||s.points?.[0]):surveyPointFrom(s);
  }
  const pure={PHOTO_TYPE,SURVEY_TYPE,SURVEY_ITEMS,PHOTO_CIRCLE_RADIUS,PHOTO_ARROW_VISIBLE_LENGTH,PHOTO_SCREEN_LENGTH,PHOTO_LABEL_GAP,PHOTO_LABEL_VERTICAL_GAP,PHOTO_LABEL_DIAGONAL_SHIFT,RECORD_HOLD_MS,RECORD_HOLD_SLOP,isFieldRecord,recordLabel,angleFrom,photoEnd,photoLabelPos,surveyArrowPolygon,nextRecordNumber,surveyPointFrom,recordLabelLayout,recordLeaderOrigin};
  if(typeof module!=='undefined'&&module.exports){module.exports=pure;return;}
  if(!root.document||root.SentlogFieldRecords)return;

  const $=id=>document.getElementById(id);
  const stageWrap=$('stageWrap'),toolbar=document.querySelector('.toolbar'),inspector=$('inspector'),svg=$('svg');
  if(!stageWrap||!toolbar||!inspector||!svg)return;

  let recordDraft=null,recordPanel=null,recordModeModal=null,recordBtn=null,recordPress=null,recordMove=null,recordLabelMove=null;
  let memoEdit=null,memoBinding=null,memoRenderDepth=0,memoFlushQueued=false;
  const pendingMemoEdits=new Set();
  const standard={};
  const defaultDeleteText=$('deleteBtn')?.textContent||'選択変状を削除';

  function currentRecord(){const s=state?.shapes?.find(x=>x.id===selected);return isFieldRecord(s)?s:null;}
  function z(){return Math.max(.001,Number(scale)||1);}
  function touchCount(){return typeof activeTouches==='undefined'?0:activeTouches.size;}
  function svgEl(tag,attrs={}){
    const e=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))e.setAttribute(k,String(v));
    return e;
  }
  function setTool(next,button){
    document.querySelectorAll('[data-tool], [data-field-record-tool]').forEach(b=>b.classList.remove('active'));
    drawing=null;
    if(typeof polygonDraftCursor!=='undefined')polygonDraftCursor=null;
    if(typeof polygonTouch!=='undefined')polygonTouch=null;
    recordDraft=null;
    if(tool===next){tool='pan';render();return;}
    tool=next;if(button)button.classList.add('active');render();
  }
  function installStyle(){
    if(document.getElementById('fieldRecordStyle'))return;
    const style=document.createElement('style');style.id='fieldRecordStyle';style.textContent=`
#fieldRecordModeModal{position:fixed;inset:0;z-index:1160;background:rgba(0,0,0,.46);display:none;align-items:center;justify-content:center;padding:14px;box-sizing:border-box}#fieldRecordModeModal.open{display:flex}
#fieldRecordModeModal .fr-mode-card{width:min(420px,100%);background:#fff;color:#111827;border-radius:16px;padding:16px;box-sizing:border-box;box-shadow:0 20px 60px #0005}
#fieldRecordModeModal h2{font-size:18px;margin:0 0 5px}#fieldRecordModeModal p{font-size:12px;color:#64748b;margin:0 0 12px}
#fieldRecordModeModal button{display:block;width:100%;min-height:52px;margin:8px 0;text-align:left;padding:9px 12px}#fieldRecordModeModal button strong{display:block;font-size:14px}#fieldRecordModeModal button small{display:block;margin-top:3px;color:#64748b}
#fieldRecordPanel{padding:10px;border:1px solid #dbe2ea;border-radius:10px;background:#f8fafc;color:#111827}#fieldRecordPanel[hidden]{display:none!important}
#fieldRecordPanel .fr-title{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}#fieldRecordPanel .fr-title strong{font-size:15px}#fieldRecordPanel .fr-title span{font-size:11px;color:#64748b}
#fieldRecordPanel .fr-label{display:block;font-size:12px;font-weight:700;margin:9px 0 5px}#fieldRecordPanel .fr-help{font-size:11px;line-height:1.55;color:#64748b;margin:5px 0}
#fieldRecordPanel .fr-checks{display:grid;grid-template-columns:1fr 1fr;gap:5px 8px}#fieldRecordPanel .fr-checks label{display:flex;align-items:center;gap:5px;font-size:12px;min-width:0}
#fieldRecordPanel .fr-checks input{width:auto;margin:0;flex:none}#fieldRecordPanel select,#fieldRecordPanel textarea{width:100%;box-sizing:border-box}#fieldRecordPanel textarea{min-height:70px;resize:vertical}
#sentlogDrawingToolbar.sl-has-record-tool [data-field-record-tool]{width:44px;min-width:44px;padding:0;gap:0}#sentlogDrawingToolbar.sl-has-record-tool [data-field-record-tool] .sl-tool-label{display:none}
@media(max-width:420px){#sentlogDrawingToolbar.sl-has-record-tool{column-gap:4px;padding-left:4px;padding-right:4px}#sentlogDrawingToolbar.sl-has-record-tool .sl-tool-group{gap:2px}}
@media(max-width:899px){#fieldRecordModeModal{align-items:flex-end}#fieldRecordModeModal .fr-mode-card{border-radius:16px 16px 10px 10px}#fieldRecordPanel .fr-checks{grid-template-columns:1fr 1fr}}
`;
    document.head.appendChild(style);
  }
  function installToolbar(){
    if(recordBtn)return;
    recordBtn=document.createElement('button');recordBtn.type='button';recordBtn.dataset.fieldRecordTool='record';
    recordBtn.classList.add('sl-tool-button');recordBtn.setAttribute('aria-label','写真・調査記録');recordBtn.setAttribute('aria-haspopup','dialog');
    recordBtn.style.setProperty('--sl-named-width','44px');
    recordBtn.innerHTML='<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false"><path d="M4 7h4l1.4-2h5.2L16 7h4v11H4Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12.5" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M18.5 3v4M16.5 5h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg><span class="sl-tool-label" aria-hidden="true">記録</span>';
    const settle=()=>{
      const drawGroup=toolbar.querySelector('.sl-tool-group:not(.sl-tool-history)');
      if(drawGroup&&!drawGroup.contains(recordBtn))drawGroup.append(recordBtn);
    };
    const drawGroup=toolbar.querySelector('.sl-tool-group:not(.sl-tool-history)');
    if(drawGroup)drawGroup.append(recordBtn);
    else{const anchor=$('undoBtn');if(anchor?.parentElement===toolbar)toolbar.insertBefore(recordBtn,anchor);else toolbar.append(recordBtn);}
    toolbar.classList.add('sl-has-record-tool');
    new MutationObserver(settle).observe(toolbar,{childList:true,subtree:true});
    setTimeout(()=>{settle();root.SentlogToolbarIcons?.layout?.();},0);
    recordBtn.onclick=()=>{
      if(String(tool).startsWith('field-')){setTool(tool,recordBtn);return;}
      openRecordMode();
    };
  }
  function installModeModal(){
    if(recordModeModal)return;
    recordModeModal=document.createElement('div');recordModeModal.id='fieldRecordModeModal';recordModeModal.setAttribute('aria-hidden','true');
    recordModeModal.innerHTML='<div class="fr-mode-card" role="dialog" aria-modal="true" aria-labelledby="frModeTitle"><h2 id="frModeTitle">記録を追加</h2><p>図面に追加する記録を選んでください。</p><button type="button" data-mode="photo"><strong>○→ 全景撮影</strong><small>○を撮影位置、固定長の矢印を撮影方向として記録</small></button><button type="button" data-mode="point"><strong>◎ 調査ポイント</strong><small>調査した場所を1点で示す</small></button><button type="button" data-mode="arrow"><strong>⇢ 調査・枠付き太矢印</strong><small>白抜き太矢印の先端を調査位置として示す</small></button><button type="button" id="frModeCancel">キャンセル</button></div>';
    document.body.append(recordModeModal);
    recordModeModal.querySelector('[data-mode="photo"]').onclick=()=>{closeRecordMode();setTool('field-photo',recordBtn);};
    recordModeModal.querySelector('[data-mode="point"]').onclick=()=>{closeRecordMode();setTool('field-survey-point',recordBtn);};
    recordModeModal.querySelector('[data-mode="arrow"]').onclick=()=>{closeRecordMode();setTool('field-survey-arrow',recordBtn);};
    recordModeModal.querySelector('#frModeCancel').onclick=closeRecordMode;
    recordModeModal.addEventListener('pointerdown',e=>{if(e.target===recordModeModal)closeRecordMode();});
  }
  function openRecordMode(){installModeModal();recordModeModal.classList.add('open');recordModeModal.setAttribute('aria-hidden','false');}
  function closeRecordMode(){recordModeModal?.classList.remove('open');recordModeModal?.setAttribute('aria-hidden','true');}

  function rememberStandardNodes(){
    if(standard.ready)return;standard.ready=true;
    const damageHost=$('damageMaterial')?.parentElement||$('damageType')?.parentElement;
    const globalRow=$('typeNo')?.closest('.row');
    Object.assign(standard,{
      damageHost,globalRow,
      member:$('member')?.parentElement,
      lineWidth:$('lineWidth')?.parentElement,
      measure:$('measureResult')?.parentElement,
      memo:$('memo')?.parentElement,
      apply:$('applyBtn')
    });
  }
  function showStandard(show){
    rememberStandardNodes();
    for(const node of Object.values(standard)){
      if(!node||node===true)continue;
      node.hidden=!show;
    }
  }
  function memoText(s){return String(s?.memo??'');}
  function memoSource(edit){
    if(!edit||typeof activeDrawingId==='undefined'||activeDrawingId!==edit.drawingId)return null;
    const s=state.shapes?.find(x=>x.id===edit.recordId);
    // A sync/undo may replace the object while retaining its id. A delayed
    // input event must never write a previous edit into that replacement.
    return isFieldRecord(s)&&s===edit.record?s:null;
  }
  function memoBound(edit){
    return !!edit&&memoBinding?.drawingId===edit.drawingId&&memoBinding.recordId===edit.recordId;
  }
  function beginMemoEdit(){
    if(!memoRenderDepth)flushPendingMemoEdits();
    const s=currentRecord();if(!s||typeof activeDrawingId==='undefined'||!activeDrawingId)return null;
    if(memoEdit&&memoSource(memoEdit)===s&&memoBound(memoEdit))return memoEdit;
    if(memoBinding?.drawingId!==activeDrawingId||memoBinding.recordId!==s.id)return null;
    memoEdit={drawingId:activeDrawingId,recordId:s.id,record:s,page:s.page||state.currentPage,
      value:$('frRecordMemo').value,saved:memoText(s),dirty:false,composing:false,historyPushed:false,historyEntry:null};
    return memoEdit;
  }
  function readMemoDraft(edit){
    if(!memoBound(edit))return;
    edit.value=$('frRecordMemo').value;edit.dirty=edit.value!==edit.saved;
  }
  function deferMemoEdit(edit){
    if(!edit?.dirty)return;
    pendingMemoEdits.add(edit);
    if(memoFlushQueued)return;
    memoFlushQueued=true;
    queueMicrotask(()=>{memoFlushQueued=false;flushPendingMemoEdits();});
  }
  function flushPendingMemoEdits(){
    if(memoRenderDepth)return;
    const edits=[...pendingMemoEdits];pendingMemoEdits.clear();
    for(const edit of edits)saveMemoEdit(edit);
  }
  function saveMemoEdit(edit=memoEdit){
    if(!edit||edit.composing||!edit.dirty)return;
    // Outer renderers temporarily filter state.shapes. Neither persistence nor
    // undo snapshots may run until that complete list has been restored.
    if(memoRenderDepth){deferMemoEdit(edit);return;}
    const s=memoSource(edit);if(!s)return;
    if(memoText(s)!==edit.value){
      const h=typeof historyFor==='function'?historyFor(edit.page):null;
      // Several input events form one undo entry. If another action has added
      // history meanwhile, start a new entry instead of grouping across it.
      if(!edit.historyPushed||(h&&h.undo?.[h.undo.length-1]!==edit.historyEntry)){
        pushHistory(edit.page);edit.historyPushed=true;
        edit.historyEntry=typeof historyFor==='function'?historyFor(edit.page).undo?.slice(-1)[0]:null;
      }
      s.memo=edit.value;persist();
    }
    edit.saved=edit.value;edit.dirty=false;
  }
  function finishMemoEdit(){
    const edit=memoEdit;
    if(!edit){if(!memoRenderDepth)flushPendingMemoEdits();return;}
    // Preserve the last visible text when leaving the field/app, including
    // engines which deliver blur before compositionend.
    readMemoDraft(edit);edit.composing=false;memoEdit=null;
    if(memoRenderDepth)deferMemoEdit(edit);
    else {flushPendingMemoEdits();saveMemoEdit(edit);}
  }
  function hasPendingMemoEdit(){
    return (!!memoSource(memoEdit)&&(memoEdit.composing||memoEdit.dirty))||
      [...pendingMemoEdits].some(edit=>!!memoSource(edit)&&edit.dirty);
  }
  function syncMemoField(s){
    if(memoEdit&&(memoSource(memoEdit)!==s||memoEdit.recordId!==selected)){
      const edit=memoEdit;readMemoDraft(edit);edit.composing=false;memoEdit=null;
      // A selection can change inside another renderer. Carry the bound draft
      // out of that stack; never save the renderer's temporary shape subset.
      deferMemoEdit(edit);
    }
    if(!s){memoBinding=null;return;}
    const input=$('frRecordMemo'),value=memoText(s);
    memoBinding={drawingId:activeDrawingId,recordId:s.id};
    // Never rewrite the focused composition. Even an identical assignment
    // can reset an IME/caret; committed text needs no DOM write at all.
    if(memoSource(memoEdit)===s&&(memoEdit.composing||memoEdit.dirty))return;
    if(memoEdit&&memoEdit.saved!==value)memoEdit=null;
    if(input.value!==value)input.value=value;
  }
  function installInspector(){
    if(recordPanel)return;
    const photoPanel=inspector.querySelector('.photo-panel');
    recordPanel=document.createElement('div');recordPanel.id='fieldRecordPanel';recordPanel.hidden=true;
    recordPanel.innerHTML=`
      <div class="fr-title"><strong id="frRecordTitle">調査-1</strong><span id="frRecordKind"></span></div>
      <div id="frPhotoHelp" class="fr-help" hidden>○が撮影位置、細い矢印が撮影方向です。矢印の長さは図面上で一定です。</div>
      <div id="frSurveyFields" hidden>
        <div class="fr-label">実施内容（複数選択可）</div>
        <div id="frSurveyChecks" class="fr-checks"></div>
        <div class="fr-label">表示</div>
        <select id="frSurveyDisplay"><option value="point">◎ ポイント</option><option value="arrow">枠付き太矢印</option></select>
        <div class="fr-help">太矢印は先端が調査位置です。白抜き＋太い枠で表示します。</div>
      </div>
      <label class="fr-label" for="frRecordMemo">記録メモ</label>
      <textarea id="frRecordMemo" placeholder="調査内容、位置の補足、結果など"></textarea>
    `;
    for(const item of SURVEY_ITEMS){
      const label=document.createElement('label'),cb=document.createElement('input');cb.type='checkbox';cb.value=item;
      label.append(cb,document.createTextNode(item));recordPanel.querySelector('#frSurveyChecks').append(label);
      cb.onchange=()=>updateSurveyItems();
    }
    photoPanel?.insertAdjacentElement('beforebegin',recordPanel);
    const memo=recordPanel.querySelector('#frRecordMemo');
    memo.addEventListener('focus',beginMemoEdit);
    memo.addEventListener('beforeinput',beginMemoEdit);
    memo.addEventListener('input',e=>{
      const edit=beginMemoEdit();if(!edit)return;readMemoDraft(edit);
      if(e.isComposing)edit.composing=true;
      saveMemoEdit();
    });
    memo.addEventListener('compositionstart',()=>{
      const edit=beginMemoEdit();if(edit){edit.composing=true;readMemoDraft(edit);}
    });
    memo.addEventListener('compositionend',()=>{
      if(!memoEdit||!memoBound(memoEdit)||!memoSource(memoEdit))return;
      readMemoDraft(memoEdit);memoEdit.composing=false;saveMemoEdit();
    });
    // A late change/blur only finishes its existing bound session. It cannot
    // start a session for a newly selected record and copy stale text into it.
    memo.addEventListener('change',finishMemoEdit);
    memo.addEventListener('blur',finishMemoEdit);
    recordPanel.querySelector('#frSurveyDisplay').onchange=e=>changeSurveyDisplay(e.target.value);
  }
  function syncInspector(){
    memoRenderDepth++;
    try{
    installInspector();const s=currentRecord(),custom=!!s;showStandard(!custom);
    recordPanel.hidden=!custom;
    if($('deleteBtn')){$('deleteBtn').textContent=custom?'記録を削除':defaultDeleteText;$('deleteBtn').disabled=!selected;}
    if($('cameraBtn'))$('cameraBtn').disabled=!selected;
    if($('photoAddBtn'))$('photoAddBtn').disabled=!selected;
    syncMemoField(s);
    if(!custom)return;
    $('frRecordTitle').textContent=recordLabel(s);
    $('frRecordKind').textContent=s.recordType==='photo'?'全景撮影':'調査記録';
    $('frPhotoHelp').hidden=s.recordType!=='photo';
    $('frSurveyFields').hidden=s.recordType!=='survey';
    if(s.recordType==='survey'){
      const chosen=new Set(Array.isArray(s.surveyItems)?s.surveyItems:[]);
      recordPanel.querySelectorAll('#frSurveyChecks input').forEach(cb=>cb.checked=chosen.has(cb.value));
      $('frSurveyDisplay').value=s.displayKind==='arrow'?'arrow':'point';
    }
    }finally{memoRenderDepth--;}
  }
  function updateSurveyItems(){
    const s=currentRecord();if(!s||s.recordType!=='survey')return;
    const next=[...recordPanel.querySelectorAll('#frSurveyChecks input:checked')].map(x=>x.value);
    if(JSON.stringify(next)===JSON.stringify(s.surveyItems||[]))return;
    pushHistory();s.surveyItems=next;persist();
  }
  function changeSurveyDisplay(mode){
    const s=currentRecord();if(!s||s.recordType!=='survey'||!['point','arrow'].includes(mode)||s.displayKind===mode)return;
    pushHistory();
    const target=surveyPointFrom(s)||{x:0,y:0};
    if(mode==='point'){
      s.displayKind='point';s.point=target;s.points=[target,target];
    }else{
      const len=85/z();const tail={x:target.x-len,y:target.y};
      s.displayKind='arrow';s.points=[tail,target];delete s.point;
    }
    persist();render();
  }

  function createRecord(data){
    finishMemoEdit();
    pushHistory();
    const id=crypto.randomUUID?crypto.randomUUID():'fr-'+Date.now()+'-'+Math.random().toString(16).slice(2);
    const recordType=data.recordType;
    const s={
      id,page:state.currentPage,kind:'field-record',recordKind:'field-record',recordType,
      type:recordType==='photo'?PHOTO_TYPE:SURVEY_TYPE,
      recordNo:nextRecordNumber(state.shapes,recordType),
      photos:[],memo:'',surveyItems:[],...data,
      // Stable creation time is never reset by subsequent edits or merges.
      createdAt:Date.now()
    };
    state.shapes.push(s);rebuildNumberingState();s.recordNo=s.typeNo;s.autoLabel=recordLabel(s);
    selected=s.id;persist();render();renderSelectedPhotos();syncInspector();
    if(innerWidth<900)$('inspector')?.classList.add('open');
    return s;
  }
  function selectRecord(id){
    const s=state.shapes.find(x=>x.id===id);if(!isFieldRecord(s))return;
    if(memoEdit&&(memoEdit.recordId!==id||memoSource(memoEdit)!==s))finishMemoEdit();
    // Match normal damage selection: selecting a record must never raise the
    // mobile information sheet. The bottom handle remains the only opener.
    selected=id;render();if(typeof setSelectionControls==='function')setSelectionControls();renderSelectedPhotos();syncInspector();if(typeof updateMeasureResult==='function')updateMeasureResult();
  }
  function sourceRecord(id){
    const s=state.shapes.find(x=>x.id===id&&(x.page||1)===state.currentPage);
    return isFieldRecord(s)?s:null;
  }
  function clearRecordPress(){
    if(recordPress?.timer)clearTimeout(recordPress.timer);
    recordPress=null;
  }
  function recordSpatialSnapshot(s){
    return {
      point:s?.point?{...s.point}:null,
      points:Array.isArray(s?.points)?s.points.map(p=>({...p})):null,
      labelPos:s?.labelPos?{...s.labelPos}:null
    };
  }
  function setRecordPosition(s,original,dx,dy){
    if(original.point)s.point={...original.point,x:original.point.x+dx,y:original.point.y+dy};
    if(original.points)s.points=original.points.map(p=>({...p,x:p.x+dx,y:p.y+dy}));
    if(original.labelPos)s.labelPos={...original.labelPos,x:original.labelPos.x+dx,y:original.labelPos.y+dy};
  }
  function stopRecordMove(commit){
    if(!recordMove)return;
    const m=recordMove;recordMove=null;
    const s=sourceRecord(m.id);
    if(!s)return;
    const moved=commit&&Math.hypot(m.dx,m.dy)*z()>=RECORD_COMMIT_SLOP;
    if(!moved)setRecordPosition(s,m.original,0,0);
    else{
      const h=historyFor(m.page);h.undo.push(m.before);if(h.undo.length>80)h.undo.shift();h.redo=[];
      updateHistoryButtons();persist();
    }
    render();
  }
  function stopRecordLabelMove(commit){
    if(!recordLabelMove)return;
    const m=recordLabelMove;recordLabelMove=null;
    const s=sourceRecord(m.id);if(!s)return;
    if(!commit||Math.hypot(m.dx,m.dy)*z()<RECORD_COMMIT_SLOP){
      if(m.previous)s.labelPos={...m.previous};else delete s.labelPos;
    }else{
      const h=historyFor(m.page);h.undo.push(m.before);if(h.undo.length>80)h.undo.shift();h.redo=[];
      // The field survey/photo label uses the same per-label edit clock.
      // An undo restores m.before without minting a new edit timestamp.
      s.labelPosEditedAt=Math.max(Date.now(),Number(s.labelPosEditedAt)||0)+1;
      updateHistoryButtons();persist();
    }
    render();
  }
  function cancelRecordInteraction(){
    clearRecordPress();
    if(recordMove)stopRecordMove(false);
    if(recordLabelMove)stopRecordLabelMove(false);
  }
  function bindRecordLabelHit(hit,id){
    hit.style.cursor='grab';hit.style.touchAction='none';hit.dataset.fieldRecordLabelId=id;
    hit.addEventListener('pointerdown',e=>{
      if(tool!=='pan'||gestureLock||(e.pointerType==='mouse'&&e.button!==0)||touchCount()>1)return;
      const shape=sourceRecord(id);if(!shape)return;
      cancelRecordInteraction();
      recordLabelMove={id,pointerId:e.pointerId,start:point(e),
        origin:recordLabelLayout(shape,z()),previous:shape.labelPos?{...shape.labelPos}:null,
        before:snapshotPage(),dx:0,dy:0,page:state.currentPage,drawingId:activeDrawingId};
      try{stageWrap.setPointerCapture(e.pointerId)}catch{}
      e.preventDefault();e.stopPropagation();selectRecord(id);
    });
  }
  function bindRecordHit(hit,id){
    hit.style.cursor='grab';hit.dataset.fieldRecordId=id;hit.style.touchAction='none';
    hit.addEventListener('pointerdown',e=>{
      if(tool!=='pan'||gestureLock||(e.pointerType==='mouse'&&e.button!==0)||touchCount()>1)return;
      cancelRecordInteraction();
      const request={id,pointerId:e.pointerId,x:e.clientX,y:e.clientY,start:point(e),
        page:state.currentPage,drawingId:activeDrawingId,timer:null};
      recordPress=request;
      request.timer=setTimeout(()=>{
        if(recordPress!==request||tool!=='pan'||gestureLock||touchCount()>1||
           currentView!=='editor'||state.currentPage!==request.page||activeDrawingId!==request.drawingId)return;
        const s=sourceRecord(id);if(!s)return;
        recordPress=null;
        recordMove={id,pointerId:e.pointerId,start:request.start,original:recordSpatialSnapshot(s),
          before:snapshotPage(),dx:0,dy:0,page:request.page,drawingId:request.drawingId};
        if(innerWidth<900)$('inspector')?.classList.remove('open');
        render();
      },RECORD_HOLD_MS);
      try{stageWrap.setPointerCapture(e.pointerId)}catch{}
      e.preventDefault();e.stopPropagation();
    });
  }

  function drawText(text,x,y,selectedNow,anchor='middle'){
    const fs=Math.max(11,14/z()),t=svgEl('text',{x,y,'font-size':fs,'text-anchor':anchor,'dominant-baseline':'middle',
      fill:selectedNow?'#1d4ed8':'#111827','font-weight':'700','paint-order':'stroke fill',stroke:'#fff','stroke-width':3/z(),'pointer-events':'none'});
    t.textContent=text;svg.appendChild(t);return t;
  }
  function drawRecordLabel(s,selectedNow,labels){
    const label=recordLabel(s),pos=recordLabelLayout(s,z());
    const t=drawText(label,pos.x,pos.y,selectedNow,pos.anchor),fontSize=Math.max(11,14/z());
    labels.push({s,selectedNow,label,pos,t,fontSize});
  }
  function recordLabelWidth({t,fontSize,label}){
    let textWidth=0;try{textWidth=t.getComputedTextLength?.()||0;}catch(_){}
    if(!(textWidth>0))textWidth=Math.max(fontSize,label.length*fontSize*.7);
    return textWidth;
  }
  function finishRecordLabel({s,selectedNow,pos,t,fontSize},textWidth){
    const left=pos.anchor==='end'?pos.x-textWidth:pos.anchor==='start'?pos.x:pos.x-textWidth/2;
    // The production DXF builder tags the first drawing pass. Late label
    // geometry inherits that ownership without changing any export grouping.
    const owner=t.dataset.dxfFieldRecordId;
    // A fine leader ends at the label edge instead of crossing its text.
    if(s.labelPos){
      const from=recordLeaderOrigin(s),pad=3/z();
      const x=Math.max(left-pad,Math.min(left+textWidth+pad,from.x));
      const y=Math.max(pos.y-fontSize*.62-pad,Math.min(pos.y+fontSize*.62+pad,from.y));
      const dx=x-from.x,dy=y-from.y,d=Math.hypot(dx,dy);
      if(d*z()>12){
        const radius=s.recordType==='photo'?PHOTO_CIRCLE_RADIUS:s.displayKind==='arrow'?1:SURVEY_POINT_RADIUS;
        const off=Math.min(radius/z(),d*.3);
        const line=svgEl('line',{x1:from.x+dx/d*off,y1:from.y+dy/d*off,
          x2:x,y2:y,stroke:selectedNow?'#2563eb':'#374151',
          'stroke-width':.8/z(),'stroke-linecap':'round','pointer-events':'none'});
        line.dataset.fieldRecordLeaderId=s.id;if(owner)line.dataset.dxfFieldRecordId=owner;svg.insertBefore(line,t);
      }
    }
    if(tool==='pan'){
      const coarse=(typeof matchMedia==='function'&&matchMedia('(any-pointer:coarse)').matches)||navigator.maxTouchPoints>0;
      const w=Math.max(textWidth+12/z(),(coarse?44:26)/z()),h=Math.max(fontSize+12/z(),(coarse?44:26)/z());
      const hit=svgEl('rect',{x:left+textWidth/2-w/2,y:pos.y-h/2,width:w,height:h,
        rx:5/z(),ry:5/z(),fill:'rgba(0,0,0,.001)','pointer-events':'all'});
      bindRecordLabelHit(hit,s.id);if(owner)hit.dataset.dxfFieldRecordId=owner;
      // Keep the same per-record stacking order even though all text widths
      // were read together: a later record still paints above this hit target.
      svg.insertBefore(hit,t.nextSibling);
    }
  }
  function drawPhotoRecord(s,labels){
    const p=normPoint(s.point||s.points?.[0]),end=photoEnd(p,s.angle,z()),selectedNow=s.id===selected||recordMove?.id===s.id;
    const color=selectedNow?'#2563eb':'#111827',r=PHOTO_CIRCLE_RADIUS/z(),head=8/z(),wing=5/z();
    const ux=Math.cos(s.angle||0),uy=Math.sin(s.angle||0),px=-uy,py=ux;
    const start={x:p.x+ux*(r+2/z()),y:p.y+uy*(r+2/z())};
    const neck={x:end.x-ux*head,y:end.y-uy*head};
    const line=svgEl('line',{x1:start.x,y1:start.y,x2:neck.x,y2:neck.y,stroke:color,'stroke-width':1.7/z(),'stroke-linecap':'round'});
    const tri=svgEl('polygon',{points:`${end.x},${end.y} ${neck.x+px*wing},${neck.y+py*wing} ${neck.x-px*wing},${neck.y-py*wing}`,fill:color});
    const circle=svgEl('circle',{cx:p.x,cy:p.y,r,fill:'#fff',stroke:color,'stroke-width':1.8/z()});
    for(const e of [line,tri,circle]){e.style.pointerEvents='none';svg.appendChild(e);}
    if(tool==='pan'){
      const hit=svgEl('line',{x1:p.x,y1:p.y,x2:end.x,y2:end.y,stroke:'rgba(0,0,0,.001)','stroke-width':24/z(),'pointer-events':'stroke'});
      bindRecordHit(hit,s.id);svg.appendChild(hit);
      const dotHit=svgEl('circle',{cx:p.x,cy:p.y,r:14/z(),fill:'rgba(0,0,0,.001)','pointer-events':'all'});
      bindRecordHit(dotHit,s.id);svg.appendChild(dotHit);
    }
    // The text has its own event target. Keep that above the broader marker
    // hit zones so the user can grab the actual letters near a camera circle.
    drawRecordLabel(s,selectedNow,labels);
  }
  function drawSurveyPoint(s,labels){
    const p=surveyPointFrom(s),selectedNow=s.id===selected||recordMove?.id===s.id,color=selectedNow?'#2563eb':'#334155',r=SURVEY_POINT_RADIUS/z();
    const outer=svgEl('circle',{cx:p.x,cy:p.y,r,fill:'#fff',stroke:color,'stroke-width':2.2/z()});
    const inner=svgEl('circle',{cx:p.x,cy:p.y,r:r*.35,fill:color,stroke:'none'});outer.style.pointerEvents=inner.style.pointerEvents='none';svg.append(outer,inner);
    if(tool==='pan'){
      const hit=svgEl('circle',{cx:p.x,cy:p.y,r:16/z(),fill:'rgba(0,0,0,.001)','pointer-events':'all'});bindRecordHit(hit,s.id);svg.appendChild(hit);
    }
    drawRecordLabel(s,selectedNow,labels);
  }
  function drawSurveyArrow(s,labels){
    const tail=normPoint(s.points?.[0]),tip=normPoint(s.points?.[1]),poly=surveyArrowPolygon(tail,tip,z());if(!poly.length)return;
    const selectedNow=s.id===selected||recordMove?.id===s.id,color=selectedNow?'#2563eb':'#334155';
    const arrow=svgEl('polygon',{points:poly.map(p=>p.x+','+p.y).join(' '),fill:'#fff',stroke:color,'stroke-width':2.4/z(),'stroke-linejoin':'round'});
    arrow.style.pointerEvents='none';svg.appendChild(arrow);
    if(tool==='pan'){
      const hit=svgEl('line',{x1:tail.x,y1:tail.y,x2:tip.x,y2:tip.y,stroke:'rgba(0,0,0,.001)','stroke-width':30/z(),'pointer-events':'stroke'});bindRecordHit(hit,s.id);svg.appendChild(hit);
    }
    // On outlined arrows the name starts near the shaft. Give its text hit
    // target priority while leaving the rest of the arrow draggable by hold.
    drawRecordLabel(s,selectedNow,labels);
  }
  function drawRecords(records){
    const labels=[];
    for(const s of records){
      if((s.page||1)!==state.currentPage)continue;
      const last=svg.lastElementChild;
      if(s.recordType==='photo')drawPhotoRecord(s,labels);
      else if(s.displayKind==='arrow')drawSurveyArrow(s,labels);
      else drawSurveyPoint(s,labels);
      for(let e=last?last.nextElementSibling:svg.firstElementChild;e;e=e.nextElementSibling)e.dataset.dxfFieldRecordId=s.id;
    }
    // SVG text measurements can force layout. Complete every text/geometry
    // write before reading any width, then add the same leaders and hit zones.
    // Re-measure on every render so zoom, font and label changes stay exact.
    const widths=labels.map(recordLabelWidth);
    labels.forEach((label,index)=>finishRecordLabel(label,widths[index]));
  }

  function renderRecordPreview(){
    render();if(!recordDraft)return;
    const a=recordDraft.start,b=recordDraft.current||a;
    if(recordDraft.tool==='field-photo'){
      const ang=angleFrom(a,b),end=photoEnd(a,ang,z()),color='#2563eb',r=PHOTO_CIRCLE_RADIUS/z();
      const c=svgEl('circle',{cx:a.x,cy:a.y,r,fill:'#fff',stroke:color,'stroke-width':1.8/z()});
      const l=svgEl('line',{x1:a.x,y1:a.y,x2:end.x,y2:end.y,stroke:color,'stroke-width':1.7/z(),'stroke-dasharray':`${5/z()} ${3/z()}`});svg.append(c,l);
    }else if(recordDraft.tool==='field-survey-point'){
      const c=svgEl('circle',{cx:a.x,cy:a.y,r:SURVEY_POINT_RADIUS/z(),fill:'#fff',stroke:'#2563eb','stroke-width':2.2/z()});svg.appendChild(c);
    }else if(recordDraft.tool==='field-survey-arrow'){
      const poly=surveyArrowPolygon(a,b,z());if(poly.length){const p=svgEl('polygon',{points:poly.map(q=>q.x+','+q.y).join(' '),fill:'#fff',stroke:'#2563eb','stroke-width':2.4/z(),'stroke-linejoin':'round'});svg.appendChild(p);}
    }
  }

  function pointerDown(e){
    if(!String(tool).startsWith('field-')||!state.sourceType||gestureLock)return;
    if(e.pointerType==='mouse'&&e.button!==0)return;
    const p=point(e);recordDraft={tool,pointerId:e.pointerId,start:p,current:p};
    try{stageWrap.setPointerCapture(e.pointerId)}catch{}
    e.preventDefault();e.stopImmediatePropagation();renderRecordPreview();
  }
  function pointerMove(e){
    if(!recordDraft||e.pointerId!==recordDraft.pointerId)return;
    if(gestureLock){recordDraft=null;return;}
    recordDraft.current=point(e);e.preventDefault();e.stopImmediatePropagation();renderRecordPreview();
  }
  function pointerUp(e){
    if(!recordDraft||e.pointerId!==recordDraft.pointerId)return;
    const d=recordDraft;recordDraft=null;const end=point(e),dist=Math.hypot(end.x-d.start.x,end.y-d.start.y);
    try{stageWrap.releasePointerCapture(e.pointerId)}catch{}
    e.preventDefault();e.stopImmediatePropagation();
    let s=null;
    if(d.tool==='field-photo'){
      if(dist<10/z()){render();alert('撮影位置から、写真を向けた方向へ少しドラッグしてください。');return;}
      s=createRecord({recordType:'photo',displayKind:'direction',point:d.start,points:[d.start,end],angle:angleFrom(d.start,end)});
      $('cameraInput')?.click();
    }else if(d.tool==='field-survey-point'){
      s=createRecord({recordType:'survey',displayKind:'point',point:d.start,points:[d.start,d.start]});
    }else if(d.tool==='field-survey-arrow'){
      if(dist<28/z()){render();alert('太矢印は、矢印の根元から調査位置（先端）までドラッグしてください。');return;}
      s=createRecord({recordType:'survey',displayKind:'arrow',points:[d.start,end]});
    }
    if(s)syncInspector();
  }

  function handleRecordLabelMove(e){
    if(!recordLabelMove||recordLabelMove.pointerId!==e.pointerId)return;
    if(gestureLock||touchCount()>1){stopRecordLabelMove(false);return;}
    const m=recordLabelMove,shape=sourceRecord(m.id);
    if(!shape||currentView!=='editor'||activeDrawingId!==m.drawingId||state.currentPage!==m.page){stopRecordLabelMove(false);return;}
    const p=point(e);m.dx=p.x-m.start.x;m.dy=p.y-m.start.y;
    if(Math.hypot(m.dx,m.dy)*z()>=RECORD_COMMIT_SLOP)
      shape.labelPos={x:m.origin.x+m.dx,y:m.origin.y+m.dy,anchor:m.origin.anchor};
    else if(m.previous)shape.labelPos={...m.previous};
    else delete shape.labelPos;
    if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();render();
  }
  function handleRecordMove(e){
    if(recordPress?.pointerId===e.pointerId){
      if(gestureLock||touchCount()>1||
         Math.hypot(e.clientX-recordPress.x,e.clientY-recordPress.y)>RECORD_HOLD_SLOP){
        clearRecordPress();
      }
    }
    if(!recordMove||recordMove.pointerId!==e.pointerId)return;
    if(gestureLock||touchCount()>1){stopRecordMove(false);return;}
    const s=sourceRecord(recordMove.id);
    if(!s||currentView!=='editor'||activeDrawingId!==recordMove.drawingId||state.currentPage!==recordMove.page){
      stopRecordMove(false);return;
    }
    const p=point(e);recordMove.dx=p.x-recordMove.start.x;recordMove.dy=p.y-recordMove.start.y;
    setRecordPosition(s,recordMove.original,recordMove.dx,recordMove.dy);
    if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();render();
  }
  function finishRecordInteraction(e,cancelled=false){
    if(recordLabelMove?.pointerId===e.pointerId){
      const commit=!cancelled&&!gestureLock&&touchCount()<=1;
      stopRecordLabelMove(commit);
      try{stageWrap.releasePointerCapture(e.pointerId)}catch{}
      if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();return true;
    }
    if(recordMove?.pointerId===e.pointerId){
      const canCommit=!cancelled&&!gestureLock&&touchCount()<=1;
      stopRecordMove(canCommit);
      try{stageWrap.releasePointerCapture(e.pointerId)}catch{}
      if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();return true;
    }
    if(recordPress?.pointerId===e.pointerId){
      const request=recordPress,within=Math.hypot(e.clientX-request.x,e.clientY-request.y)<=RECORD_HOLD_SLOP;
      clearRecordPress();
      try{stageWrap.releasePointerCapture(e.pointerId)}catch{}
      if(!cancelled&&within&&tool==='pan'&&currentView==='editor'&&
         activeDrawingId===request.drawingId&&state.currentPage===request.page&&sourceRecord(request.id)){
        selectRecord(request.id);
      }
      if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();return true;
    }
    return false;
  }

  function installEvents(){
    stageWrap.addEventListener('pointerdown',pointerDown,{capture:true,passive:false});
    stageWrap.addEventListener('pointermove',pointerMove,{capture:true,passive:false});
    stageWrap.addEventListener('pointermove',handleRecordLabelMove,{capture:true,passive:false});
    stageWrap.addEventListener('pointermove',handleRecordMove,{capture:true,passive:false});
    stageWrap.addEventListener('pointerup',pointerUp,{capture:true,passive:false});
    stageWrap.addEventListener('pointercancel',e=>{if(recordDraft?.pointerId===e.pointerId){recordDraft=null;render();}},{capture:true});
    window.addEventListener('pointerdown',e=>{
      if(recordDraft&&e.pointerType==='touch'&&e.pointerId!==recordDraft.pointerId){recordDraft=null;render();}
      if((recordPress&&e.pointerId!==recordPress.pointerId)||(recordMove&&e.pointerId!==recordMove.pointerId)||(recordLabelMove&&e.pointerId!==recordLabelMove.pointerId))cancelRecordInteraction();
    },{capture:true});
    window.addEventListener('pointerup',e=>finishRecordInteraction(e,false),{capture:true,passive:false});
    window.addEventListener('pointercancel',e=>finishRecordInteraction(e,true),{capture:true,passive:false});
    stageWrap.addEventListener('lostpointercapture',e=>{
      if(recordMove?.pointerId===e.pointerId){stopRecordMove(false);}
      if(recordLabelMove?.pointerId===e.pointerId){stopRecordLabelMove(false);}
      if(recordPress?.pointerId===e.pointerId)clearRecordPress();
    });
    window.addEventListener('blur',()=>{finishMemoEdit();cancelRecordInteraction();});
    window.addEventListener('pagehide',()=>{finishMemoEdit();cancelRecordInteraction();});
    document.addEventListener('visibilitychange',()=>{if(document.hidden){finishMemoEdit();cancelRecordInteraction();}});
  }

  installStyle();installToolbar();installModeModal();installInspector();installEvents();

  const oldRender=render;
  render=function(){
    memoRenderDepth++;
    try{
    const all=state.shapes||[],records=all.filter(isFieldRecord),normal=all.filter(s=>!isFieldRecord(s));
    let result;
    state.shapes=normal;
    try{result=oldRender.apply(this,arguments);}
    finally{state.shapes=all;}
    drawRecords(records);syncInspector();
    return result;
    }finally{memoRenderDepth--;}
  };

  const oldSelect=selectShape;
  selectShape=function(id){
    const s=state.shapes.find(x=>x.id===id);
    if(isFieldRecord(s)){selectRecord(id);return;}
    finishMemoEdit();
    const result=oldSelect.apply(this,arguments);syncInspector();return result;
  };

  // Commit before navigation/history replaces the selected record or drawing.
  // These are existing entry points; no background file or sync data is edited.
  for(const name of ['clearSelection','showProjects','showDrawings','openDrawing','undo','redo']){
    const original=root[name];if(typeof original!=='function')continue;
    root[name]=function(){finishMemoEdit();return original.apply(this,arguments);};
  }

  root.SentlogFieldRecords={...pure,selectRecord,syncInspector,hasPendingMemoEdit,isMemoEditing:hasPendingMemoEdit};
  if(typeof currentView!=='undefined'&&currentView==='editor')render();else syncInspector();
})(typeof window==='object'?window:globalThis);
