"""Native browser recovery experiment, disposable localhost profile only."""
import argparse, functools, json, tempfile, threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

SETUP=r"""async()=>{
 const {C,D,disk,retry,createHash}=RecoveryTest;
 const assert=(v,m)=>{if(!v)throw Error(m);};
 const hash=v=>createHash('sha256').update(JSON.stringify(C.canonical(v))).digest('hex');
 assert(createHash('sha256').update('abc').digest('hex')==='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad','SHA adapter');
 const old={ownerId:'owner',projectId:'project',deviceId:'old'},now={...old,deviceId:'new'},localProjectId='local';
 const baseline={schema:1,state:'active',deltaEnabled:true,baselineId:'base',ownerId:old.ownerId,projectId:old.projectId,
  clientProjectId:localProjectId,snapshotRevision:1,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),metadataManifestSha256:'c'.repeat(64)};
 const event=D.diffRecord(null,C.upgrade({id:'r',memo:'未送信 🌧️',photos:[{id:'p',name:'photo.jpg',size:3,sha256:createHash('sha256').update('ABC').digest('hex')}]}),
  {eventId:'e',projectId:old.projectId,deviceId:old.deviceId,drawingId:'d'});
 const state={version:2,scope:old,cursor:0,records:{[D.keyOf('d','r')]:event.record},outbox:[event]};
 const envelope={storageVersion:1,revision:1,scope:old,state,provenance:{version:1,scope:old,baseline,
  source:{localProjectId,fingerprint:'d'.repeat(64)},initialStateSha256:hash(state)}};
 async function seed(name,version,stores,write){
  const db=await new Promise((resolve,reject)=>{const q=indexedDB.open(name,version);
   q.onupgradeneeded=()=>{for(const [n,o] of stores)q.result.createObjectStore(n,o);};
   q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  try{await new Promise((resolve,reject)=>{const tx=db.transaction(stores.map(x=>x[0]),'readwrite');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);write(tx);});}finally{db.close();}
 }
 await seed('sentlog-delta-v1',1,[['replicas']],t=>t.objectStore('replicas').put(envelope,JSON.stringify(Object.values(old))));
 const WJ='sentlog_delta_journal_v1',WC='sentlog_delta_control_v1',WF='files';
 await seed('surveyFieldNoteDB',2,[[WJ],[WC],[WF]],t=>{
  t.objectStore(WC).put({version:1,kind:'binding',id:'binding',scope:old,localProjectId,
   baselineId:'base',phase:'active',ackedSeq:1,cutoffSeq:0},'binding:'+localProjectId);
  t.objectStore(WC).put(1,'clock');
  t.objectStore(WJ).put({version:1,kind:'sentlog-app-intent',id:'wal:1',seq:1,projectIds:[localProjectId],drawingIds:['d'],changes:[],files:[]},1);
  const meta={id:'d',sourceType:'pdf',fileName:'drawing.pdf'};
  t.objectStore(WF).put(JSON.stringify({projects:[{id:localProjectId,drawings:[meta]}]}),'__sentlog_record__:surveyFieldNoteWorkspaceV1');
  t.objectStore(WF).put(JSON.stringify({...meta,shapes:[]}),'__sentlog_record__:surveyFieldNoteDrawingV1:d');
  t.objectStore(WF).put(new Blob(['PDF']),'background:d');
  t.objectStore(WF).put(new Blob(['ABC']),'photo:d:p');
 });
 await seed('sentlog-original-photos-v1',1,[['photos'],['meta',{keyPath:'key'}]],t=>{
  const blob=new Blob(['CAMERA'],{type:'image/jpeg'});
  t.objectStore('photos').put(blob,'d:p');
  t.objectStore('meta').put({key:'d:p',drawingId:'d',photoId:'p',size:blob.size,projectId:localProjectId,originalRevision:'original-v1'});
 });
 let generation=0;
 const transport={getScope:()=>now,inspect:async()=>({...now,enabled:true,headSeq:0,baseline}),
  list:async()=>{throw Error('empty head');},push(){throw Error('never send');}};
 const opts={indexedDB,oldScope:old,scope:now,localProjectId,baselineId:'base',transport,currentScope:()=>now,authGeneration:()=>generation};
 const e=await disk.inspectRecoveryBatchEvidence(opts);
 assert(e.batchEvidence.draft.request?.plan_units.length===1,'expected draft');
 assert(e.photoReferences.requiredRevisions>0&&e.photoReferences.missingOriginal===0,'photo reference');
 assert(e.readyForReplay===false&&e.batchEvidence.authorized===false,'unauthorized only');
 const before=[e.disk.oldReplicaSha256,e.retainedWal.sha256,e.cameraOriginalStore.sha256];

 // Exercise the actual app coordinator with the actual evidence scanner and
 // native IndexedDB. Only a disposable, current-identity read transport
 // is supplied. No server, production constructor or writer is enabled.
 const forbidden=()=>{throw Error('recovery diagnosis entered normal writer');};
 async function readBindingState(id){
  assert(id===localProjectId,'wrong binding');
  const db=await new Promise((resolve,reject)=>{
   const q=indexedDB.open('surveyFieldNoteDB',2);
   q.onupgradeneeded=()=>q.transaction.abort();q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
  });
  try{return await new Promise((resolve,reject)=>{
   const tx=db.transaction(WC,'readonly'),q=tx.objectStore(WC).get('binding:'+id);
   let value;q.onsuccess=()=>{value=q.result;};tx.oncomplete=()=>resolve(value);tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
 }
 let rpcReads=0,transportClosed=0;
 const appOptions={records:{deltaJournal:{readBindingState}},session:()=>({user:{id:now.ownerId}}),
  ensureSession:forbidden,authGeneration:()=>generation,subscribeAuth:()=>()=>{},deviceId:()=>now.deviceId,
  authorizeScope:forbidden,install:forbidden,applyProjection:forbidden,readFile:forbidden,withFileLock:forbidden,actor:forbidden,
  factories:{store:forbidden,replica:forbidden,provider:()=>({rpc:async(name,args)=>{
   assert(name==='sentlog_delta_inspect_v1'&&args.p_device_id===now.deviceId&&args.p_project_id===now.projectId,'wrong RPC');
   rpcReads++;return transport.inspect();
  }}),transport:({scope,provider})=>({getScope:()=>scope,
   inspect:()=>provider.rpc('sentlog_delta_inspect_v1',{p_project_id:scope.projectId,p_device_id:scope.deviceId}),
   list:forbidden,push:forbidden,close(){transportClosed++;}})}};
 const cp={id:now.projectId,client_key:localProjectId};
 const disabled=RecoveryTest.app.createRuntime(appOptions);
 let disabledRejected=false;
 try{await disabled.inspectHistoricRecovery(cp);}catch(error){disabledRejected=error.code==='DELTA_RECOVERY_DISABLED';}
 assert(disabledRejected&&rpcReads===0,'default app must not start diagnostic');
 disabledRejected=false;
 try{await disabled.prepareHistoricRecovery(cp);}catch(error){disabledRejected=error.code==='DELTA_RECOVERY_DISABLED';}
 assert(disabledRejected&&rpcReads===0,'default app must not prepare retry');
 disabledRejected=false;
 try{await disabled.inspectHistoricRecoveryReceipt(cp);}catch(error){disabledRejected=error.code==='DELTA_RECOVERY_DISABLED';}
 finally{disabled.close();}
 assert(disabledRejected&&rpcReads===0,'default app must not look up receipt');
 const integrated=RecoveryTest.app.createRuntime({...appOptions,inspectRecoveryEvidence:disk.inspectRecoveryBatchEvidence,
  retainRecoveryRequest:retry.retainFrozenRequest});
 let frozen=null,durability='strict';
 try{
  const actual=await integrated.inspectHistoricRecovery(cp);
  assert(actual.readyForReplay===false&&actual.batchEvidence.authorized===false,'app boundary authorized recovery');
  assert(C.equal(before,[actual.disk.oldReplicaSha256,actual.retainedWal.sha256,actual.cameraOriginalStore.sha256]),'app scanner changed source');
  assert(actual.batchEvidence.draft.request?.plan_units.length===1,'app scanner did not inspect durable pending edit');
  assert(!(await indexedDB.databases()).some(d=>d.name==='sentlog-isolated-recovery-retry-v1'),'diagnostic created journal');
  try{
   const prepared=await integrated.prepareHistoricRecovery(cp);
   assert(!prepared.readyForReplay&&!prepared.ackAuthorized&&prepared.row.authorized===false,'app preparation authorized send');
   frozen=prepared.row;
   assert(C.equal(frozen.request,actual.batchEvidence.draft.request),'app froze different request');
   const again=await integrated.prepareHistoricRecovery(cp);
   assert(C.equal(again.row,frozen),'app retry replaced frozen request');
  }catch(error){if(error.code!=='RETRY_DURABILITY')throw error;durability='unsupported';}
 }finally{integrated.close();}
 assert(rpcReads>0&&transportClosed===(frozen?3:2),'app recovery did not close read transport');
 let rejected=false;
 try{await disk.inspectRecoveryBatchEvidence({...opts,transport:{...transport,inspect:async()=>{generation++;return transport.inspect();}}});}
 catch(error){rejected=error.code==='RECOVERY_AUTH_CHANGED';}
 assert(rejected,'same-scope auth change must stop inspection');
 assert(C.equal(await retry.readFrozenRequest({indexedDB,currentScope:now}),frozen),'auth change altered frozen request');
 const after=await disk.inspectRecoveryBatchEvidence(opts);
 assert(JSON.stringify(before)===JSON.stringify([after.disk.oldReplicaSha256,after.retainedWal.sha256,after.cameraOriginalStore.sha256]),'source changed');
 return {before,durability,frozen,old,now,localProjectId,baseline,appBoundaryVerified:true};
}"""
RESTORE=r"""async saved=>{
 const {disk,retry,C}=RecoveryTest,{old,now,localProjectId,baseline}=saved;
 const assert=(v,m)=>{if(!v)throw Error(m);};
 const row=await retry.readFrozenRequest({indexedDB,currentScope:now});
 assert(C.equal(row,saved.frozen),'frozen request differs after restart');
 const transport={getScope:()=>now,inspect:async()=>({...now,enabled:true,headSeq:0,baseline}),
  list:async()=>{throw Error('no history');},push(){throw Error('never send');},lookupRecoveryReceipt:async()=>({status:'unknown'})};
 if(row){
  const r=await retry.inspectFrozenReceiptLookup({indexedDB,scope:now,transport,currentScope:()=>now,authGeneration:()=>0});
  assert(r.receiptState==='unknown'&&!r.readyForReplay&&!r.ackAuthorized,'unknown authorized send');
 }
 const e=await disk.inspectRecoveryBatchEvidence({indexedDB,oldScope:old,scope:now,localProjectId,baselineId:'base',transport,currentScope:()=>now,authGeneration:()=>0});
 assert(C.equal(saved.before,[e.disk.oldReplicaSha256,e.retainedWal.sha256,e.cameraOriginalStore.sha256]),'source changed after restart');
 // A lost response is not a license to recalculate or resend. Simulate a
 // committed server fixture on reconnect, using the exact durable request.
 // This is a read-only mocked transport, not a production recovery sender.
 let exactReadback=false;
 if(row){
  const {D}=RecoveryTest,r=row.request;
  let seq=r.pinned_head;
  const receipts=[],history=[];
  for(const {target} of r.plan_units){
   const start=seq+1;seq+=D.eventsOf(target).length;
   if(target.kind==='atomic-group'){
    history.push({seq:start,endSeq:seq,group:target});
    receipts.push({startSeq:start,endSeq:seq,duplicate:false});
   }else{
    history.push({seq,event:target});
    receipts.push({seq,duplicate:false});
   }
  }
  const reply={status:'exact-retry',ack:{startSeq:r.pinned_head+1,endSeq:seq,receipts}};
  const received={...transport,inspect:async()=>({...now,enabled:true,headSeq:seq,baseline}),
   lookupRecoveryReceipt:async request=>{assert(C.equal(request,r),'lookup changed frozen request');return reply;},
   list:async(pid,after,limit)=>{
    assert(pid===now.projectId,'wrong project');const rows=history.filter(x=>x.seq>after).slice(0,limit);
    Object.defineProperties(rows,{headSeq:{value:seq},hasMore:{value:(rows.at(-1)?.endSeq??rows.at(-1)?.seq??after)<seq}});
    return rows;
   }};
  const check=extra=>retry.inspectFrozenReceiptLookup({indexedDB,scope:now,transport:received,
   currentScope:()=>now,authGeneration:()=>0,...extra});
  const confirmed=await check({});
  assert(confirmed.receiptState==='matched-exact'&&confirmed.matchedUnits===r.plan_units.length&&
   confirmed.requestSha256===row.requestSha256&&!confirmed.readyForReplay&&!confirmed.ackAuthorized,'exact receipt unsafe');
  let refused=false;
  try{await check({transport:{...received,lookupRecoveryReceipt:async()=>({...reply,ack:{...reply.ack,endSeq:seq+1}})}});}
  catch(error){refused=error.code==='RECOVERY_READBACK_ACK';}
  assert(refused,'wrong receipt range accepted');
  let generation=0;refused=false;
  try{await check({authGeneration:()=>generation,transport:{...received,lookupRecoveryReceipt:async()=>{generation++;return reply;}}});}
  catch(error){refused=error.code==='RETRY_READBACK_SCOPE_CHANGED';}
  assert(refused,'same-scope reauthentication accepted during lookup');
  assert(C.equal(row,await retry.readFrozenRequest({indexedDB,currentScope:now})),'readback changed frozen request');
  const later=await disk.inspectRecoveryBatchEvidence({indexedDB,oldScope:old,scope:now,localProjectId,
   baselineId:'base',transport:received,currentScope:()=>now,authGeneration:()=>0});
  assert(later.batchEvidence.draft.request===null&&!later.readyForReplay,'observed alternate authorized new draft');
  assert(C.equal(saved.before,[later.disk.oldReplicaSha256,later.retainedWal.sha256,later.cameraOriginalStore.sha256]),'receipt changed source bytes');
  // Reopen through the application coordinator, not a new recovery plan.
  // This adapter is deliberately CI-only and cannot access a production RPC.
  const forbidden=()=>{throw Error('receipt entered normal writer or replanned');};
  let appGeneration=0,lookupCalls=0,closeCalls=0,source=transport;
  const readBindingState=async id=>{
   assert(id===localProjectId,'wrong binding');
   const db=await new Promise((resolve,reject)=>{const q=indexedDB.open('surveyFieldNoteDB',2);
    q.onupgradeneeded=()=>q.transaction.abort();q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
   try{return await new Promise((resolve,reject)=>{const tx=db.transaction('sentlog_delta_control_v1','readonly');
    const q=tx.objectStore('sentlog_delta_control_v1').get('binding:'+id);let value;
    q.onsuccess=()=>{value=q.result;};tx.oncomplete=()=>resolve(value);tx.onabort=()=>reject(tx.error);});}
   finally{db.close();}
  };
  let changeAuth=false;
  const app=RecoveryTest.app.createRuntime({records:{deltaJournal:{readBindingState}},
   session:()=>({user:{id:now.ownerId}}),ensureSession:forbidden,authGeneration:()=>appGeneration,
   subscribeAuth:()=>()=>{},deviceId:()=>now.deviceId,authorizeScope:forbidden,install:forbidden,
   applyProjection:forbidden,readFile:forbidden,withFileLock:forbidden,actor:forbidden,
   inspectRecoveryEvidence:forbidden,retainRecoveryRequest:forbidden,
   inspectRecoveryReceipt:retry.inspectFrozenReceiptLookup,
   lookupRecoveryReceipt:async({request,scope})=>{
    assert(C.equal(request,r)&&C.equal(scope,now),'app lookup changed identity');
    lookupCalls++;const result=await source.lookupRecoveryReceipt(request);
    if(changeAuth)appGeneration++;
    return result;
   },
   factories:{store:forbidden,replica:forbidden,provider:()=>({rpc:async(name,args)=>{
    assert(args.p_project_id===now.projectId&&args.p_device_id===now.deviceId,'wrong read identity');
    if(name==='sentlog_delta_inspect_v1')return source.inspect();
    if(name==='sentlog_delta_list_groups_v1')return source.list(args.p_project_id,args.after,args.limit);
    return forbidden();
   }}),transport:({scope,provider})=>({getScope:()=>scope,
    inspect:()=>provider.rpc('sentlog_delta_inspect_v1',{p_project_id:scope.projectId,p_device_id:scope.deviceId}),
    list:(pid,after,limit)=>provider.rpc('sentlog_delta_list_groups_v1',{p_project_id:pid,p_device_id:scope.deviceId,after,limit}),
    push:forbidden,close(){closeCalls++;}})}});
  try{
   const cp={id:now.projectId,client_key:localProjectId};
   const unknown=await app.inspectHistoricRecoveryReceipt(cp);
   assert(unknown.receiptState==='unknown'&&!unknown.ackAuthorized&&!unknown.readyForReplay,'app unknown unsafe');
   source=received;
   const matched=await app.inspectHistoricRecoveryReceipt(cp);
   assert(matched.receiptState==='matched-exact'&&matched.requestSha256===row.requestSha256&&
    !matched.readyForReplay&&!matched.ackAuthorized,'app exact receipt unsafe');
   changeAuth=true;let stopped=false;
   try{await app.inspectHistoricRecoveryReceipt(cp);}catch(error){stopped=error.code==='DELTA_RECOVERY_CHANGED';}
   assert(stopped&&lookupCalls===3&&closeCalls===3,'app auth change or transport cleanup failed');
  }finally{app.close();}
  assert(C.equal(row,await retry.readFrozenRequest({indexedDB,currentScope:now})),'app readback altered frozen request');
  const preserved=await disk.inspectRecoveryBatchEvidence({indexedDB,oldScope:old,scope:now,localProjectId,
   baselineId:'base',transport:received,currentScope:()=>now,authGeneration:()=>0});
  assert(C.equal(saved.before,[preserved.disk.oldReplicaSha256,preserved.retainedWal.sha256,preserved.cameraOriginalStore.sha256]),
   'app readback changed source bytes');
  exactReadback=true;
 }
 return {preserved:true,retryReopened:!!row,unknownNeverAuthorizes:!!row,exactReadback};
}"""
def main():
 p=argparse.ArgumentParser()
 p.add_argument('--browser',choices=['chromium','webkit'],required=True)
 p.add_argument('--bundle',type=Path,required=True)
 p.add_argument('--output',type=Path,required=True)
 a=p.parse_args()
 report={'browser':a.browser,'status':'running','physical_iPhone':False}
 with tempfile.TemporaryDirectory() as tmp:
  root=Path(tmp);(root/'index.html').write_text('<!doctype html><meta charset=utf-8><script src="bundle.js"></script>')
  (root/'bundle.js').write_bytes(a.bundle.read_bytes())
  (root/'sw.js').write_text("""self.addEventListener('install',e=>e.waitUntil(caches.open('recovery-test').then(c=>c.addAll(['./index.html','./bundle.js'])).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>e.respondWith(caches.match(e.request).then(r=>r||Response.error())));""")
  server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(SimpleHTTPRequestHandler,directory=root))
  threading.Thread(target=server.serve_forever,daemon=True).start()
  url=f'http://127.0.0.1:{server.server_port}/index.html'
  try:
   with sync_playwright() as pw:
    engine=getattr(pw,a.browser);profile=str(root/'profile')
    context=engine.launch_persistent_context(profile,headless=True)
    page=context.pages[0] if context.pages else context.new_page()
    page.goto(url)
    page.evaluate("async()=>{await navigator.serviceWorker.register('./sw.js');await navigator.serviceWorker.ready;}")
    page.wait_for_function('!!navigator.serviceWorker.controller')
    saved=page.evaluate(SETUP);report['strict_durability']=saved['durability'];report['app_boundary_verified']=saved['appBoundaryVerified']
    context.set_offline(True);page.reload(wait_until='domcontentloaded')
    report['offline_reload']=page.evaluate(RESTORE,saved)
    context.close()
    context=engine.launch_persistent_context(profile,headless=True);context.set_offline(True)
    page=context.pages[0] if context.pages else context.new_page()
    page.goto(url,wait_until='domcontentloaded');report['offline_new_process']=page.evaluate(RESTORE,saved)
    context.close()
    if saved['durability']!='strict':
     report['status']='source-preservation-only'
     raise RuntimeError('Strict retry durability unavailable; recovery remains blocked')
    report['status']='passed'
  except Exception as e:
   report['error']=str(e)
   if report['status']=='running':report['status']='failed'
   raise
  finally:
   server.shutdown();server.server_close()
   a.output.parent.mkdir(parents=True,exist_ok=True)
   a.output.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
if __name__=='__main__':main()
