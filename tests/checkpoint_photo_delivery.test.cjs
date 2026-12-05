'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict'),vm=require('node:vm');
const {createHash}=require('node:crypto');
const runtime=fs.readFileSync('sentlog/checkpoint-photo-delivery.txt','utf8');
const blob=new Blob(['shared photo bytes'],{type:'image/jpeg'});
const hash=createHash('sha256').update('shared photo bytes').digest('hex');
const project={id:'cloud',client_key:'project',status:'active'};
const makeRow=i=>({client_key:'photo:sheet:p'+String(i).padStart(2,'0'),drawing_id:'sheet',drawing_name:'図面',
  photo_id:'p'+String(i).padStart(2,'0'),record_id:'damage',record_label:'変状',mime_type:blob.type,byte_size:blob.size,sha256:hash});
function fixture(){
 const state={owner:'a',files:new Map(),registered:new Set(),rows:Array.from({length:69},(_,i)=>makeRow(i)),
  projects:[{id:'project',drawings:[{id:'sheet'}]}],active:true,binding:null,readHook:null};
 const storage=new Map([['device','dev']]),ctx={owner:'a',force:true,assertCurrent:()=>assert.equal(state.owner,'a')};
 const transport={createTransport:()=>({close(){},async uploadPhoto(item,file,{validate}){
  validate();if(createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex')!==item.sha256)throw Error('mismatch');
  validate();state.registered.add('photo:'+item.drawingId+':'+item.photoId);
 }})};
 function boot(){
  const globals={Blob,console:{warn(){}},Date,archive:{includeLocal:()=>true,canSync:()=>true},sessionGuard:{generation:()=>1,subscribe(){}},
   workspace:()=>({projects:state.projects}),collaborationAvailable:()=>state.active,session:{user:{id:'a'}},ensureSession(){},
   DEVICE_KEY:'device',SUPABASE_URL:'fixture',SUPABASE_KEY:'fixture',
   localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
   SentlogRecords:{deltaJournal:{bindingStateFor:()=>state.binding},assertSafe(){},writerState:()=>({exclusive:true,pending:0,failed:false})},
   SentlogSyncTraffic:{withFileLock:(_,fn)=>fn()},SentlogDeltaAssetTransport:transport,
   async dbGet(k){state.readHook?.();return state.files.get(k);},async sentlogDeltaRecoverSharedOriginal(){},
   async rest(path,opts,validate){validate();const q=JSON.parse(opts.body);assert.equal(q.p_device_id,'dev');assert.equal(q.p_project_id,'cloud');
    return state.rows.filter(r=>r.client_key>q.p_after&&!state.registered.has(r.client_key)).slice(0,q.p_limit);}
  };
  globals.window=globals;
  const run=vm.runInNewContext(runtime+'\ndeliverCheckpointPhotos',globals);
  return ()=>run(project,'dev',ctx);
 }
 return {state,boot};
}
async function verifyRecordPriority(built){
 const start=built.indexOf('async function collaborationMetadataRound(');
 const end=built.indexOf('function collaborationCollectPhotos(',start);
 assert(start>=0&&end>start);
 const ids=['one','two'],projects=ids.map(id=>({id})),cloud=ids.map(id=>({id:'cloud-'+id,client_key:id,status:'active'}));
 const bindings=new Map(ids.map(id=>[id,{phase:'active',scope:{ownerId:'a',deviceId:'dev',projectId:'cloud-'+id}}]));
 const events=[];
 let releasePhotos,enteredPhotos;
 const hold=new Promise(resolve=>{releasePhotos=resolve;});
 const entered=new Promise(resolve=>{enteredPhotos=resolve;});
 const globals={yieldToManualMerge(){},syncing:true,workspace:()=>({projects}),archive:{includeLocal:()=>true,canSync:()=>true},
  SentlogRecords:{settled:async()=>{},assertSafe(){},deltaJournal:{bindingStateFor:id=>bindings.get(id)}},
  ensureDevice:async()=>'dev',ensureSession:async()=>{},collaborationRefreshArchive:async()=>{},
  collaborationProjects:async()=>cloud,collaborationManualProjects:new Map(),collaborationMetadataFailures:new Map(),
  collaborationFileFailures:new Map(),iphoneAutoSync:false,iphoneAuditRemainder:new Set(),readingProjectFiles:new Set(),
  collaborationFilePreparation:new Set(['*']),refreshMergePanel(){},sentlogDeltaApp:{inspect:async()=>({enabled:true})},
  async collaborationDeltaRound(cp){events.push('records:'+cp.client_key);return {revision:2,applied:true};},
  async checkCheckpointPhotos(cp){events.push('photos:'+cp.client_key);enteredPhotos();await hold;}
 };
 globals.deliverCheckpointPhotos=globals.checkCheckpointPhotos;
 globals.window=globals;
 const activeCheck=runtime.slice(runtime.indexOf('function checkpointReplicaActive('),runtime.indexOf('async function checkCheckpointPhotos('));
 const round=vm.runInNewContext(activeCheck+built.slice(start,end)+'\ncollaborationMetadataRound',globals);
 const context={owner:'a',assertCurrent(){},report(){}};
 const pending=round(ids,context);
 // The old order enters this gate before either simulated device edit is exchanged.
 await Promise.race([entered,pending.then(()=>{throw Error('Photo check did not run');})]);
 assert.deepEqual(events,['records:one','records:two','photos:one']);
 releasePhotos();
 assert.equal((await pending).changed,2);
 assert.deepEqual(events,['records:one','records:two','photos:one','photos:two']);
 const active=bindings.get('one');
 for(const binding of [{...active,phase:'staging'},
   ...['ownerId','projectId','deviceId'].map(key=>({...active,scope:{...active.scope,[key]:'other'}}))]){
  bindings.set('one',binding);events.length=0;
  await round(ids,context);
  assert.deepEqual(events,['photos:one','records:one','records:two','photos:two']);
 }
}
(async()=>{
 const {state,boot}=fixture();for(const row of state.rows)state.files.set(row.client_key,blob);
 // Partial upload, process restart, then idempotent catch-up.
 for(let n=0;n<10;n++)await boot()();
 assert.equal(state.registered.size,69);assert.equal(state.files.size,69);
 const x=fixture();x.state.files.set(x.state.rows[8].client_key,blob);
 await x.boot()();await x.boot()();assert.deepEqual([...x.state.registered],[x.state.rows[8].client_key]);
 const y=fixture();y.state.files.set(y.state.rows[0].client_key,new Blob(['wrong photo bytes!']));
 await y.boot()();assert.equal(y.state.registered.size,0);
 y.state.projects.push({id:'other',drawings:[{id:'sheet'}]});y.state.files.set(y.state.rows[8].client_key,blob);
 await y.boot()();assert.equal(y.state.registered.size,0);
 const z=fixture();z.state.files.set(z.state.rows[0].client_key,blob);z.state.readHook=()=>{z.state.owner='b';};
 await assert.rejects(z.boot()());assert.equal(z.state.registered.size,0);
 const b=fixture();b.state.binding={phase:'detached',scope:{ownerId:'a',projectId:'cloud'}};
 await assert.rejects(b.boot()());assert.equal(b.state.registered.size,0);
 const built=fs.readFileSync('sentlog/cloud-sync.js','utf8');
 assert(built.includes(runtime.trim()));
 await verifyRecordPriority(built);
 const idle=built.split('\n').find(line=>line.startsWith('window.sentlogCloudIdle='));
 let clock=0,stopAt=46000,checks=0;
 const worker={get running(){return clock<stopAt;},releaseWaiters(){}};
 const fake={window:{},Date:{now:()=>clock},syncing:false,mergeBusy:true,
  collaborationMetadataWorker:worker,collaborationFileWorker:worker,sleep:async ms=>{clock+=ms;}};
 vm.runInNewContext(idle,fake);
 await fake.window.sentlogCloudIdle({onMergeWait:()=>{checks++;}});
 assert(checks>0&&clock>=46000);
 clock=0;await assert.rejects(fake.window.sentlogCloudIdle(),/復元/);
 clock=0;stopAt=Infinity;await assert.rejects(fake.window.sentlogCloudIdle({onMergeWait(){}}),/統合を開始できません/);
 clock=0;await assert.rejects(fake.window.sentlogCloudIdle({onMergeWait(){throw Error('closed');}}),/closed/);
 console.log('PASS manual merge survives 46 seconds of work, returns on a stall or cancellation, and retains the restore timeout');
 assert(built.includes('withoutPhotos:window.sentlogDeltaOwnsProject(cloudProject.id)'));
 console.log('PASS 69 photos after restart, partial device, mismatch, drawing ownership, detached project, account switch and assembled sync entry');
})().catch(error=>{console.error(error);process.exitCode=1;});
