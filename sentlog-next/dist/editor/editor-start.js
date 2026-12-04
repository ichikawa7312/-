/* This file runs after the published Sentlog drawing tools. Keep their
 * coordinates, shape and photo IDs, and the editor's in-progress gestures. */
(() => {
  'use strict';

  const api = window.ArkField;
  const livePhotos = new Set();
  const retryBatches = new Set();
  const gestures = new Set();
  let disposing = false, loaded = false, nativeTarget = null;
  const status = text => { const el = $('photoStatus'); if (el) el.textContent=text; };
  const errorText = err => err?.message || '処理を完了できませんでした。';

  function captureTarget() {
    if (!loaded || disposing || !activeDrawingId || !activeProjectId) return null;
    const record = state.shapes.find(x => x.id === selected);
    if (!record) return null;
    return {projectId:activeProjectId,drawingId:activeDrawingId,recordId:record.id,
      ownerId:api.session.owner || '',drawingName:getDrawingMeta()?.name,
      recordLabel:record.autoLabel || record.type || '記録'};
  }

  function prepareCapture(target) {
    if (!target?.recordId || target.drawingId !== activeDrawingId || target.projectId !== activeProjectId)
      throw Error('撮影先の記録を選んでください。');
    return {target:{...target},ids:[],time:Date.now(),names:[],committed:[]};
  }

  function currentRecord(target) {
    if (disposing || target.projectId !== activeProjectId || target.drawingId !== activeDrawingId)
      throw Error('撮影時の図面を開いてください。');
    const record = state.shapes.find(x => x.id === target.recordId);
    if (!record || record.deletedAt) throw Error('撮影先の記録を確認できません。');
    return record;
  }

  // Register each media item against the record selected before opening the
  // camera, even if the person changes selections while the chooser is open.
  async function saveCameraFiles(files,intent) {
    if (!files?.length) return [];
    const {target} = intent;
    const outcomes = [];
    for (let index=0; index<files.length; index++) {
      if (intent.committed[index]) {
        outcomes.push({photoId:intent.ids[index],status:'attached',originalSaved:true});
        continue;
      }
      const file=files[index];
      if (!file || !file.size) throw Error('写真が空です。');
      currentRecord(target);
      const photoId = intent.ids[index] ||= crypto.randomUUID();
      const name = intent.names[index] ||= (file.name || '写真.jpg');
      const time = intent.time + index;
      // The host commits the original, light copy, association and send queue
      // to local storage. No cloud upload is awaited by the shutter.
      await api.retry(); // Commit the selected shape before its first photo.
      const result = await api.host.writePhoto(photoId,file,{
        original:true,name,drawingId:target.drawingId,recordId:target.recordId,createdAt:time
      });
      const record = currentRecord(target);
      record.photos ||= [];
      if (!record.photos.some(p => p.id === photoId)) {
        pushHistory();
        record.photos.push({
          id:photoId,name:result?.name || name,type:result?.type || 'image/jpeg',
          size:result?.size,createdAt:time
        });
        persist();
      }
      await api.retry();
      intent.committed[index] = true;
      outcomes.push({photoId,status:'attached',originalSaved:true});
      if (selected === target.recordId) {
        // Rendering a preview never delays subsequent shots.
        Promise.resolve(renderSelectedPhotos()).catch(err => status(errorText(err)));
      }
    }
    return outcomes;
  }

  function register(files,intent) {
    const operation = saveCameraFiles(Array.from(files),intent || prepareCapture(captureTarget()));
    livePhotos.add(operation);
    operation.finally(() => { livePhotos.delete(operation); void api.refresh(); }).catch(()=>{});
    return operation;
  }

  window.SentlogOriginalPhotos = {
    getOriginal:(drawingId,photoId) => api.original(drawingId,photoId)
  };
  window.SentlogCollaborationPhotos = {
    captureTarget,prepareCapture,register,
    cancelCapture(){},
    get ready() { return loaded; }
  };
  function showFailedImport(batch,err) {
    if (!retryBatches.has(batch)) retryBatches.add(batch);
    batch.panel?.remove();
    const box = document.createElement('section');
    box.setAttribute('role','alert');
    const detail = document.createElement('p');
    detail.textContent = '未保存の写真があります。'+errorText(err);
    box.append(detail);
    const retry = document.createElement('button');
    retry.type='button'; retry.textContent='写真の保存を再試行';
    retry.onclick=() => { void runImport(batch); };
    box.append(retry);
    for (const [i,file] of batch.files.entries()) {
      if (batch.intent.committed[i] || !file) continue;
      const download = document.createElement('button');
      download.type='button'; download.textContent=(file.name || '撮影写真')+' の原本を書き出す';
      download.onclick=() => {
        const url=URL.createObjectURL(file), link=document.createElement('a');
        link.href=url; link.download=file.name || '撮影写真.jpg';
        document.body.append(link); link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
        batch.exported.add(i);
        confirmSaved.hidden=batch.files.some((f,n)=>f && !batch.intent.committed[n] && !batch.exported.has(n));
      };
      box.append(download);
    }
    const confirmSaved = document.createElement('button');
    confirmSaved.type='button';confirmSaved.textContent='書き出した原本の保存を確認した';
    confirmSaved.hidden=batch.files.some((f,n)=>f && !batch.intent.committed[n] && !batch.exported.has(n));
    confirmSaved.onclick=() => {
      if (!window.confirm('書き出した原本を保存先で確認しましたか？ この写真の再試行を終了します。')) return;
      retryBatches.delete(batch);box.remove();batch.files.length=0;
    };
    box.append(confirmSaved);
    const anchor=$('photoStatus');
    if (anchor) anchor.after(box); else document.body.append(box);
    batch.panel=box;
  }
  async function runImport(batch) {
    if (batch.running) return;
    batch.running=true;
    try {
      status('写真を保存中…');
      const result=await register(batch.files,batch.intent);
      retryBatches.delete(batch);batch.panel?.remove();batch.files.length=0;
      status(result.length+'枚を端末に保存しました。');
    } catch (err) {
      // Keep any native-camera original that has no durable association.
      // Completed files may be released. Retrying uses the same photo IDs.
      for (let i=0;i<batch.files.length;i++) if (batch.intent.committed[i]) batch.files[i]=null;
      status('写真を保存できませんでした。'+errorText(err));
      showFailedImport(batch,err);
    } finally { batch.running=false; }
  }
  addPhotosToSelected = async function(files,intent) {
    const target=intent || nativeTarget || (files?.length && prepareCapture(captureTarget()));
    nativeTarget=null;
    if (!files?.length) return;
    await runImport({files:Array.from(files),intent:target,exported:new Set()});
  };

  for (const inputId of ['cameraInput','photoInput']) {
    document.getElementById(inputId)?.addEventListener('click',() => {
      const target = captureTarget();
      nativeTarget = target ? prepareCapture(target) : null;
    },true);
  }

  function isInteracting() {
    return !loaded || disposing || !!(gestures.size || drawing || panStart || labelDrag ||
      activeTouches.size || livePhotos.size || window.SentlogContinuousCamera?.isOpen() ||
      window.SentlogDrawingMemos?.isEditing?.() || window.SentlogFieldRecords?.hasPendingMemoEdit?.() ||
      document.activeElement?.matches('textarea,input:not([type=button]):not([type=file]),[contenteditable="true"]') ||
      document.querySelector('.sl-collab-dialog:not([hidden]),.ledger-overlay'));
  }

  function applyRemote(canonical) {
    // Page/pan/zoom are local view state. A sync on another device must not
    // navigate this one, clear its PDF canvas or move a pen stroke.
    const prior = state;
    const view = {currentPage:state.currentPage,width:state.width,height:state.height};
    const next = {...freshDrawingState(api.session.project.name),...canonical,...view};
    const sameContent = Object.keys({...next,...prior}).every(key =>
      key === '_ark' || JSON.stringify(next[key]) === JSON.stringify(prior[key]));
    if (sameContent) {
      state._ark = canonical._ark;
      return state;
    }
    const pageKey = String(view.currentPage);
    const rotated = (prior.pageRotations?.[pageKey] || 0) !== (next.pageRotations?.[pageKey] || 0);
    state = next;
    state.shapes ||= [];
    rebuildNumberingState();
    // A history snapshot predating a peer edit must not later remove its data.
    clearAllHistory();
    const current = state.shapes.find(x => x.id === selected);
    if (current) {
      const panel = $('inspector'), wasOpen = panel?.classList.contains('open');
      selectShape(current.id);
      if (!wasOpen) panel?.classList.remove('open');
    } else {
      selected = null;
      setSelectionControls(); render(); renderSelectedPhotos();
    }
    updateScaleStatus(); updateRotationUI(); updatePageUI();
    if (rotated && pdfDoc) {
      const keepSelection = selected;
      void renderPdfPage(view.currentPage,{persist:false}).then(ok => {
        if (ok && keepSelection && state.shapes.some(s => s.id === keepSelection)) selectShape(keepSelection);
      }).catch(err => showError('図面の回転表示を更新できません。'+errorText(err)));
    }
    return state;
  }

  async function close() {
    if (window.SentlogContinuousCamera?.isOpen() && !(await window.SentlogContinuousCamera.close()))
      throw Error('撮影した写真の保存を完了してください。');
    if (livePhotos.size) await Promise.all([...livePhotos]);
    if (retryBatches.size) throw Error('未保存の写真を再試行するか、原本を書き出して保存先を確認してください。');
    if (loaded && currentView === 'editor') persist();
    await api.retry();
  }

  async function requestClose() {
    if (disposing) return;
    try {
      await close();
      disposing = true;
      await api.host.close();
      api.release();
    } catch (err) {
      disposing = false;
      api.report(err);
    }
  }

  Object.assign(api,{close,requestClose});
  function onInteractionEnd(event) {
    if (event.pointerId != null) gestures.delete(event.pointerId);
    setTimeout(() => { void api.refresh(); },0);
  }
  window.addEventListener('pointerdown',ev => gestures.add(ev.pointerId),true);
  window.addEventListener('pointerup',onInteractionEnd,true);
  window.addEventListener('pointercancel',onInteractionEnd,true);
  window.addEventListener('blur',event => {if (event.target === window) gestures.clear();},true);
  window.addEventListener('focusout',onInteractionEnd);
  window.addEventListener('sentlog-camera-visibility',onInteractionEnd);
  window.addEventListener('beforeunload',ev => {
    if (api.pending || livePhotos.size || retryBatches.size) {ev.preventDefault();ev.returnValue='';}
  });
  window.addEventListener('pagehide',event => { if (!event.persisted) api.release(); });
  $('navBackBtn').onclick = requestClose;

  (async () => {
    const session = await api.init();
    workspace = JSON.parse(SentlogRecords.getItem(WORKSPACE_KEY));
    if (!workspace.projects[0].damageNamesV1 && session.state?.arkDamageNames)
      workspace.projects[0].damageNamesV1 = session.state.arkDamageNames;
    await openDrawing(session.project.id,session.item.hash);
    await api.settled();
    loaded = true;
    await api.watch(applyRemote,isInteracting);
    api.ready();
  })().catch(err => {
    const error = document.getElementById('errorBanner');
    if (error) {error.style.display='block';error.textContent='図面を開けませんでした。'+errorText(err);}
    else document.body.append(document.createTextNode('図面を開けませんでした。'+errorText(err)));
  });
})();
