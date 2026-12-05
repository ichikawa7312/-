'use strict';
// Full recovery through the real editor, durable source, generated evidence
// bundle, authenticated transport and disposable PostgreSQL implementation.
// Every identity and byte is synthetic. No live endpoint is accepted.
const assert=require('node:assert/strict');
const {webcrypto,createHash}=require('node:crypto');
const {IDBKeyRange}=require('fake-indexeddb');
const {createBackend,statusOf}=require('./delta_app_backend.cjs');
const {openApplication}=require('./helpers/delta_recovery_fixture.cjs');
const C=require('../sentlog/record-collaboration.js'),D=require('../sentlog/delta-sync-core.js');
const I=require('../sentlog/delta-sync-indexeddb.js'),T=require('../sentlog/delta-sync-transport.js');
const L=require('../sentlog/delta-sync-legacy-source.js'),M=require('../sentlog/delta-sync-migration.js');
const Installer=require('../sentlog/delta-sync-app-migration.js');
const App=require('../sentlog/delta-sync-app-runtime.js');
const Evidence=require('../sentlog/scope-recovery-evidence.js');
const WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:';
const owner='11111111-1111-4111-8111-111111111111',pid='55555555-5555-4555-8555-555555555555';
const old={ownerId:owner,projectId:pid,deviceId:'33333333-3333-4333-8333-333333333333'};
const now={...old,deviceId:'44444444-4444-4444-8444-444444444444'};
const local='complete-recovery-local',cp={id:pid,client_key:local,status:'active'};
const initial=C.upgrade({id:'record-a',memo:'original',photos:[]});
const snapshot={project:{id:local,name:'合成復旧完了案件',collaborationVersion:1,drawings:[{id:'drawing',name:'図面'}]},
  drawings:[{meta:{id:'drawing',name:'図面'},state:{shapes:[initial],scale:100}}]};
const copy=v=>structuredClone(v),canon=v=>JSON.stringify(C.canonical(v));
const hash=v=>createHash('sha256').update(canon(v)).digest('hex');
const blobHash=async blob=>createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
async function main(){
  const backend=await createBackend();let runtime,sourceReplica,sourceStore,targetStore,oldTransport,currentTransport;
  const sent=[];let loseResponse=false,disconnected=false,requestLane=Promise.resolve();
  const session=()=>({user:{id:owner},access_token:'synthetic-'+owner,expires_at:Math.floor(Date.now()/1000)+3600});
  const fetcher=async(url,options={})=>{
    const parsed=new URL(url);assert.equal(parsed.origin,'https://synthetic.invalid');
    if(disconnected)throw new TypeError('synthetic network remains unavailable until restart');
    if(parsed.pathname==='/auth/v1/user')return new Response(JSON.stringify({id:owner}),{status:200});
    const body=options.body?JSON.parse(options.body):undefined;
    sent.push({path:parsed.pathname,body:copy(body)});
    let data,status=200;
    // The test backend has one SQL connection. Preserve ordinary independent
    // RPC transaction boundaries when the application makes parallel reads.
    const request=requestLane.then(()=>backend.request({ownerId:owner,method:options.method||'GET',
      path:parsed.pathname+parsed.search,body,headers:options.headers}));
    requestLane=request.catch(()=>{});
    try{data=await request;}catch(error){data={code:error.code,message:error.message};status=statusOf(error);}
    if(loseResponse&&status===200&&parsed.pathname.endsWith('/sentlog_delta_recover_batch_v1')){
      loseResponse=false;disconnected=true;throw new TypeError('synthetic response lost after durable commit');
    }
    return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
  };
  const transport=scope=>T.createTransport({provider:T.createRestProvider({url:'https://synthetic.invalid',key:'fixture',session,fetch:fetcher}),
    scope,currentScope:()=>scope,online:()=>true});
  try{
    assert.equal(typeof Evidence.inspectBatchedRecovery,'function','Build the generated recovery bundle before this test');
    assert.equal(typeof Evidence.readRecoverySource,'function');
    await backend.seed({ownerId:owner,devices:[{id:old.deviceId,name:'Old'},{id:now.deviceId,name:'Current'}],
      projects:[{id:pid,client_key:local,payload:snapshot}],rollout:true});
    const application=await openApplication({snapshot});
    await application.records.writeFile('background:drawing',new Blob(['%PDF-1.7 complete recovery protected source'],{type:'application/pdf'}));
    await application.records.writeFile('photo:drawing:protected-photo',new Blob(['complete recovery protected photo bytes'],{type:'image/jpeg'}));
    globalThis.indexedDB=application.factory;globalThis.IDBKeyRange=IDBKeyRange;
    if(!globalThis.crypto?.subtle)globalThis.crypto=webcrypto;
    oldTransport=transport(old);await oldTransport.ready();
    sourceStore=I.createStore({...old,indexedDB:application.factory});
    const installer=Installer.createInstaller({records:application.records,factories:{
      source:options=>L.createSource({...options,indexedDB:application.factory,localStorage:application.localStorage,crypto:webcrypto}),
      migrationStore:scope=>M.createStore({...scope,indexedDB:application.factory})}});
    await installer({scope:old,localProjectId:local,transport:oldTransport,store:sourceStore,mode:await oldTransport.inspect(),revision:1,
      currentScope:()=>old,actor:{deviceId:old.deviceId,deviceName:'Old'}});
    sourceReplica=D.createReplica({...old,store:sourceStore,transport:{getCapabilities:()=>({atomicGroups:true}),online:()=>false,
      push:async()=>{throw Error('Old identity must never send');},
      pushGroup:async()=>{throw Error('Old group identity must never send');},list:async()=>[]},visible:()=>true});
    const change=n=>({drawingId:'drawing',before:null,after:C.upgrade({id:'old-damage-'+n,memo:'旧端末の損傷 '+n,photos:[]}),eventId:'old-event-'+n});
    for(let i=0;i<63;i++)await sourceReplica.change(change(i));
    await sourceReplica.changeGroup({groupId:'old-complete-group',changes:[change('group-a'),change('group-b')]});
    await sourceReplica.change(change('tail'));
    const originalSource=await Evidence.readRecoverySource(application.factory,old),originalState=copy(originalSource.envelope.state);
    assert.equal(originalState.outbox.length,65);
    assert.equal(originalState.outbox.reduce((n,u)=>n+D.eventsOf(u).length,0),66);
    // Leave this editor write only in the actual WAL. No journal controller
    // drains it into the historical replica before recovery.
    const drawing=JSON.parse(application.records.getItem(DRAW+'drawing'));
    drawing.shapes[0].memo='復旧前の未送信WAL所見';
    application.records.setItem(DRAW+'drawing',JSON.stringify(drawing));await application.records.settled();
    const originalDisk=await application.durable();
    assert.ok(originalDisk.journal.size>0);assert.equal(originalDisk.controls.has('claim:'+local),false);
    assert.equal(hash(await sourceStore.readForVerification()),hash(originalState));
    assert.equal(JSON.stringify(originalState).includes('復旧前の未送信WAL所見'),false);
    const protectedFiles=await Promise.all(['background:drawing','photo:drawing:protected-photo']
      .map(async key=>[key,await blobHash(originalDisk.files.get(key))]));
    const originalJournalHashes=new Map([...originalDisk.journal].map(([key,value])=>[key,hash(value)]));
    const originalBinding=copy(originalDisk.controls.get('binding:'+local));
    const createRuntime=records=>App.createRuntime({records,url:'https://synthetic.invalid',key:'fixture',session,
      ensureSession:async()=>{},authGeneration:()=>1,subscribeAuth:()=>()=>{},deviceId:()=>now.deviceId,
      authorizeScope:async()=>{
        const bound=await records.deltaJournal.readBindingState(local);
        assert.equal(bound.scope.deviceId,now.deviceId,'Ordinary sync starts only after the binding has moved');
        const response=await fetcher('https://synthetic.invalid/rest/v1/sentlog_devices?id=eq.'+now.deviceId+'&select=id,owner_id,active');
        const devices=await response.json();assert.equal(devices.length,1);assert.equal(devices[0].active,true);assert.equal(devices[0].owner_id,owner);
      },
      install:async()=>{throw Error('Recovery must not run the ordinary migration installer');},
      readFile:async key=>records.readFile(key),withFileLock:async(_key,fn)=>fn(),actor:()=>({deviceId:now.deviceId,deviceName:'Current'}),
      applyProjection:async(project,projection,options)=>{
        assert.equal(project.client_key,local);assert.equal(options.scope.deviceId,now.deviceId);
        const workspace=JSON.parse(records.getItem(WS)),index=workspace.projects.findIndex(p=>p.id===local);
        assert.ok(index>=0);workspace.projects[index]=copy(projection.project);
        const writes=[[WS,JSON.stringify(workspace)],...projection.drawings.map(d=>[DRAW+d.meta.id,JSON.stringify(d.state)])];
        return records.deltaJournal.applyProjection({...options,writes});
      },inspectRecoveryEvidence:Evidence.inspectRecoveryBatchEvidence,network:()=>true,visible:()=>true,fetch:fetcher});
    runtime=createRuntime(application.records);loseResponse=true;
    await assert.rejects(runtime.recoverHistoricProject(cp),/response lost|network|通信|復旧|fetch/i);
    const interrupted=await backend.state({ownerId:owner,projectId:pid});
    assert.equal(interrupted.counts.events,65,'First bounded batch contains 63 solos plus one complete two-event group');
    assert.equal(interrupted.counts.eventGroups,1);
    assert.equal(sent.filter(x=>x.path.endsWith('/sentlog_delta_recover_batch_v1')).length,1);
    assert.equal((await application.records.deltaJournal.readBindingState(local)).scope.deviceId,old.deviceId);
    assert.equal((await Evidence.readRecoverySource(application.factory,old)).sha256,originalSource.sha256);
    assert.deepEqual(await application.durable(),originalDisk,'Uncertain delivery must not change editor/source evidence');
    runtime.close();sourceReplica.close();sourceReplica=null;
    const reopened=await application.restart();disconnected=false;runtime=createRuntime(reopened.records);
    const recovered=await runtime.recoverHistoricProject(cp);
    assert.equal(recovered.bindingHandedOver,true);assert.equal(recovered.syncResumed,true,JSON.stringify(recovered.resumeError));
    assert.equal(recovered.sourceRetained,true);assert.equal(recovered.sourceAckAuthorized,false);
    assert.equal(recovered.allSourceHistoryVerified,true);
    const calls=sent.filter(x=>x.path.endsWith('/sentlog_delta_recover_batch_v1'));
    assert.equal(calls.length,2,'Restart reads first receipt and sends only the remaining batch');
    assert.deepEqual(calls.map(x=>[x.body.p_pinned_head,x.body.p_plan_units.length]),[[0,64],[65,2]]);
    assert.equal(calls[0].body.p_plan_units.at(-1).source.kind,'atomic-group');
    assert.equal(calls[0].body.p_plan_units.at(-1).source.events.length,2);
    assert.ok(calls.every(x=>x.body.p_device_id===now.deviceId&&x.body.p_old_device_id===old.deviceId));
    const accepted=await backend.state({ownerId:owner,projectId:pid});assert.equal(accepted.counts.events,67);
    assert.ok(accepted.events.every(event=>event.device_id===now.deviceId));
    assert.equal((await reopened.records.deltaJournal.readBindingState(local)).scope.deviceId,now.deviceId);
    assert.equal((await Evidence.readRecoverySource(reopened.factory,old)).sha256,originalSource.sha256);
    const retainedDisk=await reopened.durable(),archive=retainedDisk.controls.get(recovered.archiveKey);
    assert.equal(archive.kind,'binding-recovery');assert.equal(archive.sourceAckAuthorized,false);
    assert.equal(hash(archive.binding),hash(originalBinding));assert.equal(archive.claims.length,1);
    for(const [key,expected]of originalJournalHashes){
      assert.ok(retainedDisk.journal.has(key),'Original WAL row must remain present');
      assert.equal(hash(retainedDisk.journal.get(key)),expected);
      assert.ok(archive.rowIds.includes(originalDisk.journal.get(key).id));
    }
    for(const [key,expected]of protectedFiles)assert.equal(await blobHash(retainedDisk.files.get(key)),expected);
    const shown=JSON.parse(reopened.records.getItem(DRAW+'drawing'));
    assert.equal(shown.shapes.length,67,'Recovered old-only damage records must appear alongside the original record');
    assert.ok(shown.shapes.find(r=>r.id==='record-a').memo.includes('復旧前の未送信WAL所見'));
    targetStore=I.createStore({...now,indexedDB:reopened.factory});
    const targetBefore=await targetStore.readForVerification();assert.equal(targetBefore.cursor,67);assert.equal(targetBefore.outbox.length,0);
    const archiveHash=hash(archive),recoveryCalls=calls.length;
    // An actual post-handover editor write must flow through the ordinary
    // current-device journal/replica/append path with no recovery re-entry.
    shown.shapes.find(r=>r.id==='record-a').memo='切替後の通常編集';
    reopened.records.setItem(DRAW+'drawing',JSON.stringify(shown));await reopened.records.settled();
    const synced=await runtime.sync(cp);assert.equal(synced.pending,0);assert.equal(synced.deferred,false);
    assert.ok(synced.cursor>67);
    const after=await backend.state({ownerId:owner,projectId:pid});
    assert.ok(after.counts.events>67);assert.ok(after.events.every(event=>event.device_id===now.deviceId));
    assert.equal(sent.filter(x=>x.path.endsWith('/sentlog_delta_recover_batch_v1')).length,recoveryCalls);
    assert.ok(sent.some(x=>/\/sentlog_delta_append(_group)?_v1$/.test(x.path)&&x.body.p_device_id===now.deviceId));
    currentTransport=transport(now);const history=await currentTransport.list(pid,0,100);
    assert.ok(JSON.stringify(history).includes('復旧前の未送信WAL所見'));
    assert.ok(JSON.stringify(history).includes('切替後の通常編集'));
    const finalDisk=await reopened.durable();assert.equal(hash(finalDisk.controls.get(recovered.archiveKey)),archiveHash);
    for(const [key,expected]of originalJournalHashes)assert.equal(hash(finalDisk.journal.get(key)),expected);
    for(const [key,expected]of protectedFiles)assert.equal(await blobHash(finalDisk.files.get(key)),expected);
    assert.equal((await Evidence.readRecoverySource(reopened.factory,old)).sha256,originalSource.sha256);
    console.log('PASS full actual app recovery: 65 original units + undrained WAL -> two authenticated SQL batches -> retained-source handover');
    console.log('PASS durable commit response loss + restart resumes exact accepted first batch without resend');
    console.log('PASS next real editor write syncs under current device; old source, archived binding, WAL and PDF/photo hashes retained');
  }finally{
    runtime?.close();sourceReplica?.close();sourceStore?.close();targetStore?.close();oldTransport?.close();currentTransport?.close();
    await requestLane;await backend.close();
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
