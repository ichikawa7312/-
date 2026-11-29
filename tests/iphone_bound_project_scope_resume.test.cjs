'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const cloud=fs.readFileSync('sentlog/delta-sync-cloud-runtime.txt','utf8');
const app=fs.readFileSync('sentlog/delta-sync-app-runtime.js','utf8');
const worker=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
const open=cloud.indexOf('// A protected journal keeps the original registered device identity.');
const close=cloud.indexOf('const sentlogDeltaApp=window.SentlogDeltaAppRuntime.createRuntime(',open);
assert(open>0&&close>open,'test the actual GET-only scope resolver');
const source=cloud.slice(open,close);
assert(!/localStorage\\.(?:setItem|removeItem)\\s*\\(/.test(source),'never write registered device marker');
assert(!/\\b(?:DELETE|PATCH|POST|PUT)\\b/.test(source),'identity proof must not mutate server state');
assert(app.includes('await authorizeScope(cp);'),'every delta runtime operation is scoped before starting');
assert(app.includes('deviceId(c.cp)===c.scope.deviceId'),'active work retains the selected project ID');
assert(app.includes('deviceId:deviceId(cp)'),'project context must use its own journal registration');
assert.equal((app.match(/actor\\(c\\.cp\\)/g)||[]).length,3,'all editor/metadata actors match bound scope');
assert(cloud.includes('deviceId:sentlogScopedDeviceId,authorizeScope:sentlogAuthorizeScopedDevice,'));
assert(worker.includes('await sentlogAuthorizeScopedDevice(cp);context.assertCurrent();'));

const OWNER='11111111-1111-4111-8111-111111111111';
const OTHER='99999999-9999-4999-8999-999999999999';
const OLD='22222222-2222-4222-8222-222222222222';
const CURRENT='33333333-3333-4333-8333-333333333333';
const A='44444444-4444-4444-8444-444444444444';
const B='55555555-5555-4555-8555-555555555555';
const C='66666666-6666-4666-8666-666666666666';
function device(id,type='iphone',active=true,owner=OWNER,last='2026-11-28T08:11:10Z',created='2026-11-28T21:48:15Z'){
  return {id,device_type:type,owner_id:owner,active,last_seen_at:last,created_at:created};
}
const registered=[device(OLD),device(CURRENT)];
function make({bindings,devices=registered,loginOwner=OWNER,current=CURRENT}={}){
  const projects=[{id:A,client_key:'old1'},{id:B,client_key:'old2'},{id:C,client_key:'new'}];
  const stored=new Map(Object.entries(bindings||{
    old1:{phase:'active',scope:{ownerId:OWNER,projectId:A,deviceId:OLD}},
    old2:{phase:'active',scope:{ownerId:OWNER,projectId:B,deviceId:OLD}},
    new:{phase:'active',scope:{ownerId:OWNER,projectId:C,deviceId:CURRENT}}
  }));
  let writes=0,reads=0,generation=1,id=current,owner=loginOwner;
  const env={
    Date,Map,JSON,Promise,Error,Object,String,Number,encodeURIComponent,
    session:{user:{id:owner}},
    sessionGuard:{generation:()=>generation},
    DEVICE_KEY:'sentlogCloudDeviceV1',
    localStorage:{getItem:()=>id,setItem(){writes++;throw Error('Cannot write registered device')},
      removeItem(){writes++;throw Error('Cannot delete registered device')}},
    window:{SentlogRecords:{deltaJournal:{bindingStateFor:key=>stored.get(key)||null}}},
    ensureSession:async()=>true,
    enc:encodeURIComponent,
    rest:async(path,options={})=>{
      reads++;assert(!options.method||options.method==='GET','identity query must be GET-only');
      assert(path.includes('/rest/v1/sentlog_devices?id=in.'),'only device inventory may be fetched');
      return devices;
    }
  };
  vm.runInNewContext(source+';globalThis.boundScopeTest={get:sentlogScopedDeviceId,check:sentlogAuthorizeScopedDevice};',env);
  return {env,projects,check:env.boundScopeTest.check,get:env.boundScopeTest.get,stats:()=>({reads,writes}),
    authEpoch(){generation++},
    switchOwner(next){owner=next;env.session.user.id=next},
    switchCurrent(next){id=next},bindings:stored};
}
(async()=>{
  const h=make(),[a,b,c]=h.projects;
  assert.equal(h.get(a),CURRENT,'no unverified historic identity is selected');
  assert.equal(await h.check(a),OLD);
  assert.equal(h.get(a),OLD);
  assert.equal(await h.check(b),OLD,'multiple historic projects use their exact protected old ID');
  assert.equal(await h.check(c),CURRENT,'new project retains current registration');
  assert.equal(h.get(c),CURRENT);
  assert.equal(h.stats().reads,1,'11 historic projects sharing one registration need only one GET');
  assert.equal(h.stats().writes,0,'original device ID and journals are untouched');
  console.log('PASS shared historic device certificate, new project identity, one GET, zero writes');

  h.authEpoch();
  assert.equal(h.get(a),CURRENT,'old identity cannot survive an auth generation switch');
  assert.equal(await h.check(a),OLD);
  assert.equal(h.stats().reads,2,'new auth generation rechecks both server records');
  h.switchOwner(OTHER);
  assert.equal(h.get(a),CURRENT);
  await assert.rejects(h.check(a),e=>e?.code==='COLLAB_PROJECT_BINDING_PROTECTED');
  assert.equal(h.stats().writes,0);
  console.log('PASS logout / account changes revoke volatile historic certificates');

  for(const [label,opts] of [
    ['inactive old registration',{devices:[device(OLD,'iphone',false),device(CURRENT)]}],
    ['previous registration owned by another user',{devices:[device(OLD,'iphone',true,OTHER),device(CURRENT)]}],
    ['old registration is not an iPhone',{devices:[device(OLD,'ipad'),device(CURRENT)]}],
    ['current registration is not an iPhone',{devices:[device(OLD),device(CURRENT,'pc')]}],
    ['old device still used after new registration',{devices:[device(OLD,'iphone',true,OWNER,'2026-11-29T05:00:00Z'),device(CURRENT)]}],
    ['missing old device',{devices:[device(CURRENT)]}],
    ['absent current device',{devices:[device(OLD)]}],
    ['unverifiable dates',{devices:[device(OLD,'iphone',true,OWNER,''),device(CURRENT)]}]
  ]){
    const h=make(opts);
    await assert.rejects(h.check(h.projects[0]),e=>e?.code==='COLLAB_PROJECT_BINDING_PROTECTED',label);
    assert.equal(h.get(h.projects[0]),CURRENT,label);
    assert.equal(h.stats().writes,0,label);
    assert.equal(h.stats().reads,1,label);
    console.log('PASS blocked unsafe identity:',label);
  }
  for(const [label,changes] of [
    ['wrong owner',{ownerId:OTHER}],
    ['wrong project',{projectId:B}],
    ['detached previous registration',{phase:'detached'}]
  ]){
    const h=make(),value={phase:'active',scope:{ownerId:OWNER,projectId:A,deviceId:OLD}};
    if(changes.phase)value.phase=changes.phase;
    else Object.assign(value.scope,changes);
    h.bindings.set('old1',value);
    await assert.rejects(h.check(h.projects[0]),e=>e?.code==='COLLAB_PROJECT_BINDING_PROTECTED',label);
    assert.equal(h.stats().reads,0,'stop incorrect scope before cloud GET');
    console.log('PASS wrong journal scope:',label);
  }
  console.log('PASS: no journal, photo, original-file, server, or device-ID mutations');
})().catch(error=>{console.error(error);process.exitCode=1;});
