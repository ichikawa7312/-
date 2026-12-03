/* Offering this scoped notice sends nothing. Explicit recovery retains the
 * original data, and a changed account/selection invalidates every callback. */
(function(root){
  'use strict';
  const labels={
    'protecting-input':'未送信の入力を復旧用の控えに保存しています',
    'checking-files':'元の図面・写真と保存履歴を照合しています',
    sending:'この案件の未送信の変更を共有先に保存しています',
    handover:'保存結果を確認して、この案件の接続先を切り替えています',
    resuming:'この案件の通常の同期と画面への反映を確認しています',
    'checking-source':'復旧する案件と保存済みの原本を確認しています',
    'protecting-wal':'未送信の入力を復旧用の控えに保存しています',
    'checking-history':'共有先で受理された変更履歴を照合しています',
    'sending-batch':'この案件の未送信の変更を共有先に保存しています',
    'checking-receipt':'共有先への保存結果を読み直して確認しています',
    'saving-current':'照合した記録を現在の端末登録に保存しています',
    'switching-binding':'保存結果を確認して、この案件の接続先を切り替えています',
    'resuming-sync':'この案件の通常の同期と画面への反映を確認しています',
    'protecting-source':'元の記録と未送信の変更を保護しています',
    'reading-source':'端末に保存した入力を確認しています',
    'replaying-wal':'未送信の入力を復旧用の控えに反映しています',
    'preparing-batch':'保存する変更のまとまりを確認しています',
    'verifying-batch':'共有先への保存結果を確認しています',
    cutover:'この案件の接続先を切り替えています'
  };
  function create({document:doc=root.document,runtime,currentContext,readBinding,projectName=cp=>cp.name||'案件',
    subscribeContext=()=>()=>{}}={}){
    if(!doc||typeof runtime?.recoverHistoricProject!=='function'||typeof runtime?.sync!=='function'||
      typeof currentContext!=='function'||typeof readBinding!=='function')throw Error('案件の復旧操作を読み込めません');
    let host,title,message,start,stop,dismiss,entry=null,serial=0,disposed=false;
    const el=(tag,text)=>{const node=doc.createElement(tag);if(text!==undefined)node.textContent=text;return node;};
    const button=(id,text,handler)=>{const node=el('button',text);node.id=id;node.type='button';node.onclick=handler;
      node.style.cssText='min-height:44px;padding:8px 12px;white-space:normal';return node;};
    const stamp=()=>{const value=currentContext();return value&&{ownerId:value.ownerId,deviceId:value.deviceId,
      generation:value.generation,projectSelection:value.projectSelection??null};};
    const same=(a,b)=>a&&b&&['ownerId','deviceId','generation','projectSelection'].every(key=>a[key]===b[key]);
    function bindingMode(cp,context){let binding;try{binding=readBinding(cp);}catch{return null;}
      if(!binding||binding.phase!=='active'||binding.localProjectId!==cp.client_key||
        binding.scope?.ownerId!==context.ownerId||binding.scope?.projectId!==cp.id)return null;
      return binding.scope.deviceId===context.deviceId?'sync':'recovery';}
    function valid(selected){return !disposed&&entry===selected&&same(selected.context,stamp());}
    function setup(){
      if(host)return;
      host=el('section');host.id='sentlogDeviceRecoveryNotice';host.hidden=true;
      host.setAttribute('aria-labelledby','sentlogDeviceRecoveryTitle');
      host.style.cssText='margin:12px 0;padding:14px;border:1px solid #b7791f;border-radius:10px;background:#fffbeb;color:#172033;overflow-wrap:anywhere';
      title=el('h3');title.id='sentlogDeviceRecoveryTitle';title.style.cssText='margin:0 0 8px;font-size:17px';
      const description=el('p','以前の端末登録に残った変更を照合し、この案件の同期を現在の端末登録へ引き継ぎます。元の記録・図面・写真と未送信の履歴は保持します。');
      description.style.cssText='line-height:1.6;margin:8px 0';
      message=el('p');message.id='sentlogDeviceRecoveryStatus';message.setAttribute('role','status');message.setAttribute('aria-live','polite');
      message.style.cssText='line-height:1.6;margin:8px 0;white-space:pre-wrap';
      const actions=el('div');actions.style.cssText='display:flex;gap:8px;flex-wrap:wrap;margin-top:12px';
      start=button('sentlogDeviceRecoveryStart','この案件の同期を復旧',run);
      stop=button('sentlogDeviceRecoveryStop','中断',abort);stop.hidden=true;
      dismiss=button('sentlogDeviceRecoveryDismiss','閉じる',clear);
      actions.append(start,stop,dismiss);host.append(title,description,message,actions);
      const details=doc.getElementById('sentlogCloudDetails');if(details?.parentNode)details.after(host);else doc.body.append(host);
    }
    function render(){
      if(!host||!entry){if(host)host.hidden=true;return;}
      if(!valid(entry)){clear();return;}
      const running=entry.phase==='running'||entry.phase==='stopping';host.hidden=false;
      title.textContent='「'+entry.name+'」の同期を復旧';message.textContent=entry.message;
      start.hidden=entry.phase==='complete';start.disabled=running;
      start.textContent=entry.phase==='offered'?'この案件の同期を復旧':entry.mode==='sync'?'この案件の同期を再開':'復旧を再試行';
      stop.hidden=!running||entry.mode==='sync';stop.disabled=entry.phase==='stopping';dismiss.hidden=running;
      host.setAttribute('aria-busy',String(running));
    }
    function clear(){const previous=entry;entry=null;serial++;previous?.controller?.abort();if(host)host.hidden=true;}
    function changed(){if(entry&&!same(entry.context,stamp()))clear();}
    function abort(){if(!entry||entry.phase!=='running')return;entry.phase='stopping';entry.controller.abort();
      entry.message='中断しています。送信済みの要求と元の記録を保持し、次回は保存結果の確認から再開します。';render();}
    async function run(){
      const selected=entry;if(!selected||!valid(selected)||['running','stopping','complete'].includes(selected.phase))return;
      const mode=bindingMode(selected.project,selected.context);
      if(!mode){selected.phase='error';selected.message='この案件の保存先が変わりました。案件を開き直して同期状況を確認してください。';render();return;}
      selected.mode=mode;selected.phase='running';selected.controller=new AbortController();
      const token=++serial;selected.token=token;selected.message=mode==='sync'?labels['resuming-sync']:labels['checking-source'];render();
      const current=()=>valid(selected)&&selected.token===token;
      const onProgress=detail=>{
        if(!current()||selected.phase!=='running'||selected.controller?.signal.aborted||
          detail?.localProjectId&&detail.localProjectId!==selected.project.client_key||detail?.projectId&&detail.projectId!==selected.project.id)return;
        const phase=detail?.phase||detail?.status;
        if(labels[phase])selected.message=labels[phase];
        else if(typeof detail?.message==='string'&&phase!=='complete')selected.message=detail.message.slice(0,1200);
        if(Number.isSafeInteger(detail?.verifiedBatches)&&detail.verifiedBatches>=0)
          selected.message+='\n保存結果を確認した処理：'+detail.verifiedBatches+' 件';
        render();
      };
      try{
        const result=mode==='recovery'?await runtime.recoverHistoricProject(selected.project,{signal:selected.controller.signal,onProgress}):
          await runtime.sync(selected.project,{confirmation:true});
        if(!current())return;
        if(selected.controller.signal.aborted){selected.phase='paused';selected.mode=bindingMode(selected.project,selected.context)||selected.mode;
          selected.message='中断しました。元の記録と保存済みの復旧要求を保持しています。再試行すると保存結果を確認して続けます。';render();return;}
        const completed=mode==='recovery'?result?.bindingHandedOver===true&&result.syncResumed===true:
          result?.enabled===true&&result.pending===0&&result.applied===true&&result.deferred===false;
        if(completed){selected.phase='complete';selected.message='この案件の接続切替と通常の同期・画面への反映を確認しました。';}
        else{selected.phase='paused';selected.mode=bindingMode(selected.project,selected.context)||selected.mode;
          selected.message=result?.bindingHandedOver===true?'端末の接続先を切り替えました。通常の同期と画面への反映はまだ確認できていません。':
            '復旧の完了をまだ確認できていません。保存済みの処理を保持しています。';
          if(result?.resumeError?.message)selected.message+='\n'+String(result.resumeError.message).slice(0,1200);}
        render();
      }catch(error){if(!current())return;
        selected.phase=selected.controller.signal.aborted?'paused':'error';selected.mode=bindingMode(selected.project,selected.context)||selected.mode;
        selected.message=selected.controller.signal.aborted?'中断しました。元の記録と保存済みの復旧要求を保持しています。再試行すると保存結果を確認して続けます。':
          '復旧を完了できませんでした。原本と保存済みの処理は保持しています。\n'+String(error?.message||error).slice(0,1200);render();
      }finally{if(current())selected.controller=null;}
    }
    const unsubscribe=subscribeContext(changed),onSelection=event=>{if(event?.target?.id==='sentlogSyncProjectSelect')changed();};
    doc.addEventListener?.('change',onSelection);root.addEventListener?.('storage',changed);
    return Object.freeze({version:1,
      offer(cp){
        if(disposed||!cp?.id||!cp.client_key||cp.status&&cp.status!=='active')return false;
        changed();const context=stamp();
        if(!context?.ownerId||!context.deviceId||!Number.isSafeInteger(context.generation)||bindingMode(cp,context)!=='recovery')return false;
        if(entry&&['running','stopping'].includes(entry.phase))return entry.project.id===cp.id;
        if(entry&&entry.project.id===cp.id&&entry.project.client_key===cp.client_key&&same(entry.context,context))return true;
        entry={project:{...cp},context,name:String(projectName(cp)||'案件'),phase:'offered',mode:'recovery',
          message:'下のボタンで、この案件の保存内容の照合と復旧を開始します。',token:++serial,controller:null};
        setup();render();return true;
      },clear,refresh:changed,dispose(){clear();disposed=true;unsubscribe?.();doc.removeEventListener?.('change',onSelection);root.removeEventListener?.('storage',changed);host?.remove();}
    });
  }
  const api=Object.freeze({version:1,create});
  if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogDeltaRecoveryUI=api;
})(typeof window!=='undefined'?window:globalThis);
