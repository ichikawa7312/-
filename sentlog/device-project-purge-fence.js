/* sentlog-device-project-purge-fence-v1: this device only; no cloud deletion. */
(function(root){
  'use strict';
  if(root.SentlogDeviceProjectPurgeFence?.version===1&&root.SentlogDeviceProjectPurgeFence?.stateVersion===2)return;
  const KEY='sentlogDeviceProjectPurgesV1',WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:',SYNC='sentlogCloudProjectSyncV2:';
  const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
  const validId=v=>typeof v==='string'&&v.length>0&&v.length<=512;
  const fail=(message,code='DEVICE_PROJECT_PURGE_BLOCKED')=>Object.assign(Error(message),{code});
  let cachedRaw,cache=[],departing=false;
  function read(){
    let raw;
    try{raw=root.localStorage.getItem(KEY);}catch{throw fail('端末の案件削除状態を読めないため、保存と同期を停止しました。','DEVICE_PROJECT_PURGE_STATE');}
    if(raw===cachedRaw)return cache;
    if(raw===null){cachedRaw=raw;cache=[];return cache;}
    try{
      if(raw.length>20000000)throw Error('oversize');
      const state=JSON.parse(raw);
      if(![1,2].includes(state?.version)||!state.projects||typeof state.projects!=='object'||Array.isArray(state.projects))throw Error('schema');
      const next=[];
      for(const [id,p]of Object.entries(state.projects)){
        if(!validId(id)||!p||p.localProjectId!==id||!['deleting','deleted'].includes(p.status)||typeof p.name!=='string'||
          !Array.isArray(p.drawingIds)||!p.drawingIds.every(validId)||
          (p.cloudProjectId!==undefined&&p.cloudProjectId!==null&&!validId(p.cloudProjectId))||
          (p.fileKeys!==undefined&&(!Array.isArray(p.fileKeys)||!p.fileKeys.every(k=>typeof k==='string'))))throw Error('entry');
        next.push(Object.freeze({...p,drawingIds:Object.freeze([...p.drawingIds]),...(p.fileKeys?{fileKeys:Object.freeze([...p.fileKeys])}:{})}));
      }
      cachedRaw=raw;cache=Object.freeze(next);return cache;
    }catch{throw fail('端末の案件削除状態を確認できないため、保存と同期を停止しました。「端末の案件データを削除」画面から状態を確認してください。','DEVICE_PROJECT_PURGE_STATE');}
  }
  function isBlocked(ref){
    const ids=typeof ref==='string'?[ref]:ref&&typeof ref==='object'?
      [ref.localProjectId,ref.client_key,ref.projectKey,ref.project_key,ref.id,ref.projectId,ref.project_id]:[];
    return read().some(p=>ids.some(id=>validId(id)&&(id===p.localProjectId||id===p.cloudProjectId)));
  }
  function assertReady(){
    if(read().some(p=>p.status==='deleting'))throw fail('端末の案件削除が途中です。「端末の案件データを削除」画面で続きを実行してください。完了するまで編集と同期を停止しています。','DEVICE_PROJECT_PURGE_PENDING');
    return true;
  }
  function assertProjectAllowed(ref){
    assertReady();
    if(isBlocked(ref))throw fail('この案件はこの端末から削除済みです。自動同期や取り込みで端末へ戻す処理を停止しています。');
    return true;
  }
  function filterWorkspace(ws){
    assertReady();
    if(!ws||!Array.isArray(ws.projects))throw fail('案件一覧を確認できません。','DEVICE_PROJECT_PURGE_WORKSPACE');
    return {...ws,projects:ws.projects.filter(p=>!isBlocked(p.id))};
  }
  function assertFileAllowed(key){
    assertReady();
    if(typeof key!=='string')return true;
    for(const p of read()){
      if(p.fileKeys?.includes(key)||p.drawingIds.some(id=>key==='background:'+id||key.startsWith('photo:'+id+':')||key.startsWith('dxf-raster:'+id+':')))
        throw fail('削除済み案件の図面・写真は、この端末へ再保存しません。');
    }
    return true;
  }
  function assertWritesAllowed(writes){
    assertReady();
    const marks=read();if(!marks.length)return true;
    for(const [key,value]of writes){
      if(value===null)continue;
      if(key===WS){
        let ws;try{ws=JSON.parse(value);}catch{throw fail('保存する案件一覧を確認できません。','DEVICE_PROJECT_PURGE_WORKSPACE');}
        if(!Array.isArray(ws?.projects))throw fail('保存する案件一覧を確認できません。','DEVICE_PROJECT_PURGE_WORKSPACE');
        for(const p of ws.projects)assertProjectAllowed(p.id);
      }else if(typeof key==='string'&&key.startsWith(DRAW)){
        if(marks.some(p=>p.drawingIds.includes(key.slice(DRAW.length))))throw fail('削除済み案件の図面記録は、この端末へ再保存しません。');
      }else if(typeof key==='string'&&key.startsWith(SYNC))assertProjectAllowed(key.slice(SYNC.length));
    }
    return true;
  }
  async function open(localProjectId=null){
    if(departing)return;
    departing=true;
    const priorImporting=root.sentlogImporting;
    root.sentlogImporting=true;
    try{
      // Never leave the editor while its durable save or a receiving job is active.
      if(typeof currentView!=='undefined'&&currentView==='editor'&&typeof persist==='function')persist();
      if(root.SentlogRecords?.ready){await root.SentlogRecords.settled();root.SentlogRecords.assertSafe();}
      await root.sentlogCloudIdle?.();await root.sentlogPdfRecoveryIdle?.();
      if(root.SentlogRecords?.ready){await root.SentlogRecords.settled();root.SentlogRecords.assertSafe();}
      root.location.assign('./device-project-purge.html'+(localProjectId?'?project='+encodeURIComponent(localProjectId):''));
    }catch(error){departing=false;root.sentlogImporting=priorImporting;throw error;}
  }
  function makeButton(project){
    const b=root.document.createElement('button');b.type='button';b.textContent='この端末の案件データを削除';
    b.dataset.deviceProjectPurge=project.id;
    b.onclick=async()=>{if(b.disabled)return;b.disabled=true;try{await open(project.id);}catch(e){root.alert(e.message);b.disabled=false;}};
    return b;
  }
  function installEntry(){
    if(!root.document)return;
    Promise.resolve(root.sentlogAppReady).then(()=>{
      const grid=root.document.getElementById('projectsGrid');if(!grid||root.document.getElementById('sentlogDevicePurgeOpen'))return;
      const box=root.document.createElement('div');box.style.cssText='margin:12px 0;display:flex;flex-wrap:wrap;gap:8px';
      const b=root.document.createElement('button');b.type='button';b.id='sentlogDevicePurgeOpen';b.textContent='端末の容量を空ける';
      b.style.cssText='min-height:44px;padding:10px 14px';
      b.onclick=async()=>{if(b.disabled)return;b.disabled=true;try{await open();}catch(e){root.alert(e.message);b.disabled=false;}};
      box.append(b);grid.before(box);
    }).catch(()=>{});
  }
  const api={version:1,stateVersion:2,key:KEY,read,isBlocked,assertReady,assertProjectAllowed,filterWorkspace,assertWritesAllowed,assertFileAllowed,makeButton,open,installEntry};
  if(typeof module==='object'&&module.exports)module.exports=api;
  root.SentlogDeviceProjectPurgeFence=api;
})(typeof window==='undefined'?globalThis:window);
