'use strict';
// Disposable model and fake authenticated REST: no live user/device writes.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const src=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
const assertStart=src.indexOf('function collaborationAssertOwner(owner){');
const assertEnd=src.indexOf('\nfunction collaborationAvailable()',assertStart);
const start=src.indexOf('async function collaborationEnsureDevice(){');
const end=src.indexOf('\nfunction collaborationNormalizeRecord(',start);
assert(assertStart>=0&&assertEnd>assertStart&&start>=0&&end>start,
  'production collaborative device registration must be present');
assert(src.includes('let collaborationRegistrationFlight=null;'));
const registration='let collaborationRegistrationFlight=null;\nlet collaborationDeviceCache=null;\nconst collaborationDeviceSeen=new Map();\n'+
  src.slice(assertStart,assertEnd)+'\n'+src.slice(start,end)+'\nthis.verify=collaborationEnsureDevice;';
const camera=require('../sentlog/collaboration-photos.js');
const photoSrc=fs.readFileSync('sentlog/collaboration-photos.js','utf8');
assert(photoSrc.includes("originals.getOriginalMeta(entry.storageDrawingId,entry.photoId)"),
 'a failed photo save must not scan all original photos');
function gate(){let release;const promise=new Promise(r=>release=r);return {promise,release};}
const common=new Map(),safety={posts:0,patches:0,lockCalls:0},pause=gate();
let serverId='registered-device';
const storage={getItem:key=>common.get(key)||null,setItem:(key,value)=>common.set(key,value)};
let serial=Promise.resolve();
const locks={request:async(name,fn)=>{safety.lockCalls++;const prior=serial,open=gate();serial=prior.then(()=>open.promise);await prior;try{return await fn()}finally{open.release();}}};
function page(owner='owner-1'){
 const ctx={Promise,Error,Date,Map,window:{SentlogRecords:{ready:true,deltaJournal:{listBindingStatesSync:()=>[]}}},navigator:{locks},session:{user:{id:owner}},localStorage:storage,DEVICE_KEY:'device',
  ensureSession:async()=>{},enc:encodeURIComponent,deviceName:()=> 'iPhone セントログ',deviceType:()=> 'iphone',
  rest:async(path,options)=>{
    if(path.startsWith('/rest/v1/sentlog_devices?'))return common.get('device')?[{id:common.get('device'),active:true}]:[];
    if(path.startsWith('/rest/v1/rpc/sentlog_register_device')){safety.posts++;await pause.promise;return serverId;}
    if(options?.method==='PATCH'){safety.patches++;return null;}
    throw Error('unexpected endpoint '+path);
  }};
 vm.createContext(ctx);vm.runInContext(registration,ctx);
 return ctx;
}
(async()=>{
 const p1=page(),p2=page();
 const a=p1.verify(),b=p1.verify(),c=p2.verify();
 await Promise.resolve();await Promise.resolve();
 pause.release();
 const ids=await Promise.all([a,b,c]);
 assert.deepEqual(ids,[serverId,serverId,serverId]);
 assert.equal(safety.posts,1,'two workers and a second tab must share one registration');
 assert.equal(common.get('device'),serverId);
 assert(safety.lockCalls>=2);
 await p1.verify();
 assert.equal(safety.posts,1,'an already registered device cannot be re-registered');

 const id='record-1',unchanged={id:'record-2',photos:[{id:'old',name:'existing.jpg'}]};
 const drawing={shapes:[{id,photos:[],memo:'note'},unchanged,...Array.from({length:1800},(_,i)=>({id:'r-'+i,photos:[],memo:'long history '+i}))],
   pageSettings:{'1':{scale:100}},collabDeletedRecords:[{id:'history'}]};
 const other={id:'other-project',drawings:[]};
 const project={id:'project',drawings:[{id:'drawing',photoCount:0,shapeCount:drawing.shapes.length}]};
 const ws={projects:[other,project]};
 const target={projectId:'project',drawingId:'drawing',recordId:id};
 const photo={id:'new-photo',name:'capture.jpg'},entry={photoId:photo.id,actor:{deviceId:'device'},at:123};
 const result=camera.appendLatest(ws,drawing,target,photo,entry,null,123);
 assert.equal(result.changed,true);
 assert.equal(result.drawing.shapes[0].photos[0].id,photo.id);
 assert.equal(drawing.shapes[0].photos.length,0,'prior record must remain unchanged');
 assert.equal(result.drawing.shapes[1],unchanged,'large unrelated records must not be cloned');
 assert.equal(result.drawing.shapes.at(-1),drawing.shapes.at(-1),'large stable records must stay shared');
 assert.equal(result.workspace.projects[0],other,'other projects must not be cloned or modified');
 assert.equal(result.workspace.projects[1].drawings[0].photoCount,2,'existing plus new photo must be counted');
 assert.equal(project.drawings[0].photoCount,0,'prior metadata unchanged');
 assert.equal(result.drawing.pageSettings,drawing.pageSettings,'page settings must be preserved');
 assert.equal(result.drawing.collabDeletedRecords,drawing.collabDeletedRecords,'deleted histories must be preserved');
 const again=camera.appendLatest(result.workspace,result.drawing,target,photo,entry,null,124);
 assert.equal(again.changed,false,'retrying the same photo is idempotent');
 console.log('PASS iPhone login single-flight across workers/tabs, owner-scoped exact photo lookups, 1800-record low-memory attachment and idempotent retry');
})().catch(e=>{console.error(e);process.exitCode=1;});
