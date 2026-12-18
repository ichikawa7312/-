// Simulate the actual camera controller with delayed local saves and interrupted cleanup.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync(__dirname+'/../sentlog/continuous-camera.js','utf8');
async function run(){
 let n=0,refresh=0,stop=0,reset=0,fit=0,focus=0;
 const nodes={},noop=()=>{};
 function el(){return {style:{},classList:{add:noop,remove:noop},addEventListener:noop,setAttribute:noop,removeAttribute:noop,
   append(child){child.isConnected=true;if(child.id)nodes[child.id]=child},remove(){this.isConnected=false},
   replaceChildren:noop,pause:noop,play:async()=>{},readyState:4,videoWidth:120,videoHeight:80,
   toBlob(cb){cb(new Blob(['jpeg'],{type:'image/jpeg'}))},getContext:()=>({drawImage:noop}),
   focus:noop,getBoundingClientRect:()=>({left:0,right:300,top:0,bottom:200,width:300,height:200})}}
 const get=id=>nodes[id]??=el();
 const document={body:el(),head:el(),addEventListener:noop,createElement:el,getElementById:get,
 activeElement:{focus(opt){assert.equal(opt.preventScroll,true);focus++;if(n===5)throw Error('focus')}}};
 document.body.style.overflow='auto';
 const stage=get('stage');stage.style.transform='scale(3)';
 const target={projectId:'p',drawingId:'d',recordId:'r',ownerId:'o'};
 const win={document,navigator:{userAgent:'iPhone',mediaDevices:{getUserMedia:async()=>{
 const t={readyState:'live',enabled:true,stop(){stop++}};return {getTracks:()=>[t],getVideoTracks:()=>[t]}}}},
 File,Blob,URL,CustomEvent,console:{warn:noop},setTimeout,clearTimeout,addEventListener:noop,dispatchEvent:noop,
 currentView:'editor',activeDrawingId:'d',activeProjectId:'p',activeTouches:new Map(),
 resetTouchGesture(){reset++;win.activeTouches.clear()},fit(){fit++},
 SentlogRecords:{subscribe:()=>()=>{if(n===4)throw Error('unsubscribe')}},
 SentlogCollaborationPhotos:{captureTarget:()=>target,prepareCapture:()=>({}),register:async files=>{
 assert.ok(files[0].size);await new Promise(r=>setTimeout(r,5));
 assert.equal(api.deferEditorRefresh(()=>refresh++),true);
 return [{photoId:String(++n),originalSaved:true,status:'attached'}]}}};
 win.window=win;vm.runInNewContext(source,win);const api=win.SentlogContinuousCamera;
 for(let i=1;i<=12;i++){
   await api.open();assert.ok(get('sentlogContinuousCamera').isConnected);
   assert.equal(get('slCameraShutter').disabled,false);
   if(i===6)win.activeTouches.set(4,{});
   if(i===8)stage.getBoundingClientRect=()=>({left:500,width:100,height:100});
   if(i===9)win.activeDrawingId='other';
   get('slCameraShutter').onclick();get('slCameraDone').onclick();
   assert.ok(api.isOpen());
   for(let j=0;j<100&&api.isOpen();j++)await new Promise(r=>setTimeout(r,3));
   assert.equal(api.isOpen(),false);assert.equal(get('sentlogContinuousCamera').isConnected,false);
   assert.equal(document.body.style.overflow,'auto');assert.equal(stage.style.transform,'scale(3)');
   assert.deepEqual([stop,n,refresh,focus],[i,i,i,i]);
 }
 assert.deepEqual([reset,fit],[1,1]);console.log('PASS 12 iPhone controller cycles, delayed save, interrupted cleanup, gesture, viewport and navigation');
}
run().catch(e=>{console.error(e);process.exitCode=1});
