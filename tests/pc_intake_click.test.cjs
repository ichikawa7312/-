'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync('sentlog-pc/pc-intake-claim.txt','utf8');
const handler=html.slice(html.indexOf('async function claimIntakeReceiver'),html.indexOf("$('intakeReceiverBtn').onclick"));
(async()=>{
 for(const scenario of ['current','no-permission','no-pc-registration','switched']){
  let saved=scenario==='no-pc-registration'?null:'current-browser-pc';
  const button={},result={},requests=[];
  let secret=null;
  const ctx={crypto:require('node:crypto').webcrypto,session:{user:{id:'owner'}},DEVICE_KEY:'pc-only',ensureSession:async()=>{},
   rootHandle:{queryPermission:async()=>scenario==='no-permission'?'denied':'granted'},
   localStorage:{getItem:k=>k==='pc-only'?saved:secret,setItem:(k,v)=>{secret=v}},$:id=>id==='intakeReceiverBtn'?button:result,
   rest:async(path,opt)=>{assert.equal(path,'/rest/v1/rpc/sentlog_pc_intake_receiver_v1');const body=JSON.parse(opt.body);
    requests.push(body);if(scenario==='switched')saved='different';return {receiver:body.p_pc_device_id,active:true};}};
  vm.runInNewContext(handler,ctx);await ctx.claimIntakeReceiver();
  assert.equal(button.disabled,false);assert.equal(requests.length,['current','switched'].includes(scenario)?1:0);
  if(requests.length)assert.deepEqual(requests[0],{p_action:'claim',p_pc_device_id:'current-browser-pc',p_key:secret});
  assert.equal(result.textContent.includes('指定しました'),scenario==='current');
 }
 console.log('PASS current PC chosen from this browser, writable folder check, missing registration and account continuity');
})().catch(e=>{console.error(e);process.exitCode=1;});
