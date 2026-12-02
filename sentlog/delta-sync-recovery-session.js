/* Durable recovery requests, independent of the editor WAL and replicas.
 * A request is frozen before transmission. Only authenticated receipt lookup
 * and exact history readback can confirm it. Historical requests/attempts stay
 * retained; this module never acknowledges source WAL or changes bindings. */
(function(root){
  'use strict';
  const T=root.SentlogDeltaTransport||(typeof module==='object'&&module.exports?require('./delta-sync-transport.js'):null);
  const C=root.SentlogRecordCollaboration||(typeof module==='object'&&module.exports?require('./record-collaboration.js'):null);
  const D=root.SentlogDeltaSyncCore||(typeof module==='object'&&module.exports?require('./delta-sync-core.js'):null);
  const DB='sentlog-recovery-sessions-v1',VERSION=1,FIELDS=['ownerId','projectId','deviceId'];
  const copy=v=>root.structuredClone(v),canonical=v=>JSON.stringify(C.canonical(v));
  const same=(a,b)=>a&&b&&FIELDS.every(k=>a[k]===b[k]);
  const valid=v=>typeof v==='string'&&v.length>0&&v.length<=512;
  const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
  const terminal=s=>s==='verified'||s==='not-accepted';
  const fail=(code,message)=>Object.assign(Error(message),{code});
  function need(ok,code,message){if(!ok)throw fail(code,message);}
  async function sha(value){
    need(root.crypto?.subtle,'RECOVERY_SESSION_HASH','復旧要求の照合機能がありません');
    return [...new Uint8Array(await root.crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(v=>v.toString(16).padStart(2,'0')).join('');
  }
  function createSession({indexedDB:factory=root.indexedDB,scope:input,currentScope,authGeneration,transport,databaseName=DB}={}){
    const scope=Object.freeze(Object.fromEntries(FIELDS.map(k=>[k,input?.[k]])));
    need(C&&D&&T&&FIELDS.every(k=>valid(scope[k]))&&factory?.open&&
      typeof currentScope==='function'&&typeof authGeneration==='function',
      'RECOVERY_SESSION_CONFIG','復旧要求の保存先と利用者を確認できません');
    need(databaseName===DB||/^sentlog-recovery-test-[a-zA-Z0-9_-]{1,100}$/.test(databaseName),
      'RECOVERY_SESSION_CONFIG','復旧専用の保存先が必要です');
    const projectKey=canonical([scope.ownerId,scope.projectId]);
    let closed=false;const flights=new Map();
    function guard(signal){
      const generation=authGeneration();
      need(Number.isSafeInteger(generation)&&generation>=0,'RECOVERY_SESSION_AUTH','認証状態を確認できません');
      const check=()=>{
        need(!closed,'RECOVERY_SESSION_CLOSED','復旧接続は終了しています');
        need(!signal?.aborted,'RECOVERY_SESSION_ABORTED','復旧を中断しました。要求と元データは保持しています');
        need(same(scope,currentScope())&&authGeneration()===generation,
          'RECOVERY_SESSION_SCOPE','復旧中にログインまたは端末が変わりました');
      };check();return check;
    }
    function open(create){
      return new Promise((resolve,reject)=>{
        const q=factory.open(databaseName,VERSION);let absent=false,abandoned=false;
        q.onupgradeneeded=()=>{
          if(!create){absent=true;q.transaction.abort();return;}
          const rows=q.result.createObjectStore('batches',{keyPath:'id'});
          rows.createIndex('project','projectKey');rows.createIndex('batch',['projectKey','batchKey']);
          q.result.createObjectStore('projects');q.result.createObjectStore('attempts',{keyPath:['id','number']});
        };
        q.onerror=()=>absent?resolve(null):reject(q.error);
        q.onblocked=()=>{abandoned=true;reject(fail('RECOVERY_SESSION_BLOCKED','別の画面が復旧保存先を使用しています'));};
        q.onsuccess=()=>{if(abandoned){q.result.close();return;}q.result.onversionchange=()=>q.result.close();resolve(q.result);};
      });
    }
    async function transact(write,create,check,action){
      check();const db=await open(create);if(!db){check();return null;}
      try{check();return await new Promise((resolve,reject)=>{
        let tx,error=null,result=null;
        try{tx=db.transaction(['batches','projects','attempts'],write?'readwrite':'readonly',write?{durability:'strict'}:undefined);}
        catch(e){reject(write?fail('RECOVERY_SESSION_DURABILITY','復旧要求を確実に保存できません'):e);return;}
        const abort=e=>{error=e;try{tx.abort();}catch{}};
        tx.onabort=()=>reject(error||tx.error||fail('RECOVERY_SESSION_STORAGE','復旧要求の保存が中断されました'));
        tx.onerror=()=>{};
        tx.oncomplete=()=>{try{check();resolve(copy(result));}catch(e){reject(e);}};
        if(write&&tx.durability!=='strict'){abort(fail('RECOVERY_SESSION_DURABILITY','復旧要求の保存保証を確認できません'));return;}
        const watch=(q,fn)=>{q.onsuccess=()=>{try{check();fn(q.result);}catch(e){abort(e);}};};
        try{check();action({rows:tx.objectStore('batches'),projects:tx.objectStore('projects'),attempts:tx.objectStore('attempts'),watch,set:v=>{result=v;}});}
        catch(e){abort(e);}
      });}finally{db.close();}
    }
    function basic(row){
      need(row?.version===1&&row.projectKey===projectKey&&same(row.scope,scope)&&valid(row.id)&&
        hex(row.requestSha256)&&row.id===row.requestSha256&&row.batchKey===row.request?.batch_key&&
        hex(row.baselineSha256)&&hex(row.observationSha256)&&
        ['prepared','uncertain','verified','not-accepted'].includes(row.state)&&
        Number.isSafeInteger(row.revision)&&row.revision>=1&&Number.isSafeInteger(row.attempts)&&row.attempts>=0,
        'RECOVERY_SESSION_ROW','保存済みの復旧要求を確認できません');
      return row;
    }
    async function checked(row,check){
      if(!row)return null;basic(row);
      const value=await T.validateRecoveryRequest(copy(row.request),scope);check();
      need(value.requestSha256===row.requestSha256&&canonical(value.request)===canonical(row.request),
        'RECOVERY_SESSION_CHANGED','保存済みの復旧要求が変わっています');
      return row;
    }
    async function read(id,{signal}={}){
      const check=guard(signal);need(hex(id),'RECOVERY_SESSION_ID','復旧要求の番号が不正です');
      return checked(await transact(false,false,check,({rows,watch,set})=>watch(rows.get(id),set)),check);
    }
    async function current({signal}={}){
      const check=guard(signal);
      return checked(await transact(false,false,check,({projects,rows,watch,set})=>watch(projects.get(projectKey),p=>{
        if(p)watch(rows.get(p.id),r=>{need(r,'RECOVERY_SESSION_ROW','保存済みの復旧要求がありません');set(r);});
      })),check);
    }
    async function list({signal}={}){
      const check=guard(signal),rows=await transact(false,false,check,({rows,watch,set})=>watch(rows.index('project').getAll(projectKey),set));
      return (rows||[]).map(row=>{basic(row);return {id:row.id,batchKey:row.batchKey,state:row.state,
        attempts:row.attempts,pinnedHead:row.request.pinned_head,createdAt:row.createdAt,updatedAt:row.updatedAt};});
    }
    async function prepare(request,{baselineSha256,observationSha256,signal}={}){
      const check=guard(signal);need(hex(baselineSha256)&&hex(observationSha256),'RECOVERY_SESSION_EVIDENCE','復旧前の照合情報がありません');
      need(typeof T.validateRecoveryRequest==='function','RECOVERY_SESSION_CONFIG','復旧要求の検証機能を読み込めません');
      const frozen=await T.validateRecoveryRequest(request,scope,{signal});check();
      const now=Date.now(),row={version:1,id:frozen.requestSha256,projectKey,scope:copy(scope),batchKey:frozen.request.batch_key,
        request:copy(frozen.request),requestSha256:frozen.requestSha256,baselineSha256,observationSha256,
        state:'prepared',revision:1,attempts:0,createdAt:now,updatedAt:now,receipt:null,proof:null};
      const result=await transact(true,true,check,({rows,projects,watch,set})=>watch(rows.get(row.id),existing=>{
        if(existing){basic(existing);need(existing.baselineSha256===baselineSha256&&canonical(existing.request)===canonical(row.request),
          'RECOVERY_SESSION_FROZEN','異なる内容で保存済み要求を変更できません');set(existing);return;}
        watch(projects.get(projectKey),p=>{
          const afterActive=()=>watch(rows.index('batch').getAll([projectKey,row.batchKey]),prior=>{
            for(const old of prior){basic(old);need(old.state==='not-accepted'&&old.request.pinned_head<row.request.pinned_head,
              'RECOVERY_SESSION_FROZEN','同じ復旧内容の受領状況を先に確認してください');}
            rows.add(row);projects.put({id:row.id,scope:copy(scope)},projectKey);set(row);
          });
          if(p)watch(rows.get(p.id),active=>{basic(active);need(terminal(active.state),'RECOVERY_SESSION_PENDING',
            '前の復旧要求の結果が未確定です。同じ要求を再照合してください');afterActive();});else afterActive();
        });
      }));
      return checked(result,check);
    }
    function requireTransport(check){
      need(transport&&['getScope','lookupRecoveryReceipt','recoverBatch','inspect','list'].every(k=>typeof transport[k]==='function'),
        'RECOVERY_SESSION_TRANSPORT','認証付きの復旧通信がまだ利用できません');
      check();need(same(scope,transport.getScope()),'RECOVERY_SESSION_SCOPE','復旧通信の端末が一致しません');
    }
    async function start(row,check){
      return transact(true,false,check,({rows,attempts,watch,set})=>watch(rows.get(row.id),latest=>{
        basic(latest);need(canonical(latest.request)===canonical(row.request),'RECOVERY_SESSION_CHANGED','復旧要求が変わりました');
        if(terminal(latest.state)){set({row:latest,number:null});return;}
        const number=latest.attempts+1,now=Date.now();
        latest.state='uncertain';latest.attempts=number;latest.revision++;latest.updatedAt=now;
        rows.put(latest);attempts.add({id:row.id,number,startedAt:now,finishedAt:null,outcome:'running'});set({row:latest,number});
      }));
    }
    async function finish(row,number,outcome,receipt,proof,errorCode,check){
      return transact(true,false,check,({rows,attempts,watch,set})=>watch(rows.get(row.id),latest=>{
        basic(latest);need(canonical(latest.request)===canonical(row.request),'RECOVERY_SESSION_CHANGED','復旧要求が変わりました');
        if(terminal(latest.state)&&outcome!=='uncertain')need(latest.state===outcome&&C.equal(latest.receipt,receipt),
          'RECOVERY_SESSION_RECEIPT','並行処理の受領結果が一致しません');
        if(!terminal(latest.state)&&outcome!=='uncertain'){
          latest.state=outcome;latest.receipt=copy(receipt);latest.proof=copy(proof);latest.revision++;latest.updatedAt=Date.now();rows.put(latest);
        }
        watch(attempts.get([row.id,number]),a=>{need(a,'RECOVERY_SESSION_ROW','復旧試行の保存記録がありません');
          a.finishedAt=Date.now();a.outcome=outcome;if(errorCode)a.errorCode=String(errorCode).slice(0,128);attempts.put(a);set(latest);});
      }));
    }
    async function verify(row,receipt,signal,check){
      const r=row.request,expectedEnd=r.pinned_head+r.plan_units.reduce((n,u)=>n+D.eventsOf(u.target).length,0),ack=receipt?.ack;
      need(['committed','exact-retry'].includes(receipt?.status)&&ack?.startSeq===r.pinned_head+1&&ack.endSeq===expectedEnd&&
        Array.isArray(ack.receipts)&&ack.receipts.length===r.plan_units.length,'RECOVERY_SESSION_RECEIPT','復旧の受領範囲が一致しません');
      const inspect=async()=>{
        const state=await transport.inspect({signal});check();
        need(same(state,scope)&&state.enabled===true&&state.baseline?.baselineId===r.bid&&state.headSeq>=expectedEnd&&
          await sha(canonical(state.baseline))===row.baselineSha256,'RECOVERY_SESSION_BASELINE','復旧先の基準が一致しません');check();return state;
      };
      await inspect();let cursor=r.pinned_head,index=0,total=0;const history=[];
      while(cursor<expectedEnd){
        requireTransport(check);const page=await transport.list(scope.projectId,cursor,Math.min(32,r.plan_units.length-index),{signal});check();
        need(Array.isArray(page)&&page.length>0&&page.length<=r.plan_units.length-index&&
          Number.isSafeInteger(page.headSeq)&&page.headSeq>=expectedEnd,'RECOVERY_SESSION_HISTORY','受領済みの履歴を確認できません');
        for(const entry of page){
          const grouped=Object.prototype.hasOwnProperty.call(entry,'group'),unit=grouped?entry.group:entry.event;
          D.validateOutboxEntry(unit);const end=grouped?entry.endSeq:entry.seq,unitAck=ack.receipts[index];
          total+=new TextEncoder().encode(canonical(entry)).byteLength;
          need(total<=64*1024*1024&&entry.seq===cursor+1&&Number.isSafeInteger(end)&&end<=expectedEnd&&
            end===entry.seq+D.eventsOf(unit).length-1&&C.equal(unit,r.plan_units[index]?.target)&&
            unitAck?.duplicate===false&&(grouped?unitAck.startSeq===entry.seq&&unitAck.endSeq===end:unitAck.seq===entry.seq),
            'RECOVERY_SESSION_HISTORY','受領済みの内容と保存済み要求が一致しません');
          history.push(copy(entry));cursor=end;index++;
        }
        need(page.hasMore===(cursor<page.headSeq),'RECOVERY_SESSION_HISTORY','受領済み履歴の終端が一致しません');
      }
      need(index===r.plan_units.length,'RECOVERY_SESSION_HISTORY','復旧グループが不足しています');await inspect();
      const historySha256=await sha(canonical(history));check();
      return {kind:'authenticated-recovery-history-v1',requestSha256:row.requestSha256,baselineSha256:row.baselineSha256,
        startSeq:ack.startSeq,endSeq:ack.endSeq,matchedUnits:index,historySha256,sourceAckAuthorized:false};
    }
    function negative(row,reply){
      return reply?.status==='not-accepted'&&reply.reason==='stale-head'&&reply.batchKey===row.batchKey&&
        reply.pinnedHead===row.request.pinned_head&&Number.isSafeInteger(reply.head)&&reply.head>row.request.pinned_head;
    }
    function resume(id,{signal}={}){
      if(flights.has(id))return flights.get(id);
      const task=(async()=>{
        const check=guard(signal);requireTransport(check);let row=await read(id,{signal});check();
        need(row,'RECOVERY_SESSION_MISSING','保存済みの復旧要求がありません');if(terminal(row.state))return row;
        const attempt=await start(row,check);check();row=attempt.row;if(attempt.number===null)return row;
        const lookup=async()=>{requireTransport(check);const reply=await transport.lookupRecoveryReceipt(copy(row.request),{signal});check();return copy(reply);};
        try{
          let reply=await lookup();
          if(reply?.status==='unknown'){
            need(C.equal(reply,{status:'unknown'}),'RECOVERY_SESSION_RECEIPT','復旧受領の応答が不正です');
            let sendError=null;
            try{requireTransport(check);await transport.recoverBatch(copy(row.request),{signal});check();}catch(e){sendError=e;}
            // A failed response may hide a committed transaction. Keep the
            // same request and reconcile once; unknown never permits a new one.
            check();try{reply=await lookup();}catch(e){throw sendError||e;}
            if(reply?.status==='unknown')throw sendError||fail('RECOVERY_SESSION_UNCERTAIN','復旧要求の受領結果は未確定です。同じ要求を保持しています');
          }
          if(negative(row,reply))return await finish(row,attempt.number,'not-accepted',reply,
            {kind:'authenticated-stale-head-v1',requestSha256:row.requestSha256,sourceAckAuthorized:false},null,check);
          const proof=await verify(row,reply,signal,check);check();
          return await finish(row,attempt.number,'verified',reply,proof,null,check);
        }catch(error){
          // A later tab may already have confirmed this exact request.
          // Recording a failed attempt must never regress its terminal state.
          try{check();await finish(row,attempt.number,'uncertain',null,null,error.code||error.name,check);}catch{}
          throw error;
        }
      })();
      flights.set(id,task);task.finally(()=>{if(flights.get(id)===task)flights.delete(id);}).catch(()=>{});return task;
    }
    return {prepare,resume,read,current,list,close(){closed=true;},getScope:()=>copy(scope)};
  }
  const api={version:1,createSession};
  if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogDeltaRecoverySession=api;
})(typeof window!=='undefined'?window:globalThis);
