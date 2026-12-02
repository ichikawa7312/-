/* Project frozen editor intents into a private in-memory replica. The source
 * store, binding, claims, WAL and file bytes are never written or acknowledged.
 * The recovery session persists the resulting exact request before any send. */
(function(root){
  'use strict';
  const D=root.SentlogDeltaSyncCore||(typeof module==='object'&&module.exports?require('./delta-sync-core.js'):null);
  const B=root.SentlogDeltaAppBridge||(typeof module==='object'&&module.exports?require('./delta-sync-app-bridge.js'):null);
  const C=root.SentlogRecordCollaboration||(typeof module==='object'&&module.exports?require('./record-collaboration.js'):null);
  const fields=['ownerId','projectId','deviceId'],copy=x=>root.structuredClone(x);
  const same=(a,b)=>a&&b&&fields.every(k=>a[k]===b[k]);
  function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
  async function digest(value){
    return [...new Uint8Array(await root.crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(C.canonical(value)))))].map(x=>x.toString(16).padStart(2,'0')).join('');
  }
  async function projectClaims({sourceState,claims,oldScope,localProjectId,validate,signal}={}){
    need(typeof validate==='function'&&Array.isArray(claims)&&claims.length<=10000,
      'RECOVERY_SHADOW_CONFIG','端末内の入力を照合する方法がありません');
    const check=()=>{need(!signal?.aborted,'RECOVERY_SHADOW_CANCELLED','復旧の入力照合を中止しました');
      need(validate()!==false,'RECOVERY_SHADOW_CHANGED','復旧中に保存先が変わりました');};
    check();D.validateState(sourceState,oldScope,true);
    const original=copy(sourceState),frozen=copy(claims),requiredRecords={};
    let state=copy(original),previous=-1,normalizedAfter=null;
    const seen=new Set();
    for(const claim of frozen){
      need(claim?.version===1&&claim.kind==='claim'&&same(claim.scope,oldScope)&&claim.localProjectId===localProjectId&&
        typeof claim.id==='string'&&claim.id.length>0&&claim.id.length<=450&&
        Array.isArray(claim.rowIds)&&claim.rowIds.length>0&&new Set(claim.rowIds).size===claim.rowIds.length&&
        Number.isSafeInteger(claim.throughSeq)&&claim.throughSeq>previous&&claim.actor?.deviceId===oldScope.deviceId&&
        Number.isFinite(claim.at)&&claim.at>=0&&!claim.archiveRestore,
        'RECOVERY_SHADOW_CLAIM','復旧する入力の順序と保存履歴を確認できません');
      for(const id of claim.rowIds){need(typeof id==='string'&&!seen.has(id),
        'RECOVERY_SHADOW_CLAIM','同じ入力が複数の復旧要求に含まれています');seen.add(id);}
      previous=claim.throughSeq;
    }
    const store={getScope:()=>copy(oldScope),read:async()=>{check();return copy(state);},
      write:async next=>{check();D.validateState(next,oldScope,true);state=copy(next);}};
    const prohibited=async()=>{throw Object.assign(Error('Shadow projection cannot send'),{code:'RECOVERY_SHADOW_NETWORK'});};
    const replica=D.createReplica({...oldScope,store,transport:{online:()=>false,
      getCapabilities:()=>({atomicGroups:true}),push:prohibited,pushGroup:prohibited,list:prohibited}});
    const bridge=B.createBridge({replica,scope:oldScope,localProjectId,currentScope:()=>{check();return copy(oldScope);}});
    const projected=[];
    try{
      for(const claim of frozen){
        check();let ordinal=0;
        const plan=await bridge.prepare({before:claim.before,after:claim.after,operation:claim.operation,
          actor:claim.actor,at:claim.at,operationId:claim.id,groupId:claim.id+':group',
          idFactory:()=>claim.id+':'+(++ordinal),replay:true,replayBaseline:claim.replayBaseline,
          beforeRecords:claim.metadataRecords,metadataRecords:claim.metadataRecords});check();
        need(plan.ready,'RECOVERY_SHADOW_REVIEW',(plan.issues||[]).map(x=>x.message).join(' / ')||'端末内の入力を履歴に反映できません');
        const result=await bridge.commit(plan);check();
        for(const change of plan.changes||[])requiredRecords[D.keyOf(change.drawingId,change.after.id)]=copy(change.after);
        normalizedAfter=copy(result.normalizedAfter||result.projection);
        projected.push({claimId:claim.id,throughSeq:claim.throughSeq,rowIds:copy(claim.rowIds),
          normalizedAfter:copy(normalizedAfter)});
      }
      const shadow=await replica.snapshot();check();
      for(const [key,record] of Object.entries(original.records)){
        const parts=JSON.parse(key);need(shadow.records[key],'RECOVERY_SHADOW_SOURCE','元の記録が復旧控えにありません');
        D.diffRecord(record,shadow.records[key],{eventId:'recovery-shadow-source',drawingId:parts[0],projectId:oldScope.projectId,deviceId:oldScope.deviceId});
      }
      const result={version:1,kind:'sentlog-recovery-shadow',oldScope:copy(oldScope),localProjectId,
        sourceSha256:await digest(original),claimsSha256:await digest(frozen),shadowSha256:await digest(shadow),
        state:copy(shadow),claims:frozen,projected,requiredRecords,normalizedAfter,
        throughSeq:frozen.length?frozen[frozen.length-1].throughSeq:null,sourceRetained:true,ackAuthorized:false};
      check();return result;
    }finally{bridge.close();replica.close();}
  }
  // Each projection is immutable. The head is a compare-and-swap pointer, so
  // another tab cannot silently substitute the revision IDs of a pending send.
  function createLedger({indexedDB,oldScope,scope,localProjectId,baselineId,currentScope,authGeneration}={}){
    need(indexedDB?.open&&typeof currentScope==='function'&&typeof authGeneration==='function'&&
      oldScope?.ownerId===scope?.ownerId&&oldScope?.projectId===scope?.projectId&&oldScope?.deviceId!==scope?.deviceId,
      'RECOVERY_SHADOW_CONFIG','復旧控えの保存先を確認できません');
    const generation=authGeneration(),key=JSON.stringify([scope.ownerId,scope.projectId,oldScope.deviceId,scope.deviceId,localProjectId,baselineId]);
    let closed=false;
    const check=()=>need(!closed&&authGeneration()===generation&&same(currentScope(),scope),
      'RECOVERY_SHADOW_CHANGED','復旧控えの保存中にログインまたは端末が変わりました');
    async function open(create){
      check();const name='sentlog-recovery-shadow-v1';
      need(typeof indexedDB.databases==='function','RECOVERY_SHADOW_STORAGE','復旧控えの保存領域を確認できません');
      const all=await indexedDB.databases();check();
      if(!all.some(x=>x.name===name)&&!create)return null;
      return new Promise((resolve,reject)=>{
        let failed=false;const q=indexedDB.open(name,1),fail=e=>{failed=true;reject(e);};
        q.onupgradeneeded=()=>{if(!create||q.oldVersion>0){q.transaction.abort();return;}
          q.result.createObjectStore('stages',{keyPath:'id'});q.result.createObjectStore('heads');};
        q.onerror=()=>fail(q.error||Error('Recovery shadow storage open failed'));
        q.onblocked=()=>fail(Object.assign(Error('Recovery shadow storage blocked'),{code:'RECOVERY_SHADOW_STORAGE'}));
        q.onsuccess=()=>{const db=q.result;if(failed){db.close();return;}
          try{check();need(db.objectStoreNames.contains('stages')&&db.objectStoreNames.contains('heads'),
            'RECOVERY_SHADOW_STORAGE','復旧控えの保存形式が一致しません');db.onversionchange=()=>db.close();resolve(db);}
          catch(e){db.close();fail(e);}};
      });
    }
    async function transaction(write,action){
      const db=await open(write);if(!db)return null;
      try{return await new Promise((resolve,reject)=>{
        let tx,result,error;
        try{check();tx=db.transaction(['stages','heads'],write?'readwrite':'readonly',write?{durability:'strict'}:undefined);
          if(write)need(tx.durability==='strict','RECOVERY_SHADOW_DURABILITY','復旧控えの保存保証を確認できません');}
        catch(e){if(tx)try{tx.abort();}catch{}reject(e);return;}
        const abort=e=>{error=e;try{tx.abort();}catch{}},watch=(q,fn)=>{q.onsuccess=()=>{try{check();fn(q.result);}catch(e){abort(e);}};};
        tx.oncomplete=()=>{try{check();resolve(copy(result));}catch(e){reject(e);}};
        tx.onabort=()=>reject(error||tx.error||Error('Recovery shadow storage aborted'));tx.onerror=()=>{};
        try{action({stages:tx.objectStore('stages'),heads:tx.objectStore('heads'),watch,set:x=>{result=x;}});}catch(e){abort(e);}
      });}finally{db.close();}
    }
    async function current(){
      const row=await transaction(false,({stages,heads,watch,set})=>watch(heads.get(key),head=>{
        if(!head){set(null);return;}watch(stages.get(head.id),value=>{need(value&&value.revision===head.revision,
          'RECOVERY_SHADOW_STORAGE','復旧控えの保存記録がありません');set(value);});}));
      if(row){need(row.version===1&&row.projectKey===key&&row.id===await digest(row.payload),
        'RECOVERY_SHADOW_STORAGE','保存済みの復旧控えが変わっています');check();}
      return row||null;
    }
    async function prepare({source,preview,signal}={}){
      check();need(!signal?.aborted&&source?.envelope?.state&&typeof source.sha256==='string'&&
        preview?.kind==='sentlog-recovery-claims-preview'&&same(preview.scope,oldScope)&&preview.localProjectId===localProjectId&&
        Array.isArray(preview.claims)&&preview.bindingId&&Number.isSafeInteger(preview.sourceRevision)&&Number.isSafeInteger(preview.clock),
        'RECOVERY_SHADOW_PREVIEW','保存済み入力の照合結果がありません');
      const prior=await current();check();
      if(prior)need(prior.payload.sourceEnvelopeSha256===source.sha256&&prior.payload.bindingId===preview.bindingId,
        'RECOVERY_SHADOW_SOURCE','元の保存履歴が変わりました。保存済み復旧要求を保持しています');
      const evidence=new Map((preview.rowEvidence||[]).map(row=>[row.id,row]));
      for(const row of prior?.payload.rowEvidence||[])need(C.equal(row,evidence.get(row.id)),
        'RECOVERY_SHADOW_SOURCE','復旧控えに保存した入力の元の内容が変わっています');
      const previous=prior?.payload.shadow;
      if(previous&&previous.throughSeq!==null)need(preview.afterSeq===previous.throughSeq,
        'RECOVERY_SHADOW_PREVIEW','保存済み入力の続きから照合してください');
      const projected=await projectClaims({sourceState:previous?.state||source.envelope.state,claims:preview.claims,
        oldScope,localProjectId,validate:()=>{check();return !signal?.aborted;},signal});check();
      const claims=[...(previous?.claims||[]),...projected.claims],rows=claims.flatMap(c=>c.rowIds);
      need(new Set(rows).size===rows.length,'RECOVERY_SHADOW_CLAIM','保存済み入力が重複しています');
      need(rows.every(id=>evidence.has(id)),'RECOVERY_SHADOW_SOURCE','復旧する入力の元の保存記録がありません');
      const shadow={...projected,sourceSha256:previous?.sourceSha256||projected.sourceSha256,claims,
        claimsSha256:await digest(claims),projected:[...(previous?.projected||[]),...projected.projected],
        requiredRecords:{...(previous?.requiredRecords||{}),...projected.requiredRecords},
        normalizedAfter:projected.normalizedAfter||previous?.normalizedAfter||null,
        throughSeq:projected.throughSeq??previous?.throughSeq??null};check();
      const payload={kind:'sentlog-recovery-shadow-stage',scope:copy(scope),oldScope:copy(oldScope),localProjectId,baselineId,
        bindingId:preview.bindingId,sourceEnvelopeSha256:source.sha256,shadow,
        rowEvidence:rows.map(id=>copy(evidence.get(id))),
        observation:{sourceRevision:preview.sourceRevision,clock:preview.clock,throughSeq:preview.throughSeq,rowIds:copy(preview.rowIds)}};
      const id=await digest(payload);check();if(prior?.id===id)return prior;
      const row={version:1,id,projectKey:key,revision:(prior?.revision||0)+1,previousId:prior?.id||null,payload,createdAt:Date.now()};
      return transaction(true,({stages,heads,watch,set})=>watch(heads.get(key),head=>{
        need((head?.id||null)===(prior?.id||null)&&(head?.revision||0)===(prior?.revision||0),
          'RECOVERY_SHADOW_CHANGED','別の画面が復旧控えを更新しました');
        watch(stages.get(id),existing=>{if(existing){need(C.equal(existing.payload,payload),
            'RECOVERY_SHADOW_STORAGE','復旧控えの内容が一致しません');set(existing);return;}
          stages.add(row);heads.put({id,revision:row.revision},key);set(row);});
      }));
    }
    return {current,prepare,close(){closed=true;}};
  }
  const api=Object.freeze({version:1,projectClaims,createLedger});
  if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogDeltaRecoveryShadow=api;
})(typeof window!=='undefined'?window:globalThis);
