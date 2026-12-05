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
  projects:[{id:'project',drawings:[{id:'sheet'}]}],active:true,binding:null,readHook:null,restCalls:0};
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
   async rest(path,opts,validate){validate();state.restCalls++;const q=JSON.parse(opts.body);assert.equal(q.p_device_id,'dev');assert.equal(q.p_project_id,'cloud');
    return state.rows.filter(r=>r.client_key>q.p_after&&!state.registered.has(r.client_key)).slice(0,q.p_limit);}
  };
  globals.window=globals;
  const run=vm.runInNewContext(runtime+'\ndeliverCheckpointPhotos',globals);
  return ()=>run(project,'dev',ctx);
 }
 return {state,boot};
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
 const old=fixture();old.state.binding={phase:'active',scope:{ownerId:'a',projectId:'cloud',deviceId:'old-dev'}};
 old.state.files.set(old.state.rows[0].client_key,blob);
 await assert.rejects(old.boot()());assert.equal(old.state.restCalls,0);assert.equal(old.state.registered.size,0);
 const current=fixture();current.state.binding={phase:'active',scope:{ownerId:'a',projectId:'cloud',deviceId:'dev'}};
 current.state.files.set(current.state.rows[0].client_key,blob);
 await current.boot()();assert.equal(current.state.registered.size,1);
 const metadata=built.slice(built.indexOf('async function collaborationMetadataRound(ids,context){'),built.indexOf('function collaborationCollectPhotos'));
 const protect=metadata.indexOf('await sentlogAuthorizeScopedDevice(cp);'),repair=metadata.indexOf('await deliverCheckpointPhotos(cp,deviceId,context)'),mode=metadata.indexOf("stage='保存方式の確認'");
 assert(protect>=0&&protect<repair&&repair<mode,'checkpoint repair must follow the protected-device guard');
 assert(metadata.includes('if(!readingProjectFiles.has(id))window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);'));
 assert(built.includes('readingProjectFiles.delete(id);window.SentlogRecords?.evictProject?.(id);window.SentlogIphoneSyncRestartGuard?.finish(restartTicket);'));
 assert(built.includes('withoutPhotos:window.sentlogDeltaOwnsProject(cloudProject.id)'));
 console.log('PASS 69 photos after restart, partial device, mismatch, drawing ownership, detached project, account switch and assembled sync entry');
})().catch(error=>{console.error(error);process.exitCode=1;});
