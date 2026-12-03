/* Verified server history -> current-device replica -> guarded editor binding.
 * Each original target is archived before CAS. Historical source replicas,
 * bindings, claims, WAL rows and file references remain retained. */
(function(root){
  'use strict';
  const common=typeof module==='object'&&module.exports;
  const C=root.SentlogRecordCollaboration||(common?require('./record-collaboration.js'):null);
  const D=root.SentlogDeltaSyncCore||(common?require('./delta-sync-core.js'):null);
  const M=root.SentlogDeltaMetadata||(common?require('./delta-sync-metadata.js'):null);
  const B=root.SentlogDeltaAppBridge||(common?require('./delta-sync-app-bridge.js'):null);
  const S=root.SentlogDeltaRecoveryShadow||(common?require('./delta-sync-recovery-shadow.js'):null);
  const fields=['ownerId','projectId','deviceId'],copy=value=>root.structuredClone(value);
  const canonical=value=>JSON.stringify(C.canonical(value));
  const same=(a,b)=>a&&b&&fields.every(key=>a[key]===b[key]);
  const need=(ok,code,message)=>{if(!ok)throw Object.assign(Error(message),{code});};
  async function sha(value){return [...new Uint8Array(await root.crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(typeof value==='string'?value:canonical(value))))].map(v=>v.toString(16).padStart(2,'0')).join('');}
  function covered(source,target){
    for(const [key,record]of Object.entries(source.records)){
      const current=target.records[key],merged=current&&C.mergeRecords(record,current);
      need(merged?.ok&&C.equal(merged.record.collab,current.collab),'RECOVERY_CUTOVER_HISTORY',
        '共有先で受理されていない記録があります。元の履歴を保持しています');
    }
  }
  function createCoordinator({records,scope:input,oldScope:oldInput,localProjectId,currentScope,authGeneration,
    transport,sourceStore,targetStore,inspectRecovery,readBaseline,actor,indexedDB:factory=root.indexedDB,
    databaseName='sentlog-recovery-cutovers-v1'}={}){
    const scope=copy(input),oldScope=copy(oldInput),journal=records?.deltaJournal;
    inspectRecovery=inspectRecovery||root.SentlogScopeRecovery?.inspectBatchedRecovery||
      (common?require('../tools/iphone-scope-recovery-batches.cjs').inspectBatchedRecovery:null);
    readBaseline=readBaseline||root.SentlogScopeRecovery?.readRecoveryBaseline||
      (common?require('../tools/iphone-scope-recovery-baseline.cjs').readRecoveryBaseline:null);
    need(C&&D&&M&&B&&S&&journal?.prepareRecoveryHandover&&journal?.commitRecoveryHandover&&factory?.open&&
      typeof currentScope==='function'&&typeof authGeneration==='function'&&typeof inspectRecovery==='function'&&
      typeof readBaseline==='function'&&sourceStore?.readForVerification&&targetStore?.readForVerification&&
      targetStore?.read&&targetStore?.write&&targetStore?.installBaseline&&targetStore?.readProvenance&&
      fields.every(key=>typeof scope?.[key]==='string'&&scope[key]&&typeof oldScope?.[key]==='string'&&oldScope[key])&&
      scope.ownerId===oldScope.ownerId&&scope.projectId===oldScope.projectId&&scope.deviceId!==oldScope.deviceId&&
      typeof localProjectId==='string'&&localProjectId&&
      (databaseName==='sentlog-recovery-cutovers-v1'||/^sentlog-recovery-cutover-test-[a-zA-Z0-9_-]{1,100}$/.test(databaseName)),
      'RECOVERY_CUTOVER_CONFIG','端末の接続切替と原本保護に必要な機能がありません');
    let closed=false,flight=null;
    function guard(signal){const generation=authGeneration();
      need(Number.isSafeInteger(generation)&&generation>=0,'RECOVERY_CUTOVER_AUTH','利用者を確認できません');
      return ()=>{need(!closed&&!signal?.aborted&&generation===authGeneration()&&same(scope,currentScope())&&
        same(scope,transport?.getScope?.()),'RECOVERY_CUTOVER_CHANGED','確認中に利用者・端末が変わりました。原本を保持しています');return true;};}
    async function open(){return new Promise((resolve,reject)=>{
      const request=factory.open(databaseName,1);
      request.onupgradeneeded=()=>request.result.createObjectStore('handovers',{keyPath:'id'});
      request.onerror=()=>reject(request.error);request.onblocked=()=>reject(Object.assign(Error('Recovery database blocked'),{code:'RECOVERY_CUTOVER_STORE'}));
      request.onsuccess=()=>resolve(request.result);
    });}
    async function persist(intent,check,phase,result){
      check();const db=await open();try{check();return await new Promise((resolve,reject)=>{
        let tx;try{tx=db.transaction('handovers','readwrite',{durability:'strict'});
          need(tx.durability==='strict','RECOVERY_CUTOVER_DURABILITY','接続切替の原本を確実に保存できません');}
        catch(error){try{tx?.abort();}catch{}reject(error);return;}
        const store=tx.objectStore('handovers');let saved,error;
        tx.onabort=()=>reject(error||tx.error||Error('Recovery cutover archive aborted'));
        tx.oncomplete=()=>resolve(copy(saved));
        const request=store.get(intent.id);request.onsuccess=()=>{try{check();saved=request.result;
          if(saved){need(saved.version===1&&canonical(saved.request)===canonical(intent.request),
            'RECOVERY_CUTOVER_COLLISION','復旧の保存証拠が一致しません');}
          else{need(!phase,'RECOVERY_CUTOVER_ARCHIVE','原本保護の保存が見つかりません');
            saved={version:1,id:intent.id,kind:'sentlog-recovery-cutover',request:copy(intent.request),
              originalTarget:copy(intent.originalTarget),originalProvenance:copy(intent.originalProvenance),phase:'prepared',createdAt:Date.now()};
            store.add(saved);}
          if(phase){saved={...saved,phase,result:copy(result||null),updatedAt:Date.now()};store.put(saved);}
        }catch(e){error=e;tx.abort();}};
      });}finally{db.close();}
    }
    async function execute({shadow,preview,verifiedBatches=[],signal}={}){
      const check=guard(signal);check();records.assertSafe();
      const source=await sourceStore.readForVerification();check();D.validateState(source,oldScope,true);
      need(shadow?.kind==='sentlog-recovery-shadow'&&same(shadow.oldScope,oldScope)&&shadow.localProjectId===localProjectId&&
        preview?.kind==='sentlog-recovery-claims-preview'&&same(preview.scope,oldScope)&&preview.localProjectId===localProjectId,
        'RECOVERY_CUTOVER_SOURCE','保護した復旧元と入力履歴を確認できません');
      const replayed=await S.projectClaims({sourceState:source,claims:shadow.claims,oldScope,localProjectId,validate:check,signal});check();
      need(replayed.sourceSha256===shadow.sourceSha256&&replayed.claimsSha256===shadow.claimsSha256&&
        replayed.shadowSha256===shadow.shadowSha256&&C.equal(replayed.state,shadow.state),
        'RECOVERY_CUTOVER_SOURCE','復旧の原本または固定した入力が変わりました');
      const originalTarget=await targetStore.read();check();
      if(originalTarget){D.validateState(originalTarget,scope,true);
        need(!originalTarget.outbox.length&&!(originalTarget.blockedOutbox||[]).length,
          'RECOVERY_CUTOVER_TARGET_PENDING','現在の端末に未送信の入力があります。両方の原本を保持しました');}
      const originalProvenance=await targetStore.readProvenance();check();
      const base=await readBaseline({transport,scope,currentScope,signal,sharedMetadata:true});check();
      need(base?.baseline?.clientProjectId===localProjectId&&base.state?.cursor===0,
        'RECOVERY_CUTOVER_BASELINE','共有先の基準と端末内の案件が一致しません');
      if(originalTarget)need(originalProvenance?.baseline?.baselineId===base.baseline.baselineId&&
        originalProvenance.baseline.clientProjectId===localProjectId,
        'RECOVERY_CUTOVER_TARGET_PROVENANCE','現在の端末の保存履歴の基準を照合できません');
      // The helper receives only the independently verified server baseline as
      // its seed. Local records can never become accepted history by seeding.
      const report=await inspectRecovery({oldState:replayed.state,scope,baselineId:base.baseline.baselineId,
        targetState:base.state,transport,currentScope,verifiedBatches,signal});check();
      need(report?.batching?.allSourceHistoryVerified===true&&report.batching.remainingUnits===0&&
        report.materializedTarget&&report.acceptedProof?.headSeq===report.materializedTarget.cursor&&
        C.equal(report.baseline,base.baseline),'RECOVERY_CUTOVER_UNVERIFIED','共有先の受理履歴がまだすべて一致していません');
      const candidate=copy(report.materializedTarget);D.validateState(candidate,scope,true);
      need(!candidate.outbox.length&&!(candidate.blockedOutbox||[]).length,'RECOVERY_CUTOVER_UNVERIFIED','切替先に未確認の送信履歴があります');
      covered(replayed.state,candidate);if(originalTarget)covered(originalTarget,candidate);
      for(const record of Object.values(candidate.records))need(C.view(record).conflicts.length===0,
        'RECOVERY_CUTOVER_CONFLICT','受理履歴に競合があります。原本を保持して確認を待ちます');
      const projection=await B.projectReplica({state:candidate,scope,template:preview.snapshot,localProjectId});check();
      need(!(projection.metadataConflicts||[]).length,'RECOVERY_CUTOVER_CONFLICT','図面や案件設定の競合を先に確認してください');
      const targetSha256=await sha(candidate),proof={kind:'authenticated-scope-recovery-cutover-v1',
        sourceSha256:replayed.sourceSha256,targetSha256,historySha256:report.historySha256,headSeq:candidate.cursor,
        baselineId:base.baseline.baselineId,accepted:copy(report.acceptedProof),claimIds:replayed.claims.map(claim=>claim.id)};
      const request={scope,oldScope,localProjectId,bindingId:preview.bindingId,sourceSha256:replayed.sourceSha256,
        shadowSha256:replayed.shadowSha256,claimsSha256:replayed.claimsSha256,targetSha256,baseline:base.baseline,
        accepted:report.acceptedProof,candidate,projection,proof};
      const intent={id:await sha(request),request,originalTarget,originalProvenance};check();
      await persist(intent,check);check();
      // Ordinary targetStore.write is a revision CAS. Existing target evidence
      // is already durable before this call and is never overwritten in place.
      if(originalTarget){if(!C.equal(originalTarget,candidate))await targetStore.write(candidate);}
      else await targetStore.installBaseline({state:candidate,baseline:base.baseline,
        source:{migrationId:'scope-recovery:'+intent.id,localProjectId,fingerprint:replayed.sourceSha256},
        planSha256:report.historySha256,metadata:{kind:'scope-recovery',template:base.metadata,proof},
        accepted:report.acceptedProof,validate:check,signal});
      check();need(C.equal(await targetStore.readForVerification(),candidate),'RECOVERY_CUTOVER_TARGET','切替先の保存内容を照合できません');check();
      await persist(intent,check,'target-saved');check();
      need(await sha(await sourceStore.readForVerification())===replayed.sourceSha256,
        'RECOVERY_CUTOVER_SOURCE_CHANGED','確認中に元の端末履歴が更新されました。両方の記録を保持しています');check();
      const ticket=await journal.prepareRecoveryHandover({preview,claims:replayed.claims,targetScope:scope,actor,
        normalizedAfter:projection,targetState:candidate,targetStore,baseline:base.baseline,proof,validate:check,signal});check();
      const result=await journal.commitRecoveryHandover(ticket);check();
      await persist(intent,check,'binding-switched',result);check();
      return {...result,cutoverId:intent.id,headSeq:candidate.cursor,projection:copy(projection),syncResumed:false,
        sourceRetained:true,sourceAckAuthorized:false};
    }
    return Object.freeze({version:1,complete(options){
      need(!flight,'RECOVERY_CUTOVER_BUSY','この案件の接続切替が進行しています');
      flight=execute(options);return flight.finally(()=>{flight=null;});
    },close(){closed=true;}});
  }
  const api=Object.freeze({version:1,createCoordinator});
  if(common)module.exports=api;else root.SentlogDeltaRecoveryCutover=api;
})(typeof window!=='undefined'?window:globalThis);
