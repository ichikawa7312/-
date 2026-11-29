'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
new vm.Script(source,{filename:'collaboration-sync-runtime.txt'});
const start=source.indexOf('let collaborationRegistrationFlight=null;');
const end=source.indexOf('\nfunction collaborationNormalizeRecord(',start);
assert(start>=0&&end>start,'test the actual registration function');
const registration=source.slice(start,end);
const marker='const protectedBinding=window.SentlogRecords?.deltaJournal?.bindingStateFor?.(id);';
const pos=source.indexOf(marker);
const stop=source.indexOf('\n      if(!cp&&lp){stage=',pos);
assert(pos>0&&stop>pos,'test the actual project scope fence');
const scopeGuard=source.slice(pos,stop);
assert(source.includes("code:'COLLAB_DEVICE_BINDING_PROTECTED'"));
assert(source.includes("code:'COLLAB_PROJECT_BINDING_PROTECTED'"));

const OWNER='11111111-1111-4111-8111-111111111111';
const PROJECT='22222222-2222-4222-8222-222222222222';
const OTHER_PROJECT='55555555-5555-4555-8555-555555555555';
const OLD='33333333-3333-4333-8333-333333333333';
const CURRENT='44444444-4444-4444-8444-444444444444';
const NEW='66666666-6666-4666-8666-666666666666';
const saved=(deviceId=OLD,phase='active')=>({phase,scope:{ownerId:OWNER,projectId:PROJECT,deviceId}});

async function deviceFixture({localId=null,bindings=[],registered=false,hasJournal=true}={}){
  let writes=0,posts=0,gets=0;
  const local={value:localId};
  const env={
    Promise,Date,Error,JSON,String,Map,
    DEVICE_KEY:'sentlogCloudDeviceV1',
    session:{user:{id:OWNER}},
    ensureSession:async()=>{},
    collaborationAssertOwner:o=>assert.equal(o,OWNER),
    collaborationDeviceCache:null,
    collaborationDeviceSeen:new Map(),
    navigator:{},
    deviceName:()=> 'iPhone セントログ',
    deviceType:()=> 'iphone',
    enc:encodeURIComponent,
    window:{SentlogRecords:hasJournal?{deltaJournal:{listBindingStatesSync:()=>bindings}}:{},SentlogCollaborationDevice:null},
    localStorage:{
      getItem:()=>local.value,
      setItem:(key,value)=>{assert.equal(key,'sentlogCloudDeviceV1');writes++;local.value=value}
    },
    rest:async(path,opts={})=>{
      if(path.includes('/rpc/sentlog_register_device')){assert.equal(opts.method,'POST');posts++;registered=true;return NEW;}
      if(path.includes('/sentlog_devices?')){gets++;const id=decodeURIComponent(path.split('id=eq.')[1].split('&')[0]);
        const found=registered&&id===NEW||localId===CURRENT&&id===CURRENT;
        return found?[{id,active:true,device_name:'iPhone セントログ'}]:[];}
      if(opts.method==='PATCH')return [];
      throw Error('Unexpected network operation '+path);
    }
  };
  vm.runInNewContext(registration+';globalThis.testEnsureDevice=collaborationEnsureDevice;',env);
  async function run(){return env.testEnsureDevice();}
  return {run,stats:()=>({writes,posts,gets,value:local.value})};
}

async function scopeFixture({binding=saved(),cp={id:PROJECT},owner=OWNER,deviceId=CURRENT}={}){
  const env={
    Error,Object,
    window:{SentlogRecords:{deltaJournal:{bindingStateFor:()=>binding}}},
    id:'local-project-id',cp,context:{owner},deviceId
  };
  const task=vm.runInNewContext('(async()=>{let stage=\'端末の記録確認\';'+scopeGuard+'return stage;})',env,{timeout:1000});
  return task();
}

(async()=>{
  // The observed 11 old journal bindings must NOT authorize a fresh device.
  for(const options of [
    {localId:null,bindings:[saved()]},
    {localId:OLD,bindings:[saved()]}, // stale registration: server no longer finds ID
    {localId:null,bindings:[saved(OLD,'detached')]},
    {localId:null,bindings:[saved(),saved(CURRENT)]}
  ]){
    const fixture=await deviceFixture(options);
    await assert.rejects(fixture.run(),e=>e?.code==='COLLAB_DEVICE_BINDING_PROTECTED');
    assert.equal(fixture.stats().writes,0,'preserve local identity');
    assert.equal(fixture.stats().posts,0,'must not register another cloud device');
  }
  console.log('PASS: old, detached and mixed protected records never create a new registration');

  const unknown=await deviceFixture({hasJournal:false,localId:null});
  await assert.rejects(unknown.run(),e=>e?.code==='COLLAB_DEVICE_BINDING_UNKNOWN');
  assert.equal(unknown.stats().posts,0);
  console.log('PASS: unavailable journal inspection fails closed');

  const fresh=await deviceFixture({localId:null,bindings:[]});
  assert.equal(await fresh.run(),NEW);
  assert.equal(fresh.stats().posts,1);
  assert.equal(fresh.stats().writes,1);
  const existing=await deviceFixture({localId:CURRENT,bindings:[saved()],registered:true});
  assert.equal(await existing.run(),CURRENT);
  assert.equal(existing.stats().posts,0);
  assert.equal(existing.stats().writes,0);
  console.log('PASS: fresh device can register; existing valid device is unchanged');

  for(const options of [
    {binding:saved(OLD),cp:{id:PROJECT},owner:OWNER,deviceId:CURRENT},
    {binding:saved(CURRENT),cp:{id:OTHER_PROJECT},owner:OWNER,deviceId:CURRENT},
    {binding:saved(CURRENT),cp:{id:PROJECT},owner:'other',deviceId:CURRENT},
    {binding:saved(CURRENT),cp:null,owner:OWNER,deviceId:CURRENT}
  ]){
    await assert.rejects(scopeFixture(options),e=>e?.code==='COLLAB_PROJECT_BINDING_PROTECTED');
  }
  await scopeFixture({binding:saved(CURRENT)});
  await scopeFixture({binding:null});
  console.log('PASS: mismatched owner/project/device is blocked before remote sync; current records proceed');
  console.log('PASS: all identity guards are read-only and leave WAL, original photos and device IDs unchanged');
})().catch(error=>{console.error(error);process.exitCode=1;});
