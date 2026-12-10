'use strict';
/* Synthetic two-project fixtures. Never connect to Supabase or user storage. */
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),{webcrypto}=require('node:crypto');
const {IDBFactory,IDBKeyRange,IDBObjectStore}=require('fake-indexeddb');
const path=require('node:path');
const ROOT=path.join(__dirname,'..');
const WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:',SYNC='sentlogCloudProjectSyncV2:',PREFIX='__sentlog_record__:';
const META='__sentlog_records_meta_v130__',ARCHIVE='__sentlog_records_archive_v130__',LOG='sentlog_delta_journal_v1',CONTROL='sentlog_delta_control_v1';
const TOMBSTONES='sentlogDeviceProjectPurgesV1';
const PIN_PREFIX='__sentlog_device_purge_pin_v1:';
const A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CA='cccccccc-cccc-4ccc-8ccc-cccccccccccc',CB='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OWNER='eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',DEVICE='ffffffff-ffff-4fff-8fff-ffffffffffff';
const DA='drawing-a',DAR='drawing-a-retired',DB='drawing-b';
const scopes={a:{ownerId:OWNER,projectId:CA,deviceId:DEVICE},b:{ownerId:OWNER,projectId:CB,deviceId:DEVICE}};
const databases=[['surveyFieldNoteDB',2,['files',LOG,CONTROL]],['sentlog-original-photos-v1',1,['photos','meta']],['sentlog-delta-migration-v1',1,['sessions','items']],['sentlog-delta-assets-v1',1,['assets']],['sentlog-delta-v1',1,['replicas']]];
const text=value=>JSON.stringify(value);
const cutoffKey=id=>'cutoff-file:'+text(['binding-'+id,0]);
const blob=value=>new Blob([value],{type:'image/jpeg'});
const scalar=value=>value===undefined?'__undefined__':value;
function storage(initial={}){
 const values=new Map(Object.entries(initial));
 return {get length(){return values.size;},key:i=>[...values.keys()][i]??null,getItem:key=>values.get(String(key))??null,
 setItem:(key,value)=>values.set(String(key),String(value)),removeItem:key=>values.delete(String(key)),values};
}
function locks(blocked=new Set()){
 const busy=new Set(),calls=[];
 return {calls,busy,blocked,async request(name,options,run){
  calls.push({name,options});
  if(blocked.has(name)||busy.has(name))return run(null);
  busy.add(name);try{return await run({name,mode:'exclusive'});}finally{busy.delete(name);}
 }};
}
function open(factory,name,version,stores){
 return new Promise((resolve,reject)=>{const q=factory.open(name,version);q.onupgradeneeded=()=>{
  for(const s of stores){const store=q.result.createObjectStore(s,name==='sentlog-original-photos-v1'&&s==='meta'?{keyPath:'key'}:undefined);
   if(name==='sentlog-original-photos-v1'&&s==='meta'){store.createIndex('projectId','projectId');store.createIndex('createdAt','createdAt');store.createIndex('exportedAt','exportedAt');}
  }
 };q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
}
async function transaction(factory,name,mode,action){
 const config=databases.find(x=>x[0]===name),db=await open(factory,...config);
 try{return await new Promise((resolve,reject)=>{const tx=db.transaction(config[2],mode);let value;
  tx.oncomplete=()=>resolve(value);tx.onabort=()=>reject(tx.error||Error('transaction aborted'));tx.onerror=()=>{};
  try{value=action(tx);}catch(error){tx.abort();reject(error);}
 });}finally{db.close();}
}
async function write(factory,name,rows){return transaction(factory,name,'readwrite',tx=>{
 for(const [store,key,value]of rows){const s=tx.objectStore(store);if(s.keyPath)s.put(value);else s.put(value,key);}
});}
async function read(factory,name){const result={};await transaction(factory,name,'readonly',tx=>{
 for(const storeName of tx.objectStoreNames){const store=tx.objectStore(storeName),entries=[];result[storeName]=entries;
  const q=store.openCursor();q.onsuccess=()=>{const c=q.result;if(!c)return;entries.push([c.key,c.value]);c.continue();};
 }
});return result;}
async function canonical(value){
 if(value instanceof Blob)return {__blob:Buffer.from(await value.arrayBuffer()).toString('hex'),type:value.type};
 if(value instanceof ArrayBuffer)return {__arrayBuffer:Buffer.from(value).toString('hex')};
 if(Array.isArray(value))return Promise.all(value.map(canonical));
 if(value&&typeof value==='object'){const out={};for(const k of Object.keys(value).sort())out[k]=await canonical(value[k]);return out;}
 return scalar(value);
}
async function snapshot(f){const result={local:[...f.localStorage.values].sort(([a],[b])=>a.localeCompare(b))};for(const [name]of databases)result[name]=await read(f.indexedDB,name);return canonical(result);}
function state(id,name){return {name,shapes:[{id:'record-'+id,type:'crack',memo:'memo '+id,photos:[{id:'photo-'+id,name:'test.jpg'}]}],collabDeletedRecords:[]};}
async function fixture(options={}){
 const indexedDB=new IDBFactory(),localStorage=storage(),lockManager=locks(),states={a:state(DA,'A'),ar:state(DAR,'A retired'),b:state(DB,'B')};
 const projects=[{id:A,name:'Delete target',drawings:[{id:DA,name:'A.pdf'}],deltaMetadata:{retainedDrawings:[{meta:{id:DAR,name:'A deleted drawing.pdf'},state:states.ar}]}},
  {id:B,name:'Keep target',drawings:[{id:DB,name:'B.pdf'}]}];
 if(options.sharedDrawing)projects[1].drawings.push({id:DA,name:'shared A drawing'});
 const workspace={projects},raw=text(workspace),rawB=text({projects:[projects[1]]});
 localStorage.setItem('sentlogRecordsReadyV130','1');
 localStorage.setItem('sentlogCloudSessionV1',text({access_token:'synthetic-do-not-send',user:{id:OWNER}}));
 localStorage.setItem('sentlogCloudDeviceV1',DEVICE);
 localStorage.setItem('unrelated-shinwa-setting','must remain');
 const fileA=blob('A current photo bytes'),fileB=blob('B current photo bytes'),oldA=blob('A historic bytes'),oldB=blob('B historic bytes');
 const scopeA=text(Object.values(scopes.a)),scopeB=text(Object.values(scopes.b));
 const makeBinding=(id,scope,project,draw)=>({version:1,kind:'binding',id:'binding-'+id,localProjectId:id,scope,phase:'active',baselineId:'baseline-'+id,actor:{deviceId:DEVICE,deviceName:'Synthetic phone'},metadataRecords:{},cutoffSeq:0,ackedSeq:3,
  cutoff:{version:1,kind:'sentlog-journal-cutoff',bindingId:'binding-'+id,localProjectId:id,scope,cutoffSeq:0,snapshot:{project,drawings:[{meta:project.drawings[0],state:states[draw]}]},
   rawEntries:[[WS,raw],[DRAW+project.drawings[0].id,text(states[draw])]],files:[{key:'photo:'+project.drawings[0].id+':photo-'+project.drawings[0].id,valueRef:cutoffKey(id)}]}});
 const rowA={version:1,kind:'sentlog-app-intent',id:'wal-a',seq:1,projectIds:[A],drawingIds:[DA],workspaceBefore:raw,workspaceAfter:raw,
  contexts:[{operation:'file-write',context:{projectId:A}}],changes:[{key:DRAW+DA,before:text(states.a),after:text(states.a)}],files:[{key:'photo:'+DA+':photo-'+DA,before:oldA,after:fileA}]};
 const rowB={version:1,kind:'sentlog-app-intent',id:'wal-b',seq:2,projectIds:[B],drawingIds:[DB],workspaceBefore:rawB,workspaceAfter:rawB,
  contexts:[{operation:'file-write',context:{projectId:B}}],changes:[{key:DRAW+DB,before:text(states.b),after:text(states.b)}],files:[{key:'photo:'+DB+':photo-'+DB,before:oldB,after:fileB}]};
 const mixed={version:1,kind:'sentlog-app-intent',id:'wal-mixed',seq:3,projectIds:[A,B],drawingIds:[DA,DB],workspaceBefore:raw,workspaceAfter:raw,
  contexts:[],changes:[{key:WS,before:raw,after:raw},{key:DRAW+DA,before:text(states.a),after:text(states.a)},{key:DRAW+DB,before:text(states.b),after:text(states.b)}],
  files:[{key:'photo:'+DA+':photo-'+DA,before:oldA,after:fileA},{key:'photo:'+DB+':photo-'+DB,before:oldB,after:fileB}]};
 await write(indexedDB,'surveyFieldNoteDB',[
  ['files',PREFIX+WS,raw],['files',PREFIX+DRAW+DA,text(states.a)],['files',PREFIX+DRAW+DAR,text(states.ar)],['files',PREFIX+DRAW+DB,text(states.b)],
  ['files',PREFIX+SYNC+A,text({cloudProjectId:CA,revision:9})],['files',PREFIX+SYNC+B,text({cloudProjectId:CB,revision:9})],
  ['files',META,{schema:1,revision:7,migratedAt:'2026-01-01T00:00:00Z',legacyCount:0}],
  ['files',ARCHIVE,{migratedAt:'2026-01-01T00:00:00Z',entries:[[WS,raw],[DRAW+DA,text(states.a)],[DRAW+DB,text(states.b)]]}],
  ['files','background:'+DA,blob('A PDF bytes')],['files','background:'+DAR,blob('A retained PDF bytes')],['files','background:'+DB,blob('B PDF bytes')],
  ['files','photo:'+DA+':photo-'+DA,fileA],['files','photo:'+DB+':photo-'+DB,fileB],
  ['files','page-replace-backup:'+DA,blob('A old PDF bytes')],['files','page-replace-backup-meta:'+DA,{drawingId:DA}],
  [LOG,1,rowA],[LOG,2,rowB],[LOG,3,mixed],
  [CONTROL,'clock',3],[CONTROL,'file:photo:'+DA+':photo-'+DA,2],[CONTROL,'file:photo:'+DB+':photo-'+DB,2],
  [CONTROL,'binding:'+A,makeBinding(A,scopes.a,projects[0],'a')],[CONTROL,'binding:'+B,makeBinding(B,scopes.b,projects[1],'b')],
  [CONTROL,cutoffKey(A),{version:1,kind:'cutoff-file',id:cutoffKey(A),bindingId:'binding-'+A,revision:1,localProjectId:A,scope:scopes.a,key:'photo:'+DA+':photo-'+DA,value:oldA}],
  [CONTROL,cutoffKey(B),{version:1,kind:'cutoff-file',id:cutoffKey(B),bindingId:'binding-'+B,revision:1,localProjectId:B,scope:scopes.b,key:'photo:'+DB+':photo-'+DB,value:oldB}],
 ]);
 await write(indexedDB,'sentlog-original-photos-v1',[
  ['photos',DA+':photo-'+DA,blob('A camera original bytes')],['meta',null,{key:DA+':photo-'+DA,projectId:A,drawingId:DA,photoId:'photo-'+DA,size:23,createdAt:1}],
  ['photos',DB+':photo-'+DB,blob('B camera original bytes')],['meta',null,{key:DB+':photo-'+DB,projectId:B,drawingId:DB,photoId:'photo-'+DB,size:23,createdAt:2}],
 ]);
 await write(indexedDB,'sentlog-delta-migration-v1',[
  ['sessions',[scopeA,'migration-a'],{version:1,id:'migration-a',localProjectId:A,scope:scopes.a,manifest:[]}],
  ['sessions',[scopeB,'migration-b'],{version:1,id:'migration-b',localProjectId:B,scope:scopes.b,manifest:[]}],
  ['items',[scopeA,'migration-a',0],{index:0,descriptor:{key:text(['photo','photo:'+DA+':photo-'+DA])},value:oldA}],
  ['items',[scopeB,'migration-b',0],{index:0,descriptor:{key:text(['photo','photo:'+DB+':photo-'+DB])},value:oldB}],
 ]);
 await write(indexedDB,'sentlog-delta-assets-v1',[
  ['assets',text([OWNER,CA,DEVICE,'asset-a']),{scope:scopes.a,reference:{ownerId:OWNER,projectId:CA,assetId:'asset-a',drawingId:DA},blob:fileA}],
  ['assets',text([OWNER,CB,DEVICE,'asset-b']),{scope:scopes.b,reference:{ownerId:OWNER,projectId:CB,assetId:'asset-b',drawingId:DB},blob:fileB}],
 ]);
 await write(indexedDB,'sentlog-delta-v1',[
  ['replicas',scopeA,{storageVersion:1,revision:1,scope:scopes.a,state:{version:2,scope:scopes.a,cursor:3,records:{[DA+'|record']:states.a},outbox:[]}}],
  ['replicas',scopeB,{storageVersion:1,revision:1,scope:scopes.b,state:{version:2,scope:scopes.b,cursor:3,records:{[DB+'|record']:states.b},outbox:[]}}],
 ]);
 return {indexedDB,localStorage,locks:lockManager,projects,states,raw,rawB,scopeA,scopeB};
}
function client(f,extra={}){
 const core=require(path.join(ROOT,'sentlog/device-project-purge-store.js'));
 return core.create({indexedDB:f.indexedDB,IDBKeyRange,localStorage:f.localStorage,locks:f.locks,now:()=>Date.parse('2026-12-09T15:00:00Z'),...extra});
}
// Audit real object-store requests, including value cursors whose value has
// already been cloned by IndexedDB before the application reads cursor.value.
// This catches costly unrelated-photo reads even when the purge callback does
// not explicitly use that value. The fixture and assertions run outside it.
async function auditPayloadReads(action){
 const reads=[],keyVisits=[],scans=[],methods=['openCursor','openKeyCursor','get','getAll','getAllRecords'],saved=new Map();
 const watched=new Set(['surveyFieldNoteDB/files','sentlog-original-photos-v1/photos','sentlog-delta-migration-v1/items']);
 for(const method of methods){
  const original=IDBObjectStore.prototype[method];if(typeof original!=='function')continue;saved.set(method,original);
  IDBObjectStore.prototype[method]=function(...args){
   const location=this.transaction.db.name+'/'+this.name,request=original.apply(this,args);
   if(watched.has(location)){
    if(method==='get')reads.push({location,key:args[0],method});
    if(method==='getAll'||method==='getAllRecords')scans.push({location,method});
    if(method==='openCursor'||method==='openKeyCursor')request.addEventListener('success',()=>{
     const cursor=request.result;if(!cursor)return;
     (method==='openCursor'?reads:keyVisits).push({location,key:cursor.primaryKey,method,mode:this.transaction.mode});
    });
   }
   return request;
  };
 }
 try{return {value:await action(),reads,keyVisits,scans};}
 finally{for(const [method,original]of saved)IDBObjectStore.prototype[method]=original;}
}
async function bounded(action,milliseconds=2000){
 let timer;try{return await Promise.race([Promise.resolve().then(action),new Promise((_,reject)=>{
  timer=setTimeout(()=>reject(Error('Test operation did not settle within its watchdog bound')),milliseconds);
 })]);}finally{clearTimeout(timer);}
}
const purgeOptions={localProjectId:A,expectedName:'Delete target',confirmed:true};
async function preservedB(f,before){
 const after=await snapshot(f),main=after.surveyFieldNoteDB,oldMain=before.surveyFieldNoteDB;
 for(const key of [PREFIX+DRAW+DB,PREFIX+SYNC+B,'background:'+DB,'photo:'+DB+':photo-'+DB])
  assert.deepEqual(main.files.find(x=>x[0]===key),oldMain.files.find(x=>x[0]===key),'other project file: '+key);
 assert.deepEqual(main[LOG].find(x=>x[0]===2),oldMain[LOG].find(x=>x[0]===2),'unrelated journal row remains byte for byte');
 assert.deepEqual(main[CONTROL].find(x=>x[0]===cutoffKey(B)),oldMain[CONTROL].find(x=>x[0]===cutoffKey(B)),'unrelated cutoff photo preserved');
 for(const name of ['sentlog-original-photos-v1','sentlog-delta-migration-v1','sentlog-delta-assets-v1','sentlog-delta-v1']){
  for(const [store,rows]of Object.entries(after[name]))for(const row of rows){
   if(JSON.stringify(row[0]).includes(DB)||JSON.stringify(row[0]).includes(CB)){
    assert.deepEqual(row,before[name][store].find(x=>text(x[0])===text(row[0])),'other project '+name+'/'+store);
   }
  }
 }
 assert.equal(f.localStorage.getItem('unrelated-shinwa-setting'),'must remain');
 assert.equal(f.localStorage.getItem('sentlogCloudSessionV1'),before.local.find(x=>x[0]==='sentlogCloudSessionV1')[1]);
 return after;
}
async function assertDeleted(f,before){
 const after=await preservedB(f,before),main=after.surveyFieldNoteDB;
 const workspace=JSON.parse(main.files.find(x=>x[0]===PREFIX+WS)[1]);
 assert.deepEqual(workspace.projects.map(p=>p.id),[B]);
 assert.equal(main.files.filter(x=>typeof x[0]==='string'&&[DA,DAR].some(id=>x[0]===PREFIX+DRAW+id||x[0]==='background:'+id||x[0].startsWith('photo:'+id+':'))).length,0);
 const mixed=main[LOG].find(x=>x[0]===3)?.[1];
 assert(mixed,'mixed journal with other-project content must remain');
 assert.deepEqual(mixed.projectIds,[B]);
 assert.deepEqual(mixed.drawingIds,[DB]);
 assert.equal(mixed.files.length,1);assert.equal(mixed.files[0].key,'photo:'+DB+':photo-'+DB);
 assert.equal(main[CONTROL].some(x=>x[0]==='binding:'+A||x[0]===cutoffKey(A)),false);
 for(const name of ['sentlog-delta-migration-v1','sentlog-delta-assets-v1','sentlog-delta-v1']){
  for(const rows of Object.values(after[name]))for(const row of rows)assert(!JSON.stringify(row[0]).includes(CA),'selected scoped rows removed: '+name);
 }
 for(const rows of Object.values(after['sentlog-original-photos-v1']))assert(rows.every(x=>!String(x[0]).startsWith(DA+':')),'camera original removed');
 assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleted');
 return after;
}
const cases=[];
function test(name,run){cases.push({name,run});}
test('full local project cleanup removes five stores and history while retaining unrelated data',async()=>{
 const f=await fixture(),before=await snapshot(f),progress=[];const c=client(f);
 const scan=await c.inspect();assert(scan.projects.some(x=>x.localProjectId===A));assert(scan.projects.some(x=>x.localProjectId===B));
 await c.purge({...purgeOptions,onProgress:value=>progress.push(value)});await assertDeleted(f,before);
 assert(f.locks.calls.some(x=>x.name==='sentlog-record-writer-v130'));
 assert(f.locks.calls.some(x=>x.name==='sentlog-original-photo-export-source-v1'));
 assert(f.locks.calls.every(x=>x.options.ifAvailable===true),'never wait behind another editing tab');
});
test('wrong project name and missing confirmation are rejected without data mutation',async()=>{
 const f=await fixture(),before=await snapshot(f),c=client(f);
 await assert.rejects(c.purge({...purgeOptions,expectedName:'wrong'}));assert.deepEqual(await snapshot(f),before);
 await assert.rejects(c.purge({...purgeOptions,confirmed:false}));assert.deepEqual(await snapshot(f),before);
});
test('active editor and original export locks reject deletion without changes',async()=>{
 for(const name of ['sentlog-record-writer-v130','sentlog-original-photo-export-source-v1']){
  const f=await fixture(),before=await snapshot(f);f.locks.blocked.add(name);
  await assert.rejects(client(f).purge(purgeOptions));assert.deepEqual(await snapshot(f),before);
 }
});
test('corrupt deletion markers fail closed before deleting any project',async()=>{
 const f=await fixture();f.localStorage.setItem(TOMBSTONES,'{broken');const before=await snapshot(f);
 await assert.rejects(client(f).purge(purgeOptions));assert.deepEqual(await snapshot(f),before);
});
test('shared drawing ownership is rejected instead of deleting another project files',async()=>{
 const f=await fixture({sharedDrawing:true}),before=await snapshot(f);
 await assert.rejects(client(f).purge(purgeOptions));assert.deepEqual(await snapshot(f),before);
});
test('completed deletion can be safely retried and must still match selected project name',async()=>{
 const f=await fixture(),c=client(f),before=await snapshot(f);await c.purge(purgeOptions);await assertDeleted(f,before);
 await assert.rejects(c.purge({...purgeOptions,expectedName:'wrong'}));
 await c.purge(purgeOptions);await assertDeleted(f,before);
});
test('interrupted local deletion resumes from its durable marker and preserves other project',async()=>{
 const f=await fixture(),before=await snapshot(f);let stopped=false;
 const c=client(f,{onCheckpoint:()=>{if(!stopped){stopped=true;throw Error('simulated browser shutdown');}}});
 await assert.rejects(c.purge(purgeOptions),/simulated browser shutdown/);assert(stopped,'checkpoint interruption hook reached');
 await preservedB(f,before);
 assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
 await client(f).purge(purgeOptions);await assertDeleted(f,before);
});
test('cross-project immutable fixture contains no deleted bytes after cleanup',async()=>{
 const f=await fixture(),before=await snapshot(f);await client(f).purge(purgeOptions);const after=await assertDeleted(f,before);
 const serialized=JSON.stringify(after);
 for(const bytes of ['A current photo bytes','A historic bytes','A camera original bytes','A retained PDF bytes','A old PDF bytes']){
  assert(!serialized.includes(Buffer.from(bytes).toString('hex')),'selected bytes still retained: '+bytes);
 }
 assert(serialized.includes(Buffer.from('B historic bytes').toString('hex')),'other project retained preimage missing');
});
test('another project claiming a mixed journal row blocks deletion before its proof is changed',async()=>{
 const f=await fixture();await write(f.indexedDB,'surveyFieldNoteDB',[[CONTROL,'claim:'+B,{version:1,kind:'claim',id:'claim-b',localProjectId:B,scope:scopes.b,rowIds:['wal-mixed']}]]);
 const before=await snapshot(f);await assert.rejects(client(f).purge(purgeOptions));assert.deepEqual(await snapshot(f),before);
});
test('mismatched scoped asset identity blocks deletion before any file is removed',async()=>{
 const f=await fixture();await write(f.indexedDB,'sentlog-delta-assets-v1',[
  ['assets',text([OWNER,CB,DEVICE,'bad-key']),{scope:scopes.a,reference:{ownerId:OWNER,projectId:CA,assetId:'bad-key',drawingId:DA},blob:blob('must not be deleted under mismatched identity')}]
 ]);
 const before=await snapshot(f);await assert.rejects(client(f).purge(purgeOptions));assert.deepEqual(await snapshot(f),before);
});
test('every committed database stage supports interruption and exact same-project resumption',async()=>{
 const f=await fixture(),stages=[];await client(f,{onCheckpoint:({stage})=>stages.push(stage)}).purge(purgeOptions);
 assert(stages.length>=9,'all independent stores and main journal/files reached');
 for(let stopAt=0;stopAt<stages.length;stopAt++){
  const g=await fixture(),before=await snapshot(g);let n=0;
  await assert.rejects(client(g,{onCheckpoint:()=>{if(n++===stopAt)throw Error('cut after stage '+stopAt);}}).purge(purgeOptions),/cut after stage/);
  await preservedB(g,before);
  assert.equal(JSON.parse(g.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
  await assert.rejects(client(g).purge({...purgeOptions,expectedName:'wrong project'}));
  await client(g).purge(purgeOptions);await assertDeleted(g,before);
 }
});
test('cursor batch interruption resumes without skipping selected files or collecting all Blobs',async()=>{
 const f=await fixture(),rows=[];
 for(let i=0;i<190;i++)rows.push(['files','photo:'+DA+':extra-'+String(i).padStart(4,'0'),blob('A extra '+i)]);
 for(let i=0;i<80;i++)rows.push(['files','photo:'+DB+':extra-'+String(i).padStart(4,'0'),blob('B extra '+i)]);
 await write(f.indexedDB,'surveyFieldNoteDB',rows);const before=await snapshot(f);let batches=0;
 await assert.rejects(client(f,{onCheckpoint:({stage})=>{if(stage==='files'&&++batches===2)throw Error('cut second files batch');}}).purge(purgeOptions),/cut second files batch/);
 await preservedB(f,before);await client(f).purge(purgeOptions);const after=await assertDeleted(f,before);
 const bRows=before.surveyFieldNoteDB.files.filter(([key])=>key.startsWith('photo:'+DB+':extra-'));
 for(const row of bRows)assert.deepEqual(after.surveyFieldNoteDB.files.find(([k])=>k===row[0]),row);
 assert.equal(after.surveyFieldNoteDB.files.filter(([key])=>key.startsWith('photo:'+DA+':extra-')).length,0);
});
test('large unrelated photo stores are scanned by key without loading their payloads or revisiting a batch prefix',async()=>{
 const f=await fixture(),count=2048,mainRows=[],originalRows=[],migrationRows=[];
 for(let i=0;i<count;i++){
  const suffix=String(i).padStart(5,'0');
  mainRows.push(['files','photo:'+DB+':bulk-'+suffix,blob('B current bulk '+suffix)]);
  originalRows.push(['photos',DB+':bulk-'+suffix,blob('B original bulk '+suffix)]);
  migrationRows.push(['items',[f.scopeB,'bulk-b',i],{index:i,value:blob('B migration bulk '+suffix)}]);
 }
 await write(f.indexedDB,'surveyFieldNoteDB',mainRows);
 await write(f.indexedDB,'sentlog-original-photos-v1',originalRows);
 await write(f.indexedDB,'sentlog-delta-migration-v1',migrationRows);
 const before=await snapshot(f),audit=await auditPayloadReads(()=>client(f).purge(purgeOptions));
 assert(audit.value.completed);assert(audit.reads.length>0,'audit must observe selected and metadata reads');
 const unrelated=({location,key})=>location==='surveyFieldNoteDB/files'?String(key).startsWith('photo:'+DB+':'):
  location==='sentlog-original-photos-v1/photos'?String(key).startsWith(DB+':'):
  Array.isArray(key)&&key[0]===f.scopeB;
 assert.deepEqual(audit.reads.filter(unrelated),[],'unrelated Blob values must never be deserialized during deletion or final verification');
 assert.deepEqual(audit.scans,[],'bulk value reads would rematerialize every other project photo');
 for(const location of ['surveyFieldNoteDB/files','sentlog-original-photos-v1/photos','sentlog-delta-migration-v1/items']){
  const visits=audit.keyVisits.filter(x=>x.location===location&&x.mode==='readwrite');
  assert(visits.length>=count,'all stored keys must be considered: '+location);
  assert.equal(new Set(visits.map(x=>text(x.key))).size,visits.length,'a committed batch must resume beyond its last key: '+location);
 }
 const after=await assertDeleted(f,before);
 for(const [name,store,rows]of [['surveyFieldNoteDB','files',mainRows],['sentlog-original-photos-v1','photos',originalRows],['sentlog-delta-migration-v1','items',migrationRows]]){
  const remaining=new Map(after[name][store].map(([k,v])=>[text(k),v]));
  for(const [,key,value]of rows)assert.deepEqual(remaining.get(text(key)),await canonical(value),'unrelated bulk value preserved: '+name+'/'+text(key));
 }
});
test('preflight, deletion, and final verification all report distinct progress without resetting the processed count',async()=>{
 const f=await fixture(),updates=[];
 await client(f).purge({...purgeOptions,onProgress:value=>updates.push({...value,marker:f.localStorage.getItem(TOMBSTONES)})});
 const prepared=updates.findIndex(x=>x.stage==='prepared'),complete=updates.findIndex(x=>x.stage==='complete');
 assert(prepared>=0&&complete>prepared);
 assert(updates.slice(0,prepared).some(x=>x.stage.startsWith('preflight:')),'long safety scans must report work before deletion starts');
 assert(updates.slice(0,prepared).every(x=>x.marker===null),'preflight reporting does not authorize or mark deletion');
 const verification=updates.filter(x=>x.stage.startsWith('verify:'));
 assert(verification.length>=5,'each remaining-data check must report its own stage');
 assert(verification.every(x=>x.message.includes('確認')),'verification must not retain the generic deletion status');
 for(let i=0;i<updates.length;i++){
  assert(Number.isSafeInteger(updates[i].processed)&&updates[i].processed>=0);
  if(i)assert(updates[i].processed>=updates[i-1].processed,'progress cannot jump backward at phase changes');
 }
});
test('cancellation before deletion leaves every database unchanged and releases both writer locks',async()=>{
 const f=await fixture(),before=await snapshot(f),controller=new AbortController();controller.abort();
 await assert.rejects(client(f).purge({...purgeOptions,signal:controller.signal}),error=>error.code==='PURGE_CANCELLED');
 assert.deepEqual(await snapshot(f),before);assert.equal(f.locks.busy.size,0);
 const during=new AbortController();
 await assert.rejects(client(f).purge({...purgeOptions,signal:during.signal,onProgress:update=>{
  if(update.stage.startsWith('preflight:'))during.abort();
 }}),error=>error.code==='PURGE_CANCELLED');
 assert.deepEqual(await snapshot(f),before);assert.equal(f.locks.busy.size,0);
});
test('cancellation after a committed batch keeps a resumable marker and does not delete another project',async()=>{
 const f=await fixture(),before=await snapshot(f),controller=new AbortController();let stopped=false;
 await assert.rejects(client(f,{onCheckpoint:({stage})=>{
  if(stage==='files'&&!stopped){stopped=true;controller.abort();}
 }}).purge({...purgeOptions,signal:controller.signal}),error=>error.code==='PURGE_CANCELLED');
 assert(stopped,'cancellation happened after a committed files batch');
 assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
 assert.equal(f.locks.busy.size,0);await preservedB(f,before);
 await client(f).purge(purgeOptions);await assertDeleted(f,before);
});
test('cancellation retains both writer locks until the native transaction has emitted its terminal event',async()=>{
 for(const committing of [false,true]){
  const f=await fixture(),before=await snapshot(f),controller=new AbortController(),c=client(f);
  const originalDelete=IDBObjectStore.prototype.delete;let intercepted=false,releaseTerminal,terminalType,settled=false;
  let terminalObserved;const terminal=new Promise(resolve=>{terminalObserved=resolve;});
  IDBObjectStore.prototype.delete=function(...args){
   const request=originalDelete.apply(this,args);
   if(!intercepted&&this.transaction.db.name==='sentlog-delta-migration-v1'&&this.name==='items'){
    intercepted=true;const tx=this.transaction,dispatch=tx.dispatchEvent;
    tx.dispatchEvent=function(event){
     if(event.type==='complete'||event.type==='abort'){
      terminalType=event.type;releaseTerminal=()=>dispatch.call(tx,event);terminalObserved();return true;
     }
     return dispatch.call(tx,event);
    };
    request.addEventListener('success',()=>{
     // commit() genuinely puts fake-indexeddb into the native COMMITTING
     // state, where abort() throws InvalidStateError. Hold only the terminal
     // event delivery, rather than replacing transaction or purge results.
     if(committing)tx.commit();controller.abort();
    },{once:true});
   }
   return request;
  };
  const result=c.purge({...purgeOptions,signal:controller.signal}).then(value=>{settled=true;return {value};},error=>{settled=true;return {error};});
  try{
   await bounded(()=>terminal);await Promise.resolve();
   assert.equal(terminalType,committing?'complete':'abort');
   assert.equal(settled,false,'purge cannot settle before '+terminalType+' is delivered');
   assert.equal(c.busy,true,'UI operation remains busy before '+terminalType);
   assert.equal(f.locks.busy.size,2,'both writer locks remain held before '+terminalType);
   assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
  }finally{IDBObjectStore.prototype.delete=originalDelete;releaseTerminal?.();}
  const ended=await bounded(()=>result);assert.equal(ended.error?.code,'PURGE_CANCELLED');
  assert.equal(c.busy,false);assert.equal(f.locks.busy.size,0);const after=await preservedB(f,before);
  assert.deepEqual(after['sentlog-original-photos-v1'],before['sentlog-original-photos-v1'],'no later store starts writing after cancellation');
  if(committing)assert(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].totals.removedFiles>0,'a commit that could not be aborted is checkpointed before releasing locks');
  await client(f).purge(purgeOptions);await assertDeleted(f,before);
 }
});
test('an unresponsive database open returns a stalled error and can be retried without changing user data',async()=>{
 const f=await fixture(),before=await snapshot(f),requests=[];
 const c=client(f,{indexedDB:{open(){const request={};requests.push(request);return request;}},idleTimeoutMs:20});
 await assert.rejects(bounded(()=>c.purge(purgeOptions)),error=>error.code==='PURGE_STALLED');
 assert.equal(c.busy,false);assert.equal(f.locks.busy.size,0);assert.deepEqual(await snapshot(f),before);
 // A late open-success event must only close its connection, never restart
 // the timed-out deletion after the locks have already been released.
 let closed=0;requests[0].result={close(){closed++;}};requests[0].onsuccess?.();assert.equal(closed,1);
 await client(f).purge(purgeOptions);await assertDeleted(f,before);
});
test('retained journal Blobs survive every durable pin boundary and resume without retaining deleted-project bytes',async()=>{
 const boundaries=['history-pin','history-rewrite','history-verified','history-pin-removed'];
 for(const boundary of boundaries){
  const f=await fixture(),before=await snapshot(f);let stopped=false;
  await assert.rejects(client(f,{onCheckpoint:({stage,rowSeq})=>{
   if(stage===boundary&&rowSeq===3){stopped=true;throw Error('crash at '+boundary);}
  }}).purge(purgeOptions),new RegExp('crash at '+boundary));
  assert(stopped,'mixed journal pin boundary was exercised: '+boundary);
  assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
  const interrupted=await preservedB(f,before),pins=interrupted.surveyFieldNoteDB[CONTROL].filter(([key])=>String(key).startsWith(PIN_PREFIX));
  const pin=pins.find(([,value])=>value.seq===3)?.[1];
  if(boundary==='history-pin-removed')assert.equal(pin,undefined,'pin cleanup commits before its completion checkpoint');
  else{
   assert(pin,'a durable retained-data pin remains at '+boundary);
   assert.equal(pin.kind,'device-project-purge-pin');assert.equal(pin.localProjectId,A);
   assert.deepEqual(pin.retained.projectIds,[B]);assert.deepEqual(pin.retained.drawingIds,[DB]);
   assert(pin.retained.files.every(file=>file.key.startsWith('photo:'+DB+':')));
   const encoded=text(pin);
   for(const bytes of ['A current photo bytes','A historic bytes'])assert(!encoded.includes(Buffer.from(bytes).toString('hex')),'pin must not retain deleted-project bytes');
   for(const bytes of ['B current photo bytes','B historic bytes'])assert(encoded.includes(Buffer.from(bytes).toString('hex')),'pin must retain the complete surviving Blob bytes');
  }
  const originalB=before.surveyFieldNoteDB[LOG].find(([key])=>key===3)[1].files.find(file=>file.key==='photo:'+DB+':photo-'+DB);
  const interruptedB=interrupted.surveyFieldNoteDB[LOG].find(([key])=>key===3)[1].files.find(file=>file.key==='photo:'+DB+':photo-'+DB);
  assert.deepEqual(interruptedB,originalB,'B journal bytes remain readable before resumption: '+boundary);
  await client(f).purge(purgeOptions);const after=await assertDeleted(f,before);
  assert.equal(after.surveyFieldNoteDB[CONTROL].some(([key])=>String(key).startsWith(PIN_PREFIX)),false,'successful completion removes all temporary retained-data pins');
  assert.deepEqual(after.surveyFieldNoteDB[LOG].find(([key])=>key===3)[1].files,[originalB]);
 }
});
test('a conflicting journal row or pin owner is rejected before pin recovery can overwrite retained records',async()=>{
 for(const tamper of ['row','pin']){
  const f=await fixture();
  await assert.rejects(client(f,{onCheckpoint:({stage,rowSeq})=>{
   if(stage==='history-pin'&&rowSeq===3)throw Error('stop with durable pin');
  }}).purge(purgeOptions),/stop with durable pin/);
  const disk=await read(f.indexedDB,'surveyFieldNoteDB');
  if(tamper==='row'){
   const row=disk[LOG].find(([key])=>key===3)[1];
   await write(f.indexedDB,'surveyFieldNoteDB',[[LOG,3,{...row,id:'unexpected-replacement-row'}]]);
  }else{
   const [key,pin]=disk[CONTROL].find(([key,value])=>String(key).startsWith(PIN_PREFIX)&&value.seq===3);
   await write(f.indexedDB,'surveyFieldNoteDB',[[CONTROL,key,{...pin,localProjectId:B}]]);
  }
  const before=await snapshot(f);
  await assert.rejects(client(f).purge(purgeOptions));
  assert.deepEqual(await snapshot(f),before,'recovery must stop without overwriting a mismatched '+tamper);
  assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleting');
 }
});
test('mixed retained Files are copied from bounded byte chunks before both pinning and journal replacement',async()=>{
 const f=await fixture(),chunk=1024*1024,bytes=new Uint8Array(2*chunk+37);
 for(let i=0;i<bytes.length;i++)bytes[i]=i%251;
 const NativeBlob=globalThis.Blob,NativeFile=globalThis.File;
 assert.equal(typeof NativeFile,'function','File-capable runtime is required for metadata-preservation verification');
 const filename='保持写真_日本語.jpg',modified=1730000000123;
 const file=new NativeFile([bytes],filename,{type:'image/jpeg',lastModified:modified});
 const disk=await read(f.indexedDB,'surveyFieldNoteDB'),row=disk[LOG].find(([key])=>key===3)[1];
 row.files.find(item=>item.key==='photo:'+DB+':photo-'+DB).after=file;
 await write(f.indexedDB,'surveyFieldNoteDB',[[LOG,3,row]]);
 const sourceBlobs=new WeakSet(),freshBlobs=new WeakSet(),readSizes=[],bufferParts=[],fileConstructions=[],writes=[];
 function* blobs(value,seen=new Set()){
  if(!value||typeof value!=='object'||seen.has(value))return;
  if(value instanceof NativeBlob){yield value;return;}
  if(value instanceof ArrayBuffer||ArrayBuffer.isView(value))return;
  seen.add(value);
  if(value instanceof Map){for(const [key,item]of value){yield* blobs(key,seen);yield* blobs(item,seen);}}
  else if(value instanceof Set){for(const item of value)yield* blobs(item,seen);}
  else for(const item of Object.values(value))yield* blobs(item,seen);
 }
 const originals=new Map();
 for(const method of ['get','getAll','openCursor']){
  const original=IDBObjectStore.prototype[method];originals.set(method,original);
  IDBObjectStore.prototype[method]=function(...args){
   const request=original.apply(this,args);
   request.addEventListener('success',()=>{const value=method==='openCursor'?request.result?.value:request.result;for(const found of blobs(value))sourceBlobs.add(found);});
   return request;
  };
 }
 const originalWriters=new Map(),originalSlice=NativeBlob.prototype.slice,originalArrayBuffer=NativeBlob.prototype.arrayBuffer;
 for(const method of ['put','add']){
  const original=IDBObjectStore.prototype[method];originalWriters.set(method,original);
  IDBObjectStore.prototype[method]=function(value,...args){
   for(const found of blobs(value)){
    assert(!sourceBlobs.has(found),'an IndexedDB-backed Blob must not be passed back to '+method+'(): '+this.name);
    if(found instanceof NativeFile)writes.push({store:this.name,method,name:found.name,lastModified:found.lastModified,type:found.type,size:found.size});
   }
   return original.call(this,value,...args);
  };
 }
 NativeBlob.prototype.slice=function(...args){const result=originalSlice.apply(this,args);if(sourceBlobs.has(this))sourceBlobs.add(result);return result;};
 NativeBlob.prototype.arrayBuffer=function(){readSizes.push(this.size);assert(this.size<=chunk,'a retained image must be read in chunks no larger than 1 MiB');return originalArrayBuffer.call(this);};
 const wrap=Native=>new Proxy(Native,{construct(target,args,newTarget){
  const parts=Array.from(args[0]||[]);
  for(const part of parts){
   assert(!(part instanceof NativeBlob&&sourceBlobs.has(part)),'new Blob([databaseBlob]) still shares its old backing and is not a byte copy');
   if(part instanceof ArrayBuffer||ArrayBuffer.isView(part)){bufferParts.push(part.byteLength);assert(part.byteLength<=chunk);}
   if(part instanceof NativeBlob)assert(freshBlobs.has(part),'Blob constructor parts must already be copied from bytes');
  }
  const result=Reflect.construct(target,args,newTarget);freshBlobs.add(result);
  if(Native===NativeFile)fileConstructions.push({name:result.name,lastModified:result.lastModified,type:result.type,size:result.size});
  return result;
 }});
 globalThis.Blob=wrap(NativeBlob);globalThis.File=wrap(NativeFile);
 try{await client(f).purge(purgeOptions);}
 finally{
  globalThis.Blob=NativeBlob;globalThis.File=NativeFile;
  NativeBlob.prototype.slice=originalSlice;NativeBlob.prototype.arrayBuffer=originalArrayBuffer;
  for(const [method,original]of originalWriters)IDBObjectStore.prototype[method]=original;
  for(const [method,original]of originals)IDBObjectStore.prototype[method]=original;
 }
 assert(readSizes.length>=6&&readSizes.some(size=>size===chunk),'large retained File was actually read in bounded pieces');
 assert(bufferParts.filter(size=>size===chunk).length>=4,'both persistence steps independently materialize the large File from bytes');
 assert(fileConstructions.length>=2,'the pin and rewritten journal receive independent fresh File objects');
 for(const metadata of fileConstructions)assert.deepEqual(metadata,{name:filename,lastModified:modified,type:'image/jpeg',size:bytes.length});
 assert(writes.some(item=>item.store===CONTROL)&&writes.some(item=>item.store===LOG),'fresh files are written to both temporary protection and the retained journal');
 const after=await read(f.indexedDB,'surveyFieldNoteDB'),retained=after[LOG].find(([key])=>key===3)[1].files[0].after;
 assert(retained instanceof NativeFile);assert.equal(retained.name,filename);assert.equal(retained.lastModified,modified);
 assert.equal(retained.type,'image/jpeg');assert.equal(retained.size,bytes.length);
 assert(Buffer.from(await retained.arrayBuffer()).equals(Buffer.from(bytes)),'every surviving File byte is preserved');
 assert.equal(after[CONTROL].some(([key])=>String(key).startsWith(PIN_PREFIX)),false);
 assert.equal(JSON.parse(f.localStorage.getItem(TOMBSTONES)).projects[A].status,'deleted');
});
test('remaining project reopens in the real record store and accepts durable edits after purge',async()=>{
 const f=await fixture();await client(f).purge(purgeOptions);
 const testRoot=process.env.SENTLOG_PURGE_TEST_ROOT||ROOT;
 const context={indexedDB:f.indexedDB,IDBKeyRange,localStorage:f.localStorage,navigator:{userAgent:'Synthetic desktop'},
  Blob,ArrayBuffer,Uint8Array,TextEncoder,TextDecoder,structuredClone,crypto:webcrypto,console,queueMicrotask,setTimeout,clearTimeout,setInterval,clearInterval,
  addEventListener(){},removeEventListener(){}};
 context.window=context;context.globalThis=context;vm.createContext(context);
 vm.runInContext(fs.readFileSync(path.join(testRoot,'sentlog/device-project-purge-fence.js'),'utf8'),context);
 vm.runInContext(fs.readFileSync(path.join(testRoot,'sentlog/record-store.js'),'utf8'),context);
 const records=context.SentlogRecords;await records.init();
 assert.deepEqual(JSON.parse(records.getItem(WS)).projects.map(p=>p.id),[B]);
 await records.ensureProjectLoaded?.(B);
 const changed=JSON.parse(records.getItem(DRAW+DB));changed.shapes[0].memo='durable edit after deleting another project';
 records.setItem(DRAW+DB,text(changed));await records.flush();
 await records.writeFile('photo:'+DB+':new-after-delete',blob('B new photo after deletion'));await records.settled();records.assertSafe();
 const disk=await read(f.indexedDB,'surveyFieldNoteDB');
 assert.equal(JSON.parse(disk.files.find(([k])=>k===PREFIX+DRAW+DB)[1]).shapes[0].memo,changed.shapes[0].memo);
 assert.equal(await disk.files.find(([k])=>k==='photo:'+DB+':new-after-delete')[1].text(),'B new photo after deletion');
 assert.deepEqual(JSON.parse(disk.files.find(([k])=>k===PREFIX+WS)[1]).projects.map(p=>p.id),[B]);
 const db=await records.openFilesDatabase();db.close();
});
test('mixed deferred-retention receipt remains valid for the preserved project after pruning',async()=>{
 const f=await fixture(),source=fs.readFileSync(path.join(ROOT,'sentlog/record-store.js'),'utf8');
 // Reuse the producer's actual receipt validator rather than defining a
 // competing copy of the purge module's transformation rules.
 const helpers=source.slice(source.indexOf('  function retentionPayload('),source.indexOf('  function makeRetentionReceipt('));
 const archiveText=source.slice(source.indexOf('  function archiveReleaseText('),source.indexOf('  function archiveReleaseText(')+500).match(/function archiveReleaseText\([^]*?\);}/)[0];
 const ctx={Blob,scopeKeys:['ownerId','projectId','deviceId'],RETENTION_METADATA_BYTES:10000000,maintenanceProof:()=>false};vm.createContext(ctx);
 vm.runInContext(archiveText+'\n'+helpers+'\nthis.producer={retentionDescriptor,validRetentionReceipt};',ctx);
 const row={version:1,kind:'sentlog-app-intent',id:'wal-deferred',seq:4,at:1,mutationKind:'file-write',sourceRevision:7,
  projectIds:[],drawingIds:[DA,DB],contexts:[],changes:[],files:[
   {key:'photo:'+DA+':photo-'+DA,before:blob('A deferred retained bytes'),after:null},
   {key:'photo:'+DB+':photo-'+DB,before:blob('B deferred retained bytes'),after:null}
  ]};
 const proof=(projectId,scope,drawingId)=>({localProjectId:projectId,scope,phase:'active',baselineId:'baseline-'+projectId,ackedSeq:10,cutoffSeq:10,drawingIds:[drawingId],
  baselineProof:{migrationId:'migration-'+projectId,sourceFingerprint:'a'.repeat(64),planSha256:'b'.repeat(64)}});
 const proofB=proof(B,scopes.b,DB),receipt={version:1,kind:'retention-receipt',rowId:row.id,seq:row.seq,descriptor:ctx.producer.retentionDescriptor(row),resolvedProjectIds:[A,B],proofs:[proof(A,scopes.a,DA),proofB]};
 assert(ctx.producer.validRetentionReceipt(row,receipt),'fixture satisfies actual record-store receipt validation');
 await write(f.indexedDB,'surveyFieldNoteDB',[[LOG,4,row],[CONTROL,'retention-receipt:4',receipt],[CONTROL,'clock',4]]);
 await client(f).purge(purgeOptions);const disk=await read(f.indexedDB,'surveyFieldNoteDB'),next=disk[LOG].find(([k])=>k===4)[1],saved=disk[CONTROL].find(([k])=>k==='retention-receipt:4')[1];
 assert(ctx.producer.validRetentionReceipt(next,saved),'remaining proof still satisfies actual record-store validator');
 assert.deepEqual(saved.proofs,[proofB]);assert.deepEqual(saved.resolvedProjectIds,[B]);
 assert.equal(next.files.length,1);assert.equal(await next.files[0].before.text(),'B deferred retained bytes');
});
async function run(){
 const originalFetch=globalThis.fetch;globalThis.fetch=()=>{throw Error('network request forbidden during device purge');};
 try{for(const {name,run}of cases){await run();console.log('PASS '+name);}}
 finally{globalThis.fetch=originalFetch;}
 console.log('PASS device project purge integration ('+cases.length+' cases)');
}
if(require.main===module)run().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={fixture,client,snapshot,preservedB,assertDeleted,read,write,canonical,purgeOptions,A,B,CA,CB,OWNER,DEVICE,DA,DAR,DB,WS,DRAW,SYNC,PREFIX,META,ARCHIVE,LOG,CONTROL,TOMBSTONES,PIN_PREFIX,databases};
