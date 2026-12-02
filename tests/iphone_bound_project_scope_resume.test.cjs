'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const cloud=fs.readFileSync('sentlog/delta-sync-cloud-runtime.txt','utf8');
const app=fs.readFileSync('sentlog/delta-sync-app-runtime.js','utf8');
const worker=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
const open=cloud.indexOf('// A protected journal keeps the original registered device identity.');
const close=cloud.indexOf('const sentlogDeltaApp=window.SentlogDeltaAppRuntime.createRuntime(',open);
assert(open>0&&close>open,'test the actual protected scope resolver');
const source=cloud.slice(open,close);
assert(!/localStorage\.(?:setItem|removeItem)\s*\(/.test(source),'never write registered device marker');
assert(!/\b(?:DELETE|PATCH|POST|PUT)\b/.test(source),'identity guard must not mutate server state');
assert(app.includes('await authorizeScope(cp);'),'every delta runtime operation is scoped before starting');
assert(app.includes('deviceId(c.cp)===c.scope.deviceId'),'active work retains the selected project ID');
assert(app.includes('deviceId:deviceId(cp)'),'project context must use its own journal registration');
assert.equal((app.match(/actor\(c\.cp\)/g)||[]).length,3,'all editor/metadata actors match bound scope');
assert(cloud.includes('deviceId:sentlogScopedDeviceId,authorizeScope:sentlogAuthorizeScopedDevice,'));
assert(worker.includes('await sentlogAuthorizeScopedDevice(cp);context.assertCurrent();'));

assert(!/\brest\s*\(/.test(source),'a mismatched historic identity must not query or write the server');

const OWNER='11111111-1111-4111-8111-111111111111';
const OLD='22222222-2222-4222-8222-222222222222';
const CURRENT='33333333-3333-4333-8333-333333333333';
const SECOND='44444444-4444-4444-8444-444444444444';
function make({current=CURRENT,online=true,stored}={}){
  const projects=Array.from({length:14},(_,i)=>({
    id:'55555555-5555-4555-8555-'+String(i+1).padStart(12,'0'),client_key:'project'+i
  }));
  const bindings=stored||new Map(projects.map((p,i)=>[p.client_key,
    {phase:'active',scope:{ownerId:OWNER,projectId:p.id,deviceId:i<11?OLD:CURRENT}}]));
  let writes=0,reads=0;
  const env={
    Object,Error,DEVICE_KEY:'sentlogCloudDeviceV1',
    navigator:{onLine:online},
    localStorage:{getItem:()=>current,setItem(){writes++;throw Error('Cannot write registered device')},
      removeItem(){writes++;throw Error('Cannot delete registered device')}},
    window:{SentlogRecords:{deltaJournal:{bindingStateFor:key=>bindings.get(key)||null}}},
    rest:async()=>{reads++;throw Error('No network permitted in historical scope fence')}
  };
  vm.runInNewContext(source+';globalThis.boundScopeTest={get:sentlogScopedDeviceId,check:sentlogAuthorizeScopedDevice};',env);
  return {env,projects,check:env.boundScopeTest.check,get:env.boundScopeTest.get,
    stats:()=>({reads,writes}),bindings};
}
const blocked=e=>e?.code==='COLLAB_PROJECT_BINDING_PROTECTED'&&e.retryable===false;
const snapshot=h=>JSON.stringify([...h.bindings]);
(async()=>{
  const a=make(),b=make({current:SECOND}),before=snapshot(a),beforeB=snapshot(b);
  // Independent runtimes with different current IDs hold the same old ID.
  // A GET-only last-seen check formerly allowed both to replay as OLD.
  await Promise.all([a,b].flatMap(h=>h.projects.slice(0,11).map(p=>assert.rejects(h.check(p),blocked))));
  for(const p of a.projects.slice(0,11))assert.equal(a.get(p),CURRENT);
  for(const p of b.projects.slice(0,11))assert.equal(b.get(p),SECOND);
  for(const p of a.projects.slice(11)){
    assert.equal(await a.check(p),CURRENT);
    assert.equal(a.get(p),CURRENT);
  }
  assert.equal(snapshot(a),before);assert.equal(snapshot(b),beforeB);
  assert.equal(a.stats().reads+b.stats().reads,0);assert.equal(a.stats().writes+b.stats().writes,0);
  console.log('PASS: two independent iPhones cannot replay a shared mismatched old ID; 11 old bindings unchanged, 3 current projects allowed');

  // An offline-to-online transition and a fresh WebKit context cannot
  // resurrect an earlier automatic authorization; the fence is stateless.
  const offline=make({online:false,stored:a.bindings});
  await assert.rejects(offline.check(offline.projects[0]),blocked);
  offline.env.navigator.onLine=true;
  await assert.rejects(offline.check(offline.projects[0]),blocked);
  const restart=make({stored:a.bindings});
  await assert.rejects(restart.check(restart.projects[0]),blocked);
  assert.equal(await restart.check(restart.projects[11]),CURRENT);
  assert.equal(snapshot(restart),before);
  assert.deepEqual(offline.stats(),{reads:0,writes:0});assert.deepEqual(restart.stats(),{reads:0,writes:0});
  console.log('PASS: offline/reconnect/restart never authorize historic mismatch or change local identity');

  // Existing matching registrations and unbound projects remain on their
  // normal path. This does not prove physical ownership of a matching ID.
  const existing=make({current:OLD,stored:a.bindings});
  assert.equal(await existing.check(existing.projects[0]),OLD);
  assert.equal(await existing.check({id:'unbound',client_key:'unbound'}),OLD);
  const detached=make({stored:new Map(a.bindings)});
  detached.bindings.set(detached.projects[0].client_key,{phase:'detached',scope:{ownerId:OWNER,projectId:detached.projects[0].id,deviceId:OLD}});
  await assert.rejects(detached.check(detached.projects[0]),blocked);
  assert.deepEqual(existing.stats(),{reads:0,writes:0});assert.deepEqual(detached.stats(),{reads:0,writes:0});
  console.log('PASS: current/unbound paths unchanged; detached mismatches protected');
  // Exercise the actual application coordinator's explicit recovery
  // boundary without enabling it in the production constructor.
  const {createRuntime}=require('../sentlog/delta-sync-app-runtime.js');
  const cp=a.projects[0],original={...a.bindings.get(cp.client_key),localProjectId:cp.client_key,baselineId:'baseline'};
  let saved=structuredClone(original),generation=1,marker=CURRENT,closed=0,reads=0,intercept;
  const forbidden=()=>{throw Error('normal sync or write must not run');};
  const runtimeOptions={records:{deltaJournal:{readBindingState:async()=>structuredClone(saved)}},
    session:()=>({user:{id:OWNER}}),ensureSession:forbidden,authGeneration:()=>generation,subscribeAuth:()=>()=>{},
    deviceId:()=>marker,authorizeScope:forbidden,install:forbidden,applyProjection:forbidden,readFile:forbidden,
    withFileLock:forbidden,actor:forbidden,factories:{store:forbidden,replica:forbidden,
      provider:options=>{assert.equal(options.refreshSession,undefined);return {rpc:async()=>{reads++;return {}},getSession:async()=>null,peekSession:()=>null,getUser:forbidden};},
      transport:({scope,provider})=>{assert.equal(scope.deviceId,CURRENT);return {
        getScope:()=>scope,inspect:()=>provider.rpc('sentlog_delta_inspect_v1',{p_project_id:scope.projectId,p_device_id:scope.deviceId}),
        list:()=>provider.rpc('sentlog_delta_list_groups_v1',{p_project_id:scope.projectId,p_device_id:scope.deviceId}),
        close(){closed++;},push:forbidden};}
    }};
  const disabled=createRuntime(runtimeOptions);
  await assert.rejects(disabled.inspectHistoricRecovery(cp),{code:'DELTA_RECOVERY_DISABLED'});disabled.close();
  const rt=createRuntime({...runtimeOptions,inspectRecoveryEvidence:async opts=>{
    assert.equal(opts.oldScope.deviceId,OLD);assert.equal(opts.scope.deviceId,CURRENT);
    assert.equal(opts.transport.push,undefined);assert.equal(opts.transport.subscribe,undefined);
    await opts.transport.inspect();await opts.transport.list(cp.id,0,100);
    await assert.rejects(opts.transport.list('other',0,100),{code:'DELTA_RECOVERY_SCOPE'});
    await intercept?.();
    return {readyForReplay:false,batchEvidence:{authorized:false},oldScope:opts.oldScope,currentScope:opts.scope,
      localProjectId:opts.localProjectId,baselineId:opts.baselineId};
  }});
  const evidence=await rt.inspectHistoricRecovery(cp);assert.equal(evidence.readyForReplay,false);
  assert.deepEqual(saved,original);assert.equal(reads,2);assert.equal(closed,1);
  intercept=async()=>{generation++;};
  await assert.rejects(rt.inspectHistoricRecovery(cp),{code:'DELTA_RECOVERY_CHANGED'});
  intercept=async()=>{saved={...saved,baselineId:'changed'};};
  await assert.rejects(rt.inspectHistoricRecovery(cp),{code:'DELTA_RECOVERY_CHANGED'});
  saved=structuredClone(original);intercept=async()=>{await assert.rejects(rt.inspectHistoricRecovery(cp),{code:'DELTA_RECOVERY_BUSY'});};
  await rt.inspectHistoricRecovery(cp);
  marker=OLD;
  await assert.rejects(rt.inspectHistoricRecovery(cp),{code:'DELTA_RECOVERY_SCOPE'});
  assert.deepEqual(saved,original);assert.equal(closed,4);rt.close();
  console.log('PASS: app coordinator read-only recovery boundary uses only current identity, denies normal writes and stale evidence');
  console.log('RELEASE BLOCKER: physical ownership of historic ID still requires a trustworthy recovery protocol and real-device verification.');
})().catch(error=>{console.error(error);process.exitCode=1;});
