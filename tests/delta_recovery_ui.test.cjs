'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const UI=require('../sentlog/delta-sync-recovery-ui.js');
class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.style={};this.attributes={};this.hidden=false;this.disabled=false;this.textContent='';}
  append(...nodes){for(const node of nodes){node.parentNode=this;this.children.push(node);}}
  after(node){const parent=this.parentNode;node.parentNode=parent;parent.children.splice(parent.children.indexOf(this)+1,0,node);}
  setAttribute(key,value){this.attributes[key]=value;}
  remove(){if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(node=>node!==this);}
}
function fixture(){
  const listeners=new Map(),body=new Element('body'),details=new Element('details');details.id='sentlogCloudDetails';body.append(details);
  const doc={body,createElement:tag=>new Element(tag),getElementById(id){const visit=node=>node.id===id?node:node.children.map(visit).find(Boolean);return visit(body);},
    addEventListener:(kind,fn)=>listeners.set(kind,fn),removeEventListener:kind=>listeners.delete(kind)};
  const context={ownerId:'owner',deviceId:'current',generation:1,projectSelection:'local'};
  const project={id:'shared',client_key:'local',status:'active',name:'対象案件'},calls=[];
  let device='old',subscription,invoke=async()=>({bindingHandedOver:false,syncResumed:false}),sync=async()=>({enabled:true,pending:0,applied:true,deferred:false});
  const runtime={recoverHistoricProject:async(cp,options)=>{calls.push({cp,options});return invoke(cp,options);},
    sync:async(cp,options)=>{calls.push({cp,options,sync:true});return sync(cp,options);}};
  const ui=UI.create({document:doc,runtime,currentContext:()=>({...context}),
    readBinding:cp=>({localProjectId:cp.client_key,phase:'active',scope:{ownerId:'owner',projectId:cp.id,deviceId:device}}),
    subscribeContext:fn=>{subscription=fn;return()=>{subscription=null;};}});
  return {ui,doc,project,calls,context,get:id=>doc.getElementById('sentlogDeviceRecovery'+id),
    invoke:fn=>{invoke=fn;},sync:fn=>{sync=fn;},handedOver:()=>{device='current';},
    authChanged(){context.generation++;subscription?.();},projectChanged(){context.projectSelection='other-local';listeners.get('change')?.({target:{id:'sentlogSyncProjectSelect'}});}};
}
function pending(){let resolve,reject;return {promise:new Promise((yes,no)=>{resolve=yes;reject=no;}),resolve,reject};}
test('offer sends nothing; explicit one-project action reports progress and only verified final completion',async()=>{
  const f=fixture(),wait=pending();try{
    f.invoke((cp,options)=>{options.onProgress({phase:'protecting-input',localProjectId:'local'});return wait.promise;});
    assert.equal(f.ui.offer(f.project),true);assert.equal(f.calls.length,0);assert.equal(f.get('Notice').hidden,false);
    const running=f.get('Start').onclick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].cp.id,'shared');
    assert.equal(f.get('Start').disabled,true);assert.match(f.get('Status').textContent,/控え/);
    assert.equal(f.ui.offer({...f.project,id:'other-shared',client_key:'other-local'}),false);
    f.calls[0].options.onProgress({phase:'complete',message:'complete'});assert.doesNotMatch(f.get('Status').textContent,/complete/);
    f.handedOver();wait.resolve({bindingHandedOver:true,syncResumed:true});await running;
    assert.equal(f.get('Start').hidden,true);assert.match(f.get('Status').textContent,/同期・画面への反映を確認/);
    f.calls[0].options.onProgress({phase:'sending'});assert.equal(f.get('Start').hidden,true,'late progress cannot resurrect a finished button');
  }finally{f.ui.dispose();}
});
test('abort retains a retry entry and passes a fresh signal on retry without authorizing another project',async()=>{
  const f=fixture();try{
    f.invoke((_cp,{signal})=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true})));
    f.ui.offer(f.project);const first=f.get('Start').onclick(),signal=f.calls[0].options.signal;
    f.get('Stop').onclick();assert(signal.aborted);await first;
    assert.match(f.get('Status').textContent,/保持/);assert.equal(f.get('Start').disabled,false);
    f.invoke(async()=>({bindingHandedOver:false,syncResumed:false}));await f.get('Start').onclick();
    assert.equal(f.calls.length,2);assert.notEqual(f.calls[1].options.signal,signal);assert.equal(f.calls[1].options.signal.aborted,false);
    assert(f.calls.every(call=>call.cp.id===f.project.id));assert.equal(f.get('Start').hidden,false);
  }finally{f.ui.dispose();}
});
test('auth or project change aborts and hides the old entry; late progress/completion cannot restore it',async()=>{
  for(const change of ['authChanged','projectChanged']){
    const f=fixture(),wait=pending();try{
      f.invoke(()=>wait.promise);f.ui.offer(f.project);const running=f.get('Start').onclick();f[change]();
      assert.equal(f.calls[0].options.signal.aborted,true);assert.equal(f.get('Notice').hidden,true);
      f.calls[0].options.onProgress({phase:'sending'});wait.resolve({bindingHandedOver:true,syncResumed:true});await running;
      assert.equal(f.get('Notice').hidden,true);await f.get('Start').onclick();assert.equal(f.calls.length,1);
    }finally{f.ui.dispose();}
  }
});
test('handover without confirmed projection offers scoped ordinary sync and never claims completion while deferred',async()=>{
  const f=fixture();try{
    f.invoke(async()=>{f.handedOver();return {bindingHandedOver:true,syncResumed:false,resumeError:{message:'offline'}};});
    f.ui.offer(f.project);await f.get('Start').onclick();assert.equal(f.get('Start').textContent,'この案件の同期を再開');
    assert.match(f.get('Status').textContent,/まだ確認できていません/);
    f.sync(async()=>({enabled:true,pending:0,applied:false,deferred:true}));await f.get('Start').onclick();assert.equal(f.get('Start').hidden,false);
    f.sync(async()=>({enabled:true,pending:0,applied:true,deferred:false}));await f.get('Start').onclick();assert.equal(f.get('Start').hidden,true);
    assert.equal(f.calls.filter(call=>call.sync).length,2);assert(f.calls.slice(1).every(call=>call.options.confirmation===true));
  }finally{f.ui.dispose();}
});
