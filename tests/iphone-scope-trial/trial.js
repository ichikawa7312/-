/* Synthetic-only, actual recovery session and REST transport. No production API. */
(async function(){
'use strict';
const $=id=>document.getElementById(id), show=v=>{$('result').textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
const build=$('build').textContent, prefix='sentlog-isolated-receipt-trial:'+build+':';
const dbName='sentlog-recovery-test-physical-'+build;
const launchMode=()=>window.navigator.standalone===true||window.matchMedia('(display-mode: standalone)').matches?'standalone':'browser';
const trialEvidence=cp=>({trialId:cp.trialId,launchMode:launchMode(),userAgent:navigator.userAgent,scope:'synthetic session only'});
const C=window.SentlogRecordCollaboration,D=window.SentlogDeltaSyncCore,T=window.SentlogDeltaTransport,S=window.SentlogDeltaRecoverySession;
const ok=(v,m)=>{if(!v)throw Error(m);},clone=v=>structuredClone(v);
const canon=v=>JSON.stringify(C.canonical(v));
const hash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canon(v)))),x=>x.toString(16).padStart(2,'0')).join('');
const OWNER='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',PID='11111111-1111-4111-8111-111111111111',OLD='aaaaaaaa-0000-4000-8000-000000000001',CURRENT='aaaaaaaa-0000-4000-8000-000000000072',BID='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const scope={ownerId:OWNER,projectId:PID,deviceId:CURRENT},oldScope={...scope,deviceId:OLD};
const baseline={schema:1,baselineId:BID,ownerId:OWNER,projectId:PID,snapshotRevision:1,cursor:0,recordCount:0,importedCount:0,snapshotSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),clientProjectId:'local-project',drawingIds:['drawing'],metadataCount:1,metadataManifestSha256:'c'.repeat(64),hashFormat:'postgres-jsonb-text-sha256-v1',state:'active',deltaEnabled:true,deviceMigrationVerified:false,assetDeliveryVerified:false};
const read=k=>JSON.parse(localStorage.getItem(prefix+k)||'null');
const write=(k,v)=>localStorage.setItem(prefix+k,JSON.stringify(v));
function event(n){return {schema:1,eventId:'old-event-'+n,projectId:PID,deviceId:OLD,drawingId:'drawing',recordId:'record-'+n,kind:'create',record:{id:'record-'+n,collab:{version:1,comments:{},fields:{},photos:{},deletion:{revisions:[{id:'original-alive-'+n,parents:[],actor:{deviceId:OLD,deviceName:'old author'},at:1,deleted:false,observed:[]}]}}}};}
async function request(){
 const entries=[event(3),{schema:1,kind:'atomic-group',groupId:'old-group-1',projectId:PID,deviceId:OLD,events:[event(4),event(5)]}];
 const plan_units=[];
 for(const source of entries){
  const seed=await hash(['sentlog-recovery-draft-v1',oldScope,scope,BID,source]);
  const alternate=async(e,i)=>({...e,deviceId:CURRENT,eventId:'recovery-v1:'+await hash([seed,'event',i])});
  const target=source.kind==='atomic-group'?{...source,deviceId:CURRENT,groupId:'recovery-v1:'+await hash([seed,'group']),events:await Promise.all(source.events.map(alternate))}:await alternate(source,0);
  plan_units.push({source,target});
 }
 return {pid:PID,old_did:OLD,new_did:CURRENT,bid:BID,pinned_head:0,batch_key:'recovery-batch-v1:'+await hash(['sentlog-recovery-batch-v1',oldScope,scope,BID,plan_units]),plan_units};
}
function receipt(r){let seq=r.pinned_head;const ack=(e,n)=>({seq:n,...Object.fromEntries(['eventId','projectId','deviceId','drawingId','recordId'].map(k=>[k,e[k]]))});
 return {status:'exact-retry',ack:{startSeq:1,endSeq:3,receipts:r.plan_units.map(({target})=>{if(target.kind!=='atomic-group')return {...ack(target,++seq),duplicate:false};const startSeq=seq+1,events=target.events.map(e=>ack(e,++seq));return {schema:1,projectId:PID,deviceId:CURRENT,groupId:target.groupId,startSeq,endSeq:seq,events,duplicate:false};})}};}
function history(r){let seq=0;return r.plan_units.map(({target})=>target.kind==='atomic-group'?{seq:seq+1,endSeq:seq+=target.events.length,group:clone(target)}:{seq:++seq,event:clone(target)});}
const fromArgs=a=>({pid:a.p_project_id,old_did:a.p_old_device_id,new_did:a.p_device_id,bid:a.p_baseline_id,pinned_head:a.p_pinned_head,batch_key:a.p_batch_key,plan_units:a.p_plan_units});
let generation=1,lose=false,transport=null,session=null,fixtureCalls=0;
function create(){
 const provider=T.createRestProvider({url:'https://synthetic.invalid',key:'fixture',Socket:null,channelFactory:null,session:()=>({access_token:'synthetic-token',user:{id:OWNER}}),fetch:async(url,options)=>{
   ok(new URL(url).origin==='https://synthetic.invalid','Unexpected target');
   fixtureCalls++;
   if(url.endsWith('/auth/v1/user'))return {ok:true,status:200,text:async()=>JSON.stringify({id:OWNER})};
   const name=url.split('/').pop(),args=JSON.parse(options.body),accepted=read('accepted');
   let value;
   if(name==='sentlog_delta_recover_receipt_v1'){
    if(accepted)ok(canon(accepted.request)===canon(fromArgs(args)),'Changed request on retry');
    value=accepted?.receipt||{status:'unknown'};
   }else if(name==='sentlog_delta_recover_batch_v1'){
    ok(lose&&!accepted,'Duplicate transmission or unexpected write');
    const r=fromArgs(args);ok(canon(r)===canon(await request()),'Unexpected synthetic request');
    write('accepted',{request:r,receipt:receipt(r),rows:history(r),sends:1});
    generation++;throw Error('Synthetic response lost after commit');
   }else if(name==='sentlog_delta_inspect_v1')value={schema:1,...scope,enabled:true,canActivate:false,checking:false,headSeq:accepted?3:0,baseline:clone(baseline)};
   else if(name==='sentlog_delta_list_groups_v1'){
    ok(accepted,'No synthetic history');const events=accepted.rows.filter(x=>x.seq>args.p_after).slice(0,Math.min(1,args.p_limit));
    value={schema:2,...scope,after:args.p_after,headSeq:3,events,hasMore:(events.at(-1)?.endSeq||events.at(-1)?.seq||args.p_after)<3};
   }else throw Error('Forbidden RPC '+name);
   return {ok:true,status:200,text:async()=>JSON.stringify(value)};
 }});
 transport=T.createTransport({provider,scope,currentScope:()=>scope,requestTimeoutMs:1500});
 session=S.createSession({indexedDB,scope,currentScope:()=>scope,authGeneration:()=>generation,transport,databaseName:dbName});
}
function close(){session?.close();transport?.close();}
async function stage1(){
 ok(!read('accepted')&&!read('checkpoint'),'Already started; reopen and use step 2');
 create();try{
  const r=await request(),row=await session.prepare(r,{baselineSha256:await hash(baseline),observationSha256:'d'.repeat(64)});
  lose=true;let rejected=false;try{await session.resume(row.id);}catch(e){rejected=e.code==='RECOVERY_SESSION_SCOPE';}
  ok(rejected,'Expected uncertain delivery');const stored=await session.read(row.id);
  ok(stored.state==='uncertain'&&canon(stored.request)===canon(r)&&read('accepted')?.sends===1,'Uncertain evidence not retained');
  const cp={id:row.id,requestSha256:row.requestSha256,page:pageId,trialId:crypto.randomUUID(),launchMode:launchMode()};
  write('checkpoint',cp);
  show({stage:'1: uncertain retained',build,...trialEvidence(cp),requestSha256:row.requestSha256,sends:1,cachedAssets,controlled:!!navigator.serviceWorker.controller,sourceAckAuthorized:false,instruction:'画面を閉じて再度開いてください。'});
 }finally{close();}
}
async function stage2(){
 const cp=read('checkpoint');ok(cp&&cp.page!==pageId,'Step 1 and a new page load are required');
 ok(typeof cp.trialId==='string'&&cp.launchMode===launchMode(),'Launch context changed: reopen the same trial icon or browser');
 create();try{
  const row=await session.read(cp.id);
  ok(row&&row.requestSha256===cp.requestSha256&&['uncertain','verified'].includes(row.state),'Durable request missing or changed');
  if(navigator.onLine===false){
   const calls=fixtureCalls,accepted=read('accepted');
   ok(accepted?.sends===1,'Synthetic receipt evidence missing');
   if(row.state==='uncertain'){
    let blocked=false;
    try{await session.resume(row.id);}catch(e){if(e.code!=='DELTA_OFFLINE')throw e;blocked=true;}
    ok(blocked,'Offline transport must refuse authentication');
   }
   const retained=await session.read(row.id);
   ok(retained.state===row.state&&retained.requestSha256===cp.requestSha256&&canon(retained.request)===canon(row.request)&&
      canon(read('accepted'))===canon(accepted)&&fixtureCalls===calls,'Offline request or receipt evidence changed');
   show({stage:'2a: offline retained',build,...trialEvidence(cp),requestSha256:retained.requestSha256,state:retained.state,sends:accepted.sends,fixtureCalls:fixtureCalls-calls,sourceAckAuthorized:false,online:navigator.onLine,instruction:'通信を戻してから手順2をもう一度実行してください。'});
   return;
  }
  const verified=await session.resume(row.id);
  ok(verified.state==='verified'&&verified.proof.matchedUnits===2&&verified.proof.sourceAckAuthorized===false&&verified.requestSha256===cp.requestSha256&&read('accepted').sends===1,'Receipt verification failed');
  show({stage:'2: exact receipt verified',build,...trialEvidence(cp),requestSha256:verified.requestSha256,historySha256:verified.proof.historySha256,matchedUnits:2,events:3,sends:1,sourceAckAuthorized:false,online:navigator.onLine,physicalDevice:'operator verification required'});
 }finally{close();}
}
let busy=false;const pageId=crypto.randomUUID();
let cachedAssets=0;
async function verifyOfflineShell(){
 const names=['index.html','trial.webmanifest','trial.css','trial.js','record-collaboration.js','delta-sync-core.js','delta-sync-transport.js','delta-sync-recovery-session.js'];
 const cacheName='sentlog-physical-receipt-trial-'+build;
 ok((await caches.keys()).includes(cacheName),'Build cache missing');
 const cache=await caches.open(cacheName);
 for(const name of names){const response=await cache.match(new URL('./'+name,location.href).href);ok(response?.ok,'Missing cached asset: '+name);}
 ok(navigator.serviceWorker.controller,'Offline shell not controlled');
 return names.length;
}
function networkStatus(){ $('network').textContent=navigator.onLine?'online':'offline'; }
window.addEventListener('online',networkStatus);
window.addEventListener('offline',networkStatus);
networkStatus();
$('launchMode').textContent=launchMode();
function buttons(){ $('start').disabled=busy||!!read('checkpoint')||!!read('accepted');$('resume').disabled=busy||!read('checkpoint')||read('checkpoint').page===pageId;}
function run(fn){return async()=>{if(busy)return;busy=true;buttons();try{await fn();}catch(e){show({stage:'STOP',code:e.code||e.name,error:e.message,build});}finally{busy=false;buttons();}};}
try{
 ok(/^[0-9a-f]{40}$/.test(build)&&isSecureContext,'Invalid build or insecure origin');
 ok(location.pathname==='/index.html'||location.pathname==='/' ,'Use the root of a separate trial-only origin');
 ok(typeof indexedDB.databases==='function','Cannot verify isolated storage');
 const dbs=await indexedDB.databases();ok(dbs.every(x=>x.name===dbName),'Existing database found: use a fresh trial-only origin');
 for(let i=0;i<localStorage.length;i++)ok(localStorage.key(i).startsWith(prefix),'Existing non-trial data: stop');
 await navigator.serviceWorker.register('./sw.js',{scope:'./'});
 await navigator.serviceWorker.ready;
 if(!navigator.serviceWorker.controller)await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Offline shell not controlled')),10000);navigator.serviceWorker.addEventListener('controllerchange',()=>{clearTimeout(timer);resolve();},{once:true});if(navigator.serviceWorker.controller){clearTimeout(timer);resolve();}});
 cachedAssets=await verifyOfflineShell();
 $('start').onclick=run(stage1);$('resume').onclick=run(stage2);buttons();
 show(read('checkpoint')?'再起動後の照合を実行できます。':'合成データ試験の準備完了');
}catch(e){show({stage:'STOP',error:e.message,build});}
})();
