'use strict';
// Exercise the generated application code, not a second implementation.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync('sentlog/archive.js','utf8');
const start=source.indexOf('  async function report(control,guard,registered){');
const end=source.indexOf('  function canSync(cp,manual){',start);
assert.ok(start>=0&&end>start,'must run on exact delta production build');
const functions=source.slice(start,end);
function fixture(mode){
  const row={id:'p',client_key:'local-p',status:'active',checking:true,job_id:'j'};
  const job={id:'j',project_id:'p',state:'checking',required_devices:[{id:'device'}],catalog_hash:'hash'};
  const requests=[],writes=[];let uid='owner',registered='device',rowNow={...row},jobNow={...job},proofs=0,listCalls=0;
  const archive=()=>{rowNow={...row,checking:false,status:'archived'};jobNow={...job,state:'archived'};};
  const cancel=()=>{rowNow={...row,checking:false};jobNow={...job,state:'cancelled'};};
  const error=Error('確認の有効時間が切れました。もう一度やり直してください。');
  const rpc=async(action,id,data)=>{
    requests.push({action,id,data,device:registered});
    if(action==='list'){
      listCalls++;
      if(mode==='churn')return [{...row,job_id:'j'+listCalls}];
      const value=[{...rowNow}];
      if(mode==='before-inspect'&&listCalls===1)archive();
      return value;
    }
    if(action==='inspect'){
      if(mode==='churn')return {...jobNow,id:data.job_id,state:'cancelled'};
      return {...jobNow};
    }
    if(action==='report'){
      if(mode==='during-report'){archive();throw error;}
      if(mode==='expired'){rowNow={...row,checking:false};throw error;}
      if(mode==='permission')throw Error('端末登録を確認してください。');
      if(mode==='missing'){rowNow=null;throw error;}
      if(jobNow.state!=='checking')throw error;
      return {reported:true};
    }
    throw Error('unexpected action '+action);
  };
  const ctx={rpc,account(){},session:()=>({user:{id:uid}}),device:()=>registered,
    prove:async()=>{proofs++;if(mode==='during-proof')cancel();if(mode==='scope-change')registered='other-device';
      return {sha:'test-proof',validate(){}};},
    localStorage:{setItem:(k,v)=>writes.push({k,v})},C:{stable:JSON.stringify},
    Date,Map,JSON,owner:'owner',fresh:false,flight:null,controls:[],checked:new Map(),
    installed:false,currentJob:null};
  vm.createContext(ctx);vm.runInContext(functions+'\nthis.refresh=refresh;',ctx);
  return {ctx,requests,writes,get proofs(){return proofs;}};
}
(async()=>{
  for(const mode of ['before-inspect','during-proof','during-report','expired']){
    const f=fixture(mode);const rows=await f.ctx.refresh();
    assert.equal(rows[0].checking,false,mode);assert.equal(f.ctx.fresh,true,mode);
    assert.equal(f.requests.filter(x=>x.action==='report').length,mode==='before-inspect'?0:1,mode);
    assert.ok(f.requests.filter(x=>x.action==='list').length<=3,mode);
    assert.equal(f.proofs,mode==='before-inspect'?0:1,mode);
    assert.equal(JSON.parse(f.writes.at(-1).v)[0].checking,false,mode);
  }
  const good=fixture('normal');await good.ctx.refresh();
  const report=good.requests.find(x=>x.action==='report');assert.equal(report.data.clean,true);
  assert.deepEqual(JSON.parse(JSON.stringify(report.data.delta_proof)),{sha:'test-proof'});
  const bad=fixture('permission');await assert.rejects(bad.ctx.refresh(),/端末登録/);assert.equal(bad.ctx.fresh,false);
  const changed=fixture('scope-change');await assert.rejects(changed.ctx.refresh(),/端末登録が変更/);
  assert.equal(changed.requests.filter(x=>x.action==='report').length,0);assert.equal(changed.ctx.fresh,false);
  const churn=fixture('churn');await assert.rejects(churn.ctx.refresh(),/保管状態が変更/);
  assert.equal(churn.requests.filter(x=>x.action==='list').length,3);assert.equal(churn.ctx.fresh,false);
  console.log('PASS production archive refresh: stale list, terminal check, concurrent finalization, expiration, valid proof, denial, device change and bounded churn');
})().catch(error=>{console.error(error);process.exitCode=1;});
