'use strict';
/* Local synthetic browser test. Run after `npx playwright install chromium webkit`.
 * PURGE_BROWSER=webkit selects Safari's engine; the default is Chromium.
 */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const os=require('node:os');
const {chromium,webkit}=require('playwright');
const fixtureTools=require('./device_project_purge.integration.cjs');
const root=path.resolve(process.env.SENTLOG_PURGE_TEST_ROOT||path.join(__dirname,'..'));
const browsers={chromium,webkit};
const selected=process.env.PURGE_BROWSER||'chromium';
assert(browsers[selected],'Unknown PURGE_BROWSER');
const repeatCount=Number(process.env.PURGE_REPEAT||1);
assert(Number.isSafeInteger(repeatCount)&&repeatCount>=1&&repeatCount<=10,'PURGE_REPEAT must be an integer from 1 to 10');
let lastPhase='starting',activePage=null;
async function phase(label,action,timeout=30000){
 lastPhase=label;console.log('STEP '+selected+' '+label);
 let timer;try{return await Promise.race([Promise.resolve().then(action),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Timed out: '+label)),timeout);})]);}
 finally{clearTimeout(timer);}
}
const watchdog=setTimeout(()=>{console.error('WATCHDOG timeout in '+selected+' '+lastPhase);process.exit(1);},240000);
async function seed(page,data){
 await page.evaluate(async({data,databases})=>{
  const decode=value=>{
   if(value&&typeof value==='object'&&'__blob'in value){const hex=value.__blob,bytes=new Uint8Array(hex.length/2);for(let i=0;i<bytes.length;i++)bytes[i]=parseInt(hex.slice(i*2,i*2+2),16);
    return typeof value.__fileName==='string'?new File([bytes],value.__fileName,{type:value.type,lastModified:value.lastModified}):new Blob([bytes],{type:value.type});}
   if(Array.isArray(value))return value.map(decode);
   if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,decode(v)]));
   return value;
  };
  for(const [k,v]of data.local)localStorage.setItem(k,v);
  for(const [dbName,version,stores]of databases){
   console.info('storage-phase seed open '+dbName);
   const db=await new Promise((resolve,reject)=>{const q=indexedDB.open(dbName,version);q.onupgradeneeded=()=>{
    for(const name of stores){const s=q.result.createObjectStore(name,dbName==='sentlog-original-photos-v1'&&name==='meta'?{keyPath:'key'}:undefined);
     if(dbName==='sentlog-original-photos-v1'&&name==='meta'){s.createIndex('projectId','projectId');s.createIndex('createdAt','createdAt');s.createIndex('exportedAt','exportedAt');}}
   };q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('Fixture database blocked: '+dbName));q.onsuccess=()=>resolve(q.result);});
   console.info('storage-phase seed write '+dbName);
   try{await new Promise((resolve,reject)=>{const tx=db.transaction(stores,'readwrite');tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    for(const name of stores){const s=tx.objectStore(name);for(const [key,value]of data[dbName][name]){if(s.keyPath)s.put(decode(value));else s.put(decode(value),decode(key));}}
   });console.info('storage-phase seed committed '+dbName);}finally{db.close();}
  }
 },{data,databases:fixtureTools.databases});
}
async function snapshot(page){return page.evaluate(async({databases,label})=>{
 const result={local:Object.keys(localStorage).sort().map(k=>[k,localStorage.getItem(k)])};
 function failure(error,where){
  const detail={phase:label,...where,errorName:error?.name,errorMessage:error?.message||String(error)};
  window.__purgeSnapshotFailure=detail;console.error('storage-phase snapshot failure '+JSON.stringify(detail));
  return Error('Snapshot failed: '+JSON.stringify(detail));
 }
 async function diagnoseFreshBlob(where){
  let db,timeout;const operation={database:where.database,store:where.store,primaryKey:where.primaryKey,path:where.path};
  const read=async()=>{
   db=await new Promise((resolve,reject)=>{const q=indexedDB.open(where.database);q.onupgradeneeded=()=>q.transaction.abort();q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
   const value=await new Promise((resolve,reject)=>{const tx=db.transaction(where.store,'readonly'),q=tx.objectStore(where.store).get(where.primaryKey);let result;
    q.onsuccess=()=>{result=q.result;};tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error);});
   let nested=value;for(const key of where.valuePath||[])nested=nested?.[key];
   if(!(nested instanceof Blob))return {...operation,result:'not-a-Blob',valueType:typeof nested};
   // Keep this fresh connection open while reading. This diagnoses a stale
   // returned Blob versus unreadable persisted bytes without repairing data.
   const bytes=new Uint8Array(await nested.arrayBuffer());
   return {...operation,result:'readable',size:nested.size,type:nested.type,bytesRead:bytes.length,
    first64BytesHex:Array.from(bytes.slice(0,64),b=>b.toString(16).padStart(2,'0')).join('')};
  };
  try{return await Promise.race([read(),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Fresh Blob diagnostic timed out')),5000);})]);}
  catch(error){return {...operation,result:'unreadable',errorName:error?.name,errorMessage:error?.message||String(error)};}
  finally{clearTimeout(timeout);db?.close();}
 }
 const encode=async(value,where)=>{
  if(value instanceof Blob){
   const detail={...where,operation:'Blob.arrayBuffer',size:value.size,type:value.type};window.__purgeSnapshotState=detail;
   try{return {__blob:Array.from(new Uint8Array(await value.arrayBuffer()),b=>b.toString(16).padStart(2,'0')).join(''),type:value.type,
    ...(value instanceof File?{__fileName:value.name,lastModified:value.lastModified}:{})};}
   catch(error){
    const originalFailure=failure(error,detail),fresh=await diagnoseFreshBlob(where);
    window.__purgeFreshBlobDiagnostic=fresh;console.error('storage-phase fresh Blob diagnostic '+JSON.stringify(fresh));
    throw originalFailure;
   }
  }
  if(Array.isArray(value))return Promise.all(value.map((item,i)=>encode(item,{...where,path:where.path+'['+i+']',valuePath:[...(where.valuePath||[]),i]})));
  if(value&&typeof value==='object'){const out={};for(const k of Object.keys(value).sort())out[k]=await encode(value[k],{...where,path:where.path+'.'+k,valuePath:[...(where.valuePath||[]),k]});return out;}
  return value===undefined?'__undefined__':value;
 };
 for(const [name,version,stores]of databases){
  const db=await new Promise((resolve,reject)=>{const q=indexedDB.open(name,version);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(failure(q.error,{database:name,operation:'indexedDB.open'}));});
  const raw={};try{await new Promise((resolve,reject)=>{
   let tx,cursorFailure;try{tx=db.transaction(stores,'readonly');}catch(error){reject(failure(error,{database:name,stores,operation:'transaction'}));return;}
   tx.oncomplete=resolve;tx.onabort=()=>reject(cursorFailure||failure(tx.error,{database:name,stores,operation:'transaction.abort'}));
   for(const store of stores){
    const rows=[];raw[store]=rows;let key;
    const q=tx.objectStore(store).openCursor();
    q.onerror=()=>{cursorFailure=failure(q.error,{database:name,store,primaryKey:key,operation:'cursor.request'});};
    q.onsuccess=()=>{try{const c=q.result;if(!c)return;key=c.key;rows.push([key,c.value]);c.continue();}
     catch(error){cursorFailure=failure(error,{database:name,store,primaryKey:key,operation:'cursor.value/continue'});tx.abort();}};
   }
  });}finally{db.close();}
  // Preserve the original snapshot's ordering and byte reads. Only attach the
  // database/store/key/path to failures; never retry or ignore an unreadable Blob.
  result[name]={};
  for(const store of Object.keys(raw).sort())result[name][store]=await Promise.all(raw[store].map(([key,value])=>Promise.all([
   encode(key,{database:name,store,primaryKey:key,path:'key',valuePath:[]}),
   encode(value,{database:name,store,primaryKey:key,path:'value',valuePath:[]})
  ])));
 }
 return result;
},{databases:fixtureTools.databases,label:lastPhase});}
async function run(){
 const fixture=await fixtureTools.fixture(),seedData=await fixtureTools.snapshot(fixture),external=[];
 // Verify File-specific structured-clone semantics in the browser itself.
 // Node 22 structuredClone turns File into Blob; no File assertion is skipped.
 const mixedFile=data=>data.surveyFieldNoteDB[fixtureTools.LOG].find(([key])=>key===3)[1].files.find(item=>item.key==='photo:'+fixtureTools.DB+':photo-'+fixtureTools.DB).after;
 Object.assign(mixedFile(seedData),{__fileName:'保持写真_日本語.jpg',lastModified:1730000000123});
 const expectedFile={...mixedFile(seedData)};
 const server=http.createServer((request,response)=>{
  const url=new URL(request.url,'http://localhost');if(url.pathname==='/empty.html'){response.writeHead(200,{'Content-Type':'text/html'});response.end('<!doctype html><title>Test fixture</title>');return;}
  const filename=path.resolve(root,'.'+decodeURIComponent(url.pathname));
  if(!filename.startsWith(root+path.sep)){response.writeHead(403);response.end();return;}
  fs.readFile(filename,(error,body)=>{if(error){response.writeHead(404);response.end();return;}
   response.writeHead(200,{'Content-Type':filename.endsWith('.js')?'text/javascript':filename.endsWith('.html')?'text/html':'text/plain','Cache-Control':'no-store'});response.end(body);});
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 let browser,activeContext;const profiles=new Set();try{
  if(selected==='chromium')browser=await phase('launch',()=>chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}:{})}));
  for(let iteration=1;iteration<=repeatCount;iteration++)for(const width of [390,1280]){
   const caseLabel=(repeatCount>1?'repeat '+iteration+'/'+repeatCount+' ':'')+width;
   // Match storage_maintenance_ui.py: Linux WebKit private contexts cannot
   // persist native Blob fixtures. A fresh regular profile keeps native IDB
   // semantics and never shares data with another test or the user's browser.
   const profile=selected==='webkit'?fs.mkdtempSync(path.join(os.tmpdir(),'sentlog-purge-webkit-')):null;
   if(profile)profiles.add(profile);
   const options={viewport:{width,height:900},serviceWorkers:'block'};
   const context=await phase(caseLabel+' create context',()=>profile?webkit.launchPersistentContext(profile,{...options,headless:true,timeout:30000}):browser.newContext(options));
   activeContext=context;
   const page=context.pages()[0]||await context.newPage(),errors=[];
   activePage=page;context.setDefaultTimeout(15000);context.setDefaultNavigationTimeout(15000);
   page.on('pageerror',error=>errors.push(String(error)));
   page.on('console',message=>{if(message.text().startsWith('storage-phase '))console.log(message.text());});
   await context.route('**/*',route=>{if(new URL(route.request().url()).origin===origin)return route.continue();external.push(route.request().url());return route.abort();});
   await phase(caseLabel+' seed navigation',()=>page.goto(origin+'/empty.html'));await phase(caseLabel+' seed five databases',()=>seed(page,seedData));
   await phase(caseLabel+' maintenance navigation',()=>page.goto(origin+'/sentlog/device-project-purge.html?project='+fixtureTools.A));
   await page.waitForFunction(()=>document.querySelector('#purge-project-name').textContent==='Delete target',{},{timeout:15000});
   assert.equal(await page.locator('#purge-run').isDisabled(),true,'initial navigation must not authorize deletion');
   assert.deepEqual((await phase(caseLabel+' initial readonly snapshot',()=>snapshot(page))).surveyFieldNoteDB,seedData.surveyFieldNoteDB,'read-only inspection did not mutate file DB');
   await page.locator('#purge-name').fill('wrong');await page.locator('#purge-pc-confirmed').check();
   assert.equal(await page.locator('#purge-run').isDisabled(),true,'wrong project name disables destructive button');
   await page.locator('#purge-name').fill('Delete target');await page.locator('#purge-pc-confirmed').uncheck();
   assert.equal(await page.locator('#purge-run').isDisabled(),true,'PC acknowledgement is required');
   await page.locator('#purge-pc-confirmed').check();assert.equal(await page.locator('#purge-run').isEnabled(),true);
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page must not overflow narrow viewport');
   // Exercise the user's stop control after an actual native-IDB commit.
   // Keep the production storage code and AbortSignal; the wrapper only clicks
   // the visible button at a deterministic progress boundary.
   await page.evaluate(()=>{
    const api=window.SentlogDeviceProjectPurgeStore;let requested=false;
    window.SentlogDeviceProjectPurgeStore={...api,purge(input){window.__purgeTestError=null;return api.purge({...input,onProgress(update){
     input.onProgress?.(update);
     if(!requested&&update.stage==='sentlog-delta-migration-v1/items'&&update.phaseProcessed>0){
      requested=true;
      const stop=document.querySelector('#purge-stop'),back=document.querySelector('#purge-back');
      window.__purgeStopVisible=!stop.hidden&&!stop.disabled;
      stop.click();
      window.__purgeAbortHold={stopDisabled:stop.disabled,backBlocked:back.getAttribute('aria-disabled')==='true',runDisabled:document.querySelector('#purge-run').disabled};
     }
    }}).catch(error=>{
     window.__purgeTestError=Object.fromEntries(['name','message','code','stage','rowSeq','blobSize','blobOffset','causeName','causeMessage'].map(key=>[key,error?.[key]]));
     throw error;
    });}};
   });
   await phase(caseLabel+' interrupt native deletion',()=>page.locator('#purge-run').click());
   await phase(caseLabel+' interrupted deletion settles',()=>page.waitForFunction(()=>{
    const retry=document.querySelector('#purge-retry');return !retry.hidden&&!retry.disabled&&document.querySelector('#purge-status').textContent.includes('削除を中断しました');
   }));
   assert.equal(await page.evaluate(()=>window.__purgeStopVisible),true,'stop control is available during work');
   assert.deepEqual(await page.evaluate(()=>window.__purgeAbortHold),{stopDisabled:true,backBlocked:true,runDisabled:true},'navigation and another deletion stay blocked until abort settles');
   assert.equal(await page.locator('#purge-run').isDisabled(),true,'must inspect the interrupted state before allowing a retry');
   assert.equal(await page.locator('#purge-status').evaluate(el=>el.classList.contains('success')),false,'interruption is never reported as completion');
   const stopped=await phase(caseLabel+' interrupted durable snapshot',()=>snapshot(page));
   assert.deepEqual(mixedFile(stopped),expectedFile,'native File bytes, name, type and timestamp survive interruption');
   assert.equal(JSON.parse(stopped.local.find(([k])=>k===fixtureTools.TOMBSTONES)[1]).projects[fixtureTools.A].status,'deleting');
   assert(stopped['sentlog-delta-migration-v1'].items.every(([key])=>!JSON.stringify(key).includes(fixtureTools.CA)),'first native batch really committed before interruption');
   assert.deepEqual(stopped['sentlog-original-photos-v1'],seedData['sentlog-original-photos-v1'],'later stores are untouched after cancellation');
   await phase(caseLabel+' inspect for resumption',()=>page.locator('#purge-retry').click());
   await page.waitForFunction(()=>document.querySelector('#purge-run').textContent==='この案件の削除を再開する');
   assert.equal(await page.locator('#purge-run').isDisabled(),true,'resumption requires confirmations again');
   await page.locator('#purge-name').fill('Delete target');await page.locator('#purge-pc-confirmed').check();
   await phase(caseLabel+' delete click',()=>page.locator('#purge-run').click());
   await phase(caseLabel+' delete completion or safe stop',()=>page.waitForFunction(()=>{
    const status=document.querySelector('#purge-status'),retry=document.querySelector('#purge-retry');
    return status.classList.contains('success')||!retry.hidden&&!retry.disabled;
   },{},{timeout:30000}));
   const completion=await page.evaluate(()=>({success:document.querySelector('#purge-status').classList.contains('success'),
    status:document.querySelector('#purge-status').textContent,stage:document.querySelector('#purge-status').dataset.stage,error:window.__purgeTestError}));
   assert(completion.success,'Native deletion stopped before completion: '+JSON.stringify(completion));
   const after=await phase(caseLabel+' deleted snapshot',()=>snapshot(page)),main=after.surveyFieldNoteDB,ws=JSON.parse(main.files.find(([k])=>k===fixtureTools.PREFIX+fixtureTools.WS)[1]);
   assert.deepEqual(ws.projects.map(p=>p.id),[fixtureTools.B]);
   assert.deepEqual(mixedFile(after),expectedFile,'native File bytes, name, type and timestamp survive journal replacement and pin cleanup');
   const beforeB=seedData.surveyFieldNoteDB.files.filter(([k])=>k===fixtureTools.PREFIX+fixtureTools.DRAW+fixtureTools.DB||k==='background:'+fixtureTools.DB||k.startsWith('photo:'+fixtureTools.DB+':'));
   for(const row of beforeB)assert.deepEqual(main.files.find(([k])=>k===row[0]),row,'other project retained byte for byte');
   assert(main[fixtureTools.CONTROL].every(([key])=>!String(key).startsWith(fixtureTools.PIN_PREFIX)),'successful native deletion removes every temporary retained-Blob pin');
   for(const bytes of ['A current photo bytes','A historic bytes','A camera original bytes','A retained PDF bytes','A old PDF bytes'])assert(!JSON.stringify(after).includes(Buffer.from(bytes).toString('hex')),'selected Blob preimage survived');
   assert.equal(JSON.parse(after.local.find(([k])=>k===fixtureTools.TOMBSTONES)[1]).projects[fixtureTools.A].status,'deleted');
   await phase(caseLabel+' success screenshot',()=>page.screenshot({path:'/tmp/sentlog-purge-'+selected+'-'+width+(repeatCount>1?'-repeat-'+iteration:'')+'.png',fullPage:true}));
   await phase(caseLabel+' reload',()=>page.reload());await page.waitForFunction(()=>!document.querySelector('#purge-project').disabled,{},{timeout:15000});
   assert.equal(await page.locator('#purge-project option[value="'+fixtureTools.A+'"]').count(),0,'deleted project not selectable after reload');
   assert.equal(await page.locator('#purge-project option[value="'+fixtureTools.B+'"]').count(),1,'other project remains selectable');
   // Reopen the application's actual built record store after leaving the
   // maintenance page. This catches broken cutoff references and DB revisions,
   // not merely surviving bytes in an unopened database.
   await phase(caseLabel+' reopen navigation',()=>page.goto(origin+'/empty.html'));
   await phase(caseLabel+' load fence',()=>page.addScriptTag({url:origin+'/sentlog/device-project-purge-fence.js'}));
   await phase(caseLabel+' load record-store',()=>page.addScriptTag({url:origin+'/sentlog/record-store.js'}));
   const reopened=await phase(caseLabel+' native reopen and edit',()=>page.evaluate(async({WS,DRAW,A,B,DA,DB})=>{
    const statePhase=value=>{window.__purgeTestPhase=value;console.info('storage-phase '+value);};
    const records=window.SentlogRecords;statePhase('records.init');await records.init();statePhase('ensureProjectLoaded');await records.ensureProjectLoaded?.(B);
    const workspace=JSON.parse(records.getItem(WS));
    const state=JSON.parse(records.getItem(DRAW+DB));state.shapes[0].memo='Native browser edit after deletion';
    statePhase('setItem+flush');records.setItem(DRAW+DB,JSON.stringify(state));await records.flush();
    statePhase('writeFile');await records.writeFile('photo:'+DB+':after-delete',new Blob(['new B native browser photo'],{type:'image/jpeg'}));statePhase('settled');await records.settled();records.assertSafe();
    let projectBlocked=false,fileBlocked=false;
    statePhase('resurrection guards');try{records.setItem(WS,JSON.stringify({...workspace,projects:[...workspace.projects,{id:A,name:'Resurrection attempt',drawings:[]}]}));await records.flush();}catch{projectBlocked=true;}
    try{await records.writeFile('background:'+DA,new Blob(['forbidden restored A PDF']));}catch{fileBlocked=true;}
    return {projects:JSON.parse(records.getItem(WS)).projects.map(p=>p.id),memo:JSON.parse(records.getItem(DRAW+DB)).shapes[0].memo,projectBlocked,fileBlocked};
   },Object.fromEntries(["WS","DRAW","A","B","DA","DB"].map(key=>[key,fixtureTools[key]]))));
   assert.deepEqual(reopened.projects,[fixtureTools.B]);
   assert.equal(reopened.memo,'Native browser edit after deletion');
   assert.equal(reopened.projectBlocked,true,'built record store rejects deleted workspace restoration');
   assert.equal(reopened.fileBlocked,true,'built record store rejects deleted photo/PDF restoration');
   const reopenedDisk=await phase(caseLabel+' reopened durable snapshot',()=>snapshot(page));
   assert.deepEqual(mixedFile(reopenedDisk),expectedFile,'native File bytes and metadata remain intact after reload and subsequent editing');
   assert.equal(JSON.parse(reopenedDisk.surveyFieldNoteDB.files.find(([k])=>k===fixtureTools.PREFIX+fixtureTools.DRAW+fixtureTools.DB)[1]).shapes[0].memo,reopened.memo);
   assert.deepEqual(errors,[],'uncaught page exceptions');
   await phase(caseLabel+' close context',()=>context.close(),10000);activePage=null;activeContext=null;
   if(profile){fs.rmSync(profile,{recursive:true,force:true});profiles.delete(profile);}
   console.log('PASS '+selected+' '+caseLabel+'px actual IndexedDB deletion, history cleanup, confirmation, and reload');
  }
  assert.deepEqual(external,[],'maintenance page must make no remote requests');
 }catch(error){
  console.error('FAILED phase: '+lastPhase);
  if(activePage){try{console.error(await phase('failure page status',()=>activePage.evaluate(()=>({url:location.href,phase:window.__purgeTestPhase,status:document.querySelector('#purge-status')?.textContent,stage:document.querySelector('#purge-status')?.dataset.stage,error:window.__purgeTestError,snapshotFailure:window.__purgeSnapshotFailure,snapshotState:window.__purgeSnapshotState,freshBlobDiagnostic:window.__purgeFreshBlobDiagnostic})),5000));}catch{}
   try{const failedSnapshot=await phase('failure readonly storage snapshot',()=>snapshot(activePage),10000);
    console.error('Failure snapshot readable: '+JSON.stringify(Object.fromEntries(fixtureTools.databases.map(([database,,stores])=>[database,Object.fromEntries(stores.map(store=>[store,failedSnapshot[database][store].length]))]))));
   }catch(diagnosticError){console.error('Failure snapshot error: '+diagnosticError.message);}
   try{await phase('failure screenshot',()=>activePage.screenshot({path:'/tmp/sentlog-purge-'+selected+'-failure.png',fullPage:true,timeout:5000}),6000);}catch{}}
  throw error;
 }finally{
  if(activeContext)try{await phase('close active context',()=>activeContext.close(),10000);}catch(error){console.error(error.message);}
  if(browser)try{await phase('close browser',()=>browser.close(),10000);}catch(error){console.error(error.message);}
  server.closeAllConnections?.();try{await phase('close HTTP fixture',()=>new Promise(resolve=>server.close(resolve)),10000);}catch(error){console.error(error.message);}
  for(const profile of profiles)fs.rmSync(profile,{recursive:true,force:true});
 }
}
run().then(()=>clearTimeout(watchdog),error=>{console.error(error);clearTimeout(watchdog);process.exit(1);});
