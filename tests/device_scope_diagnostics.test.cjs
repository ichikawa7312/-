'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {IDBFactory}=require('fake-indexeddb');

const html=fs.readFileSync('sentlog/device-scope-recovery.html','utf8');
const script=html.match(/<script>\s*([\s\S]*?)<\/script>/)?.[1];
assert(script,'the standalone diagnostics script must be present');
assert(!/localStorage\.(?:setItem|removeItem)\s*\(/.test(script),'must not change device identity or login');
assert(!/indexedDB\.(?:deleteDatabase)|(?:\.put|\.delete|\.clear)\s*\(/.test(script),'must not mutate user or cutoff data');
assert(/method:'GET'/.test(script),'cloud access must be read-only');
const cloud=fs.readFileSync('sentlog/cloud-sync.js','utf8');
const index=fs.readFileSync('sentlog/index.html','utf8');
const worker=fs.readFileSync('sentlog/sw.js','utf8');
assert(cloud.includes("scopeLink.href='./device-scope-recovery.html'"),'app modal must keep users in their installed PWA storage');
assert(cloud.includes('sentlogDeviceScopeShortcut'),'iPhone project screen must link before heavy sync restarts');
const cloudRefs=[...index.matchAll(/cloud-sync\.js\?v=[A-Za-z0-9._-]+/g)].map(x=>x[0]);
const expected=['cloud','sync.js'].join('-')+'?v='+['20261129','device','scope','230'].join('-');
assert.deepEqual(cloudRefs,[expected,expected],
  'loader preflight and module URL must match the same compiled version');
assert(worker.includes("'device-scope-recovery.html'")&&worker.includes('sentlog-pwa-v'+(270+2)),'diagnostics resource must be in versioned offline PWA cache');

const OWNER='11111111-1111-4111-8111-111111111111';
const OTHER='99999999-9999-4999-8999-999999999999';
const OLD='22222222-2222-4222-8222-222222222222';
const CURRENT='33333333-3333-4333-8333-333333333333';
const ANOTHER='44444444-4444-4444-8444-444444444444';
const SERVER='55555555-5555-4555-8555-555555555555';
const ALT_SERVER='66666666-6666-4666-8666-666666666666';
const wait=(request)=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
const done=(tx)=>new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error||Error('abort'));tx.onerror=()=>{};});

async function fixture(options={}){
  const f=new IDBFactory();
  if(!f.databases)f.databases=async()=>[{name:'surveyFieldNoteDB',version:2}];
  const items=options.bindings===undefined?[{localProjectId:'p1',scope:{ownerId:OWNER,projectId:SERVER,deviceId:OLD},phase:'active'}]:options.bindings;
  if(!options.absent){
    const req=f.open('surveyFieldNoteDB',2);
    req.onupgradeneeded=()=>{
      const db=req.result;
      db.createObjectStore('files');
      db.createObjectStore('sentlog_delta_journal_v1').createIndex('kind','kind');
      const s=db.createObjectStore('sentlog_delta_control_v1');
      s.createIndex('kind','kind');
    };
    const db=await wait(req),tx=db.transaction(['sentlog_delta_control_v1','files'],'readwrite');
    for(const item of items)tx.objectStore('sentlog_delta_control_v1').put({
      version:1,kind:'binding',id:'binding-'+item.localProjectId,
      localProjectId:item.localProjectId,phase:item.phase,scope:item.scope
    },'binding:'+item.localProjectId);
    // A real photo file is present; the diagnostic must NEVER touch this.
    tx.objectStore('files').put(new Blob(['unaltered original photo']), 'photo:drawing-1:photo-1');
    await done(tx);db.close();
  }
  const storage=new Map([
    ['sentlogCloudSessionV1',JSON.stringify({user:{id:options.account||OWNER},access_token:'test-only',expires_at:Math.floor(Date.now()/1000)+(options.expired?-60:3600)})],
    ['sentlogCloudDeviceV1',options.current===undefined?CURRENT:options.current]
  ]);
  if(options.noSession)storage.delete('sentlogCloudSessionV1');
  let writes=0,postRequests=0,allRequests=0;
  const elements=new Map();
  function element(id){if(!elements.has(id))elements.set(id,{dataset:{},textContent:'',hidden:false,disabled:false,listeners:{},
    addEventListener(type,listener){this.listeners[type]=listener;}});return elements.get(id)}
  const projects=options.projects||[{id:SERVER,client_key:'p1',owner_id:OWNER,status:'active'},
    {id:ALT_SERVER,client_key:'p2',owner_id:OWNER,status:'active'}];
  const deviceRows=options.devices||[{id:OLD,owner_id:OWNER,active:true,device_type:'iphone',last_seen_at:'2026-11-27T00:00:00Z'},
    {id:CURRENT,owner_id:OWNER,active:true,device_type:'iphone',last_seen_at:'2026-11-29T00:00:00Z'},
    {id:ANOTHER,owner_id:OWNER,active:true,device_type:'iphone',last_seen_at:'2026-11-20T00:00:00Z'}];
  const context={
    indexedDB:f,Blob,Date,Set,Map,Promise,Error,JSON,Number,String,Array,
    setTimeout,clearTimeout,encodeURIComponent,
    document:{getElementById:element},
    localStorage:{getItem:key=>storage.get(key)||null,setItem(){writes++;throw Error('No storage mutations allowed')},
      removeItem(){writes++;throw Error('No storage mutations allowed')}},
    fetch:async(url,{method})=>{
      allRequests++;
      if(method!=='GET'){postRequests++;throw Error('Unexpected mutation');}
      const path=new URL(url).pathname;
      const rows=path.endsWith('/sentlog_projects')?projects:path.endsWith('/sentlog_devices')?deviceRows:null;
      if(!rows)throw Error('Unknown diagnostic endpoint '+path);
      return {ok:true,status:200,json:async()=>rows};
    }
  };
  vm.runInNewContext(script,context,{filename:'device-scope-recovery.html',timeout:1500});
  async function click(){await element('inspect').listeners.click();return element('status').textContent}
  return {click,element,storage,stats:()=>({writes,postRequests,allRequests}),db:f};
}
const scenarios=[
  ['same owner/project, previous iPhone ID: proves mismatch without changing it',{},/以前の端末登録と現在の登録が異なる/],
  ['same ID: not a registration cause',{bindings:[{localProjectId:'p1',phase:'active',scope:{ownerId:OWNER,projectId:SERVER,deviceId:CURRENT}}]},/一致しています/],
  ['foreign owner: never rebinds protected history',{bindings:[{localProjectId:'p1',phase:'active',scope:{ownerId:OTHER,projectId:SERVER,deviceId:OLD}}]},/別のログイン先/],
  ['foreign project: refuses identity mixing',{bindings:[{localProjectId:'p1',phase:'active',scope:{ownerId:OWNER,projectId:ALT_SERVER,deviceId:OLD}}]},/案件とクラウドの保存先が一致しない/],
  ['mixed old devices: refuses to guess',{bindings:[{localProjectId:'p1',phase:'active',scope:{ownerId:OWNER,projectId:SERVER,deviceId:OLD}},
    {localProjectId:'p2',phase:'active',scope:{ownerId:OWNER,projectId:ALT_SERVER,deviceId:ANOTHER}}]},/複数の端末登録/],
  ['inactive old registration: refuses to reactivate',{devices:[{id:OLD,owner_id:OWNER,active:false,device_type:'iphone'},
    {id:CURRENT,owner_id:OWNER,active:true,device_type:'iphone'}]},/停止されています/],
  ['no bindings: never claims photo files are synced',{bindings:[]},/差分同期記録は見つかりませんでした/],
  ['expired login: does not refresh or log out',{expired:true},/有効期限が切れています/],
  ['signed out: inspect old protected ID without re-login',{noSession:true},/クラウド側は未照合/],
  ['missing current device: preserve former binding',{current:''},/現在の端末登録IDが見つかりません/],
  ['missing local database: no silent create',{absent:true},/記録が見つかりません/]
];
(async()=>{
  for(const [label,options,expected] of scenarios){
    const f=await fixture(options),before=f.storage.get('sentlogCloudDeviceV1');
    const message=await f.click();
    assert.match(message,expected,label);
    assert.equal(f.storage.get('sentlogCloudDeviceV1'),before,'device ID must remain untouched');
    assert.equal(f.stats().writes,0,label);
    assert.equal(f.stats().postRequests,0,label);
    if(options.absent)assert.equal((await f.db.databases()).length,0,'readonly diagnostics must not create a database');
    console.log('PASS',label);
  }
  console.log('PASS v2.30: 11 read-only device-binding diagnosis scenarios, no photo or record mutation');
})().catch(error=>{console.error(error);process.exitCode=1;});
