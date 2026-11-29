'use strict';
// Real authenticated photo transport + real normalization functions.
// Uses 2,114 synthetic asset rows; no live Supabase, accounts or files.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const T=require('../sentlog/delta-sync-asset-transport.js');
const scope={
 ownerId:'10000000-0000-4000-8000-000000000001',
 projectId:'10000000-0000-4000-8000-000000000002',
 deviceId:'10000000-0000-4000-8000-000000000003'
};
const uuid=n=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const photos=Array.from({length:2114},(_,n)=>({
 id:uuid(n+1),owner_id:scope.ownerId,project_id:scope.projectId,
 kind:'photo',status:'uploaded',client_key:'photo:drawing:'+uuid(n+10000),
 metadata:{drawing_id:'drawing',photo_id:uuid(n+10000)},
 file_name:'synthetic.jpg',mime_type:'image/jpeg',sha256:'f'.repeat(64),byte_size:42,
 storage_path:scope.ownerId+'/'+scope.projectId+'/photos/'+n+'.jpg'
}));
let calls=[],invalidResponse=false;
const reply=value=>new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});
async function fetcher(url){
 const u=new URL(url),p=u.pathname,q=u.searchParams;
 if(p==='/auth/v1/user')return reply({id:scope.ownerId});
 if(p==='/rest/v1/sentlog_projects')return reply([{id:scope.projectId,owner_id:scope.ownerId,status:'active',client_key:'local'}]);
 if(p==='/rest/v1/sentlog_devices')return reply([{id:scope.deviceId,owner_id:scope.ownerId,active:true}]);
 if(p==='/rest/v1/sentlog_assets'){
  let list=photos;
  const filter=q.get('client_key');
  calls.push({filter,limit:Number(q.get('limit')),path:u.search});
  if(filter){
   assert(filter.startsWith('in.(')&&filter.endsWith(')'),filter);
   const requested=JSON.parse('['+filter.slice(4,-1)+']');
   const keys=new Set(requested);
   list=list.filter(row=>keys.has(row.client_key));
  }
  if(q.get('id')?.startsWith('gt.'))list=list.filter(row=>row.id>q.get('id').slice(3));
  list=list.slice(0,Number(q.get('limit')||400));
  if(invalidResponse&&filter&&list.length)list[0]={...list[0],client_key:'photo:foreign:foreign'};
  return reply(list);
 }
 throw Error('Unexpected request '+p);
}
const transport=T.createTransport({url:'https://photo-test.invalid',key:'public-synthetic',scope,
 localProjectId:'local',session:()=>({user:{id:scope.ownerId},access_token:'only-a-test'}),
 ensureSession:async()=>true,subscribeAuth:()=>()=>{},authGeneration:()=>1,
 currentScope:()=>scope,online:()=>true,fetch:fetcher,pageLimit:400});
(async()=>{
 const targets=photos.slice(0,12).map(row=>row.client_key);
 const selected=await transport.listPhotos({clientKeys:targets});
 assert.equal(selected.length,12);
 assert.equal(calls.length,1,'only one metadata page should be fetched for twelve iPhone photos');
 assert.equal(calls[0].limit,400);
 assert(calls[0].path.includes('client_key=in.'));
 assert(calls[0].path.length<1400,'bounded network URL');
 await assert.rejects(()=>transport.listPhotos({clientKeys:Array(25).fill('photo:drawing:other')}),e=>e.code==='ASSET_REFERENCE_SET');
 invalidResponse=true;
 await assert.rejects(()=>transport.listPhotos({clientKeys:targets}),e=>e.code==='ASSET_PAGING');
 invalidResponse=false;
 calls=[];
 const desktop=await transport.listPhotos();
 assert.equal(desktop.length,photos.length,'unrestricted desktop source must still page all originals');
 assert(calls.length>=6,'large desktop inventory must remain paginated');
 console.log('PASS scoped photo inventory: 12 of 2114 rows, one GET; invalid/foreign rejected; desktop pages complete');
 transport.close();

 const text=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
 const start=text.indexOf('function collaborationWithoutPhotoCaches(');
 const end=text.indexOf('function collaborationCanonicalIncoming(',start);
 assert(start>=0&&end>start,'test must inspect the actual collaboration writer');
 const originalPhoto={id:'p1',name:'photo',data:'synthetic-large-cache-'.repeat(15000),
  localBlob:new Blob(['immutable-source-photo'])};
 const record={id:'record',type:'point',photos:[originalPhoto]};
 const drawing={shapes:[record],collabDeletedRecords:[]};
 let cloned=0;
 function checkClone(input){
  const inspect=values=>{
   if(!values||typeof values!=='object')return;
   if(Array.isArray(values))return values.forEach(inspect);
   if(values instanceof Blob)return;
   assert(!Object.prototype.hasOwnProperty.call(values,'localBlob'),
    'a local original Blob must not enter a large network clone');
   assert(!Object.prototype.hasOwnProperty.call(values,'data'),
    'base64 photo cache must not enter a large network clone');
   for(const item of Object.values(values))inspect(item);
  };
  inspect(input);cloned++;return structuredClone(input);
 }
 const context={structuredClone:checkClone,JSON,Blob,console,
  getSyncMeta:()=>null,drawingState:id=>id==='drawing'?drawing:null,
  window:{SentlogRecordCollaboration:{upgrade:r=>r}}};
 vm.createContext(context);
 vm.runInContext(text.slice(start,end),context);
 const snapshot=vm.runInContext('collaborationProjectSnapshot({id:"project",drawings:[{id:"drawing"}]})',context);
 assert(snapshot.drawings.length===1);
 assert.equal(snapshot.drawings[0].state.shapes[0].photos[0].name,'photo');
 assert.equal(snapshot.drawings[0].state.shapes[0].photos[0].localBlob,undefined);
 assert.equal(snapshot.drawings[0].state.shapes[0].photos[0].data,undefined);
 assert.equal(originalPhoto.localBlob instanceof Blob,true,'original editor Blob must remain untouched');
 assert(originalPhoto.data.startsWith('synthetic-large-cache-'),'original cached bytes must remain untouched');
 assert(cloned>=2,'real normalization and project writer are both exercised');
 console.log('PASS zero native-photo/source-cache data cloned into the shared-record network snapshots');
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
