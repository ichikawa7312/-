'use strict';
// The real application writer, old scoped replica, authenticated transport and
// SQL recovery functions. Every byte and identity belongs to this disposable
// fixture; no live endpoint or credentials are accepted.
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
const Journal=require('../sentlog/delta-sync-app-journal.js');
const Evidence=require('../sentlog/scope-recovery-evidence.js');
const WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:';
const owner='11111111-1111-4111-8111-111111111111',pid='55555555-5555-4555-8555-555555555555';
const old={ownerId:owner,projectId:pid,deviceId:'33333333-3333-4333-8333-333333333333'};
const now={...old,deviceId:'44444444-4444-4444-8444-444444444444'};
const local='recovery-local',cp={id:pid,client_key:local,status:'active'};
const initial=C.upgrade({id:'record-a',memo:'original',photos:[]});
const snapshot={project:{id:local,name:'合成復旧案件',collaborationVersion:1,drawings:[{id:'drawing',name:'図面'}]},
 drawings:[{meta:{id:'drawing',name:'図面'},state:{shapes:[initial],scale:100}}]};
const digest=async blob=>createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
async function main(){
 const backend=await createBackend();let runtime,sourceReplica,sourceStore;
 const sent=[];let loseResponse=false,disconnected=false,generation=1,activeOwner=owner;
 const session=()=>({user:{id:activeOwner},access_token:'synthetic-'+activeOwner,expires_at:Math.floor(Date.now()/1000)+3600});
 const fetcher=async(url,options={})=>{
  const parsed=new URL(url);assert.equal(parsed.origin,'https://synthetic.invalid');
  if(disconnected)throw new TypeError('synthetic network remains unavailable until restart');
  if(parsed.pathname==='/auth/v1/user')return new Response(JSON.stringify({id:activeOwner}),{status:200});
  const body=options.body?JSON.parse(options.body):undefined;
  sent.push({path:parsed.pathname,body:structuredClone(body)});
  let data,status=200;
  try{data=await backend.request({ownerId:activeOwner,method:options.method||'GET',path:parsed.pathname+parsed.search,body,headers:options.headers});}
  catch(e){data={code:e.code,message:e.message};status=statusOf(e);}
  if(loseResponse&&status===200&&parsed.pathname.endsWith('/sentlog_delta_recover_batch_v1')){
   loseResponse=false;disconnected=true;throw new TypeError('synthetic response lost after durable commit');
  }
  return new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
 };
 const transport=scope=>T.createTransport({provider:T.createRestProvider({url:'https://synthetic.invalid',key:'fixture',session,fetch:fetcher}),
  scope,currentScope:()=>scope,online:()=>true});
 try{
  await backend.seed({ownerId:owner,devices:[{id:old.deviceId,name:'Old'},{id:now.deviceId,name:'Current'}],
   projects:[{id:pid,client_key:local,payload:snapshot}],rollout:true});
  const application=await openApplication({snapshot});
  await application.records.writeFile('background:drawing',new Blob(['%PDF-1.7 synthetic protected source'],{type:'application/pdf'}));
  await application.records.writeFile('photo:drawing:protected-photo',new Blob(['synthetic protected photo bytes'],{type:'image/jpeg'}));
  globalThis.indexedDB=application.factory;globalThis.IDBKeyRange=IDBKeyRange;
  if(!globalThis.crypto?.subtle)globalThis.crypto=webcrypto;
  const oldTransport=transport(old);
  await oldTransport.ready();
  sourceStore=I.createStore({...old,indexedDB:application.factory});
  const installer=Installer.createInstaller({records:application.records,factories:{
   source:options=>L.createSource({...options,indexedDB:application.factory,localStorage:application.localStorage,crypto:webcrypto}),
   migrationStore:scope=>M.createStore({...scope,indexedDB:application.factory})}});
  const mode=await oldTransport.inspect();
  await installer({scope:old,localProjectId:local,transport:oldTransport,store:sourceStore,mode,revision:1,
   currentScope:()=>old,actor:{deviceId:old.deviceId,deviceName:'Old'}});
  // Durable pending immutable edits are created with the actual replica code.
  sourceReplica=D.createReplica({...old,store:sourceStore,transport:{getCapabilities:()=>({atomicGroups:true}),online:()=>false,
   push:async()=>{throw Error('Old identity must never send');},
   pushGroup:async()=>{throw Error('Old group identity must never send');},list:async()=>[]},visible:()=>true});
  const drawing=JSON.parse(application.records.getItem(DRAW+'drawing'));
  drawing.shapes[0].memo='復旧する所見';
  application.records.setItem(DRAW+'drawing',JSON.stringify(drawing));await application.records.settled();
  const controller=Journal.createController({records:application.records,scope:old,localProjectId:local,
    replica:sourceReplica,replicaStore:sourceStore,currentScope:()=>old,canProject:()=>false});
  await controller.drain();controller.close();
  await sourceReplica.changeGroup({groupId:'old-damage-group',changes:[
   {drawingId:'drawing',before:null,after:C.upgrade({id:'damage-1',memo:'ひび割れ',photos:[]}),eventId:'old-damage-1'},
   {drawingId:'drawing',before:null,after:C.upgrade({id:'damage-2',memo:'浮き',photos:[]}),eventId:'old-damage-2'}]});
  const originalState=await sourceStore.readForVerification();
  const originalDisk=await application.durable();
  const protectedDigests=await Promise.all(['background:drawing','photo:drawing:protected-photo']
    .map(async key=>[key,await digest(originalDisk.files.get(key))]));
  const createRuntime=records=>App.createRuntime({records,url:'https://synthetic.invalid',key:'fixture',session,
   ensureSession:async()=>{},authGeneration:()=>generation,subscribeAuth:()=>()=>{},deviceId:()=>now.deviceId,
   authorizeScope:async()=>{throw Error('ordinary mismatched context must remain protected');},
   install:async()=>{throw Error('recovery must not reinstall');},readFile:async()=>{throw Error('no original writes or reads required by sender');},
   withFileLock:async(_key,fn)=>fn(),actor:()=>({deviceId:now.deviceId,deviceName:'Current'}),
   applyProjection:async()=>{throw Error('do not replace the editor before full recovery proof');},
   inspectRecoveryEvidence:Evidence.inspectRecoveryBatchEvidence,network:()=>true,visible:()=>true,fetch:fetcher});
  runtime=createRuntime(application.records);
  const readonlyBefore=sent.length;
  await runtime.inspectHistoricRecovery(cp);
  assert(sent.slice(readonlyBefore).every(x=>!x.path.includes('recover_batch')),'diagnostic must remain read-only');
  loseResponse=true;
  await assert.rejects(runtime.sendHistoricRecovery(cp),/response lost|network|通信|復旧|fetch/i);
  const committed=await backend.state({ownerId:owner,projectId:pid});
  assert.equal(committed.counts.events,3,'actual SQL must atomically commit solo + two-event group');
  assert.equal(sent.filter(x=>x.path.endsWith('/sentlog_delta_recover_batch_v1')).length,1);
  runtime.close();
  const reopened=await application.restart();disconnected=false;runtime=createRuntime(reopened.records);
  const result=await runtime.sendHistoricRecovery(cp);
  assert.equal(result.row.state,'verified');assert.equal(result.syncResumed,false);
  assert.equal(result.ackAuthorized,false);assert.equal(result.sourceRetained,true);
  const after=await backend.state({ownerId:owner,projectId:pid});
  assert.equal(after.counts.events,3);assert.equal(after.counts.eventGroups,1);
  assert.equal(sent.filter(x=>x.path.endsWith('/sentlog_delta_recover_batch_v1')).length,1,'restart must look up receipt instead of resend');
  assert(sent.filter(x=>x.path.includes('/sentlog_delta_recover_')).every(x=>x.body.p_device_id===now.deviceId));
  assert.deepEqual(await sourceStore.readForVerification(),originalState,'old replica/outbox must survive byte-for-byte');
  const finalDisk=await reopened.durable();
  assert.deepEqual(finalDisk,originalDisk,'editor WAL, binding and files must be untouched');
  for(const [key,expected] of protectedDigests)assert.equal(await digest(finalDisk.files.get(key)),expected,'protected original bytes changed');
  for(const event of after.events)assert.equal(event.device_id,now.deviceId);
  const all=await transport(now).list(pid,0,100);
  assert(JSON.stringify(all).includes('復旧する所見'),'original saved comment must reach real server');
  await assert.rejects(oldTransport.push(originalState.outbox[0]),error=>error.sqlState==='23505'&&error.retryable===false);
  assert.equal((await backend.state({ownerId:owner,projectId:pid})).counts.events,3);
  console.log('PASS actual app -> authenticated REST -> recovery SQL -> accepted history');
  console.log('PASS response loss + application restart reads exact receipt without duplicate send');
  console.log('PASS old replica, editor WAL, binding and files remain identical; ordinary old sender blocked');
  oldTransport.close();
 }finally{runtime?.close();sourceReplica?.close();sourceStore?.close();await backend.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
