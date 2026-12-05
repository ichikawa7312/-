'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {webcrypto}=require('node:crypto');
const {openApplication,createInstallerHarness,DRAWING}=require('./helpers/delta_recovery_fixture.cjs');
const C=require('../sentlog/record-collaboration.js'),D=require('../sentlog/delta-sync-core.js');
const Shadow=require('../sentlog/delta-sync-recovery-shadow.js');
if(!globalThis.crypto?.subtle)globalThis.crypto=webcrypto;
const scope={ownerId:'shadow-owner',projectId:'shadow-project',deviceId:'shadow-old-device'},local='shadow-local';
async function fixture(){
  const record=C.upgrade({id:'damage',memo:'before',photos:[]});
  const snapshot={project:{id:local,name:'Synthetic',collaborationVersion:1,drawings:[{id:'drawing',name:'Drawing'}]},
    drawings:[{meta:{id:'drawing',name:'Drawing'},state:{shapes:[record],scale:100}}]};
  const app=await openApplication({snapshot});
  const installer=await createInstallerHarness({app,scope,localProjectId:local,baseline:snapshot,baselineRevision:1,currentRevision:1});
  await installer.run();
  const drawing=JSON.parse(app.records.getItem(DRAWING+'drawing'));drawing.shapes[0].memo='保存済みの未送信入力';
  app.records.setItem(DRAWING+'drawing',JSON.stringify(drawing));await app.records.settled();
  const claim=await app.records.deltaJournal.claim({scope,localProjectId:local});
  return {app,installer,claim,state:await installer.store.readForVerification()};
}
test('real editor WAL projects only into shadow, with identical revision IDs after restart',async()=>{
  const f=await fixture();
  try{
    const disk=await f.app.durable(),source=structuredClone(f.state);
    const first=await Shadow.projectClaims({sourceState:source,claims:[f.claim],oldScope:scope,localProjectId:local,validate:()=>true});
    assert(first.state.outbox.length>source.outbox.length);
    assert(JSON.stringify(first.state.records).includes('保存済みの未送信入力'));
    assert.equal(first.ackAuthorized,false);
    assert.deepEqual(await f.app.durable(),disk,'projection cannot ACK or edit original claim/WAL');
    assert.deepEqual(await f.installer.store.readForVerification(),source,'source replica is immutable');
    const restarted=await f.app.restart();
    const sameClaim=await restarted.records.deltaJournal.claim({scope,localProjectId:local});
    const second=await Shadow.projectClaims({sourceState:source,claims:[sameClaim],oldScope:scope,localProjectId:local,validate:()=>true});
    assert.deepEqual(second,first,'restarting cannot manufacture different revision or event IDs');
    D.validateState(second.state,scope,true);
  }finally{f.installer.close();}
});
test('source changes or invalid claim ownership stop projection without touching durable data',async()=>{
  const f=await fixture();
  try{
    const disk=await f.app.durable();let checks=0;
    await assert.rejects(Shadow.projectClaims({sourceState:f.state,claims:[f.claim],oldScope:scope,localProjectId:local,
      validate:()=>++checks<3}),{code:'RECOVERY_SHADOW_CHANGED'});
    const other=structuredClone(f.claim);other.scope.deviceId='different';
    await assert.rejects(Shadow.projectClaims({sourceState:f.state,claims:[other],oldScope:scope,localProjectId:local,
      validate:()=>true}),{code:'RECOVERY_SHADOW_CLAIM'});
    assert.deepEqual(await f.app.durable(),disk);
    assert.deepEqual(await f.installer.store.readForVerification(),f.state);
  }finally{f.installer.close();}
});
