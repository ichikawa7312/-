'use strict';
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const text=fs.readFileSync('sentlog/toolbar-icons.js','utf8');
const helper=text.match(/function tooltipPosition\(r,size,v,kind\)\{[\s\S]+?(?=\n  \/\/ END TOOLTIP POSITION)/)[0];
const place=vm.runInNewContext(helper+';tooltipPosition');
function check(r,size,v,kind){
 const p=place(r,size,v,kind);if(!p)return p;
 assert.ok(p.left>=v.left+8-.01&&p.top>=v.top+8-.01);
 assert.ok(p.left+p.width<=v.left+v.width-8+.01&&p.top+p.height<=v.top+v.height-8+.01);
 assert.ok(p.left+p.width<=r.left||p.left>=r.right||p.top+p.height<=r.top||p.top>=r.bottom,'Tooltip overlaps its owner');
 return p;
}
for(const width of [320,360,390,820,1280,1600]){
 const v={left:0,top:0,width,height:844},size={width:Math.min(360,width-16),height:48};
 for(const left of [8,55,width-52]){
  const r={left,right:left+44,top:64,bottom:108};
  assert.equal(check(r,size,v,'hold').placement,'above');
  assert.equal(check(r,size,v,'hover').placement,'below');
 }
}
// Nonzero visualViewport offsets and short-height fallback remain inside the visible area.
for(const width of [160,240,390,820])for(const height of [100,160,390,844]){
 const v={left:23,top:41,width,height};
 for(const dx of [8,60,width-52])for(const dy of [8,40,height-52]){
  const r={left:v.left+dx,right:v.left+dx+44,top:v.top+dy,bottom:v.top+dy+44};
  for(const h of [48,68,120])for(const kind of ['hold','hover','focus'])check(r,{width:Math.min(360,width-16),height:h},v,kind);
 }
}
const side=check({left:8,right:52,top:10,bottom:54},{width:360,height:68},{left:0,top:0,width:820,height:390},'hold');
assert.equal(side.placement,'right');
const clipped=check({left:8,right:52,top:30,bottom:74},{width:280,height:120},{left:0,top:0,width:320,height:130},'hold');
assert.ok(clipped.height<120);
for(const marker of ["tip.dataset.input=kind","dismissPointers","dismissClickUntil","tipKind==='hold'","overflow:auto","visualViewport?.addEventListener('scroll'"])assert.ok(text.includes(marker));
console.log('PASS v1.52: above-first hold, mouse below, visual viewport offsets, edge/fallback/clipped containment and owner nonoverlap');


function checkToolbarPointerRecovery(source){
  // Execute the real generated event handlers, with a minimal DOM/event harness.
  const declarations=source.slice(source.indexOf('  let focusItem='),source.indexOf('  function update()'));
  const handlers=source.slice(source.indexOf('  function cancel(suppress=true)'),source.indexOf("  tip.addEventListener('pointerenter'"));
  if(!declarations.includes('suppressed')||!handlers.includes('document.addEventListener'))throw Error('Toolbar handler anchors changed');
  function scenario(){
    const listeners={document:{},window:{},button:{}},timers=new Map();
    let now=100,serial=0,commands=0;
    const on=where=>(type,fn)=>{(listeners[where][type]??=[]).push(fn);};
    const button={addEventListener:on('button'),getBoundingClientRect:()=>({left:0,top:0,right:50,bottom:50})};
    const target={closest:()=>button},outside={closest:()=>null};
    const doc={addEventListener:on('document')},win={addEventListener:on('window')};
    const bar={contains:t=>t===target},tip={hidden:true,contains:()=>false};
    const code=declarations+handlers+
      "\nfunction hide(){tip.hidden=true;tipKind='';tipOwner=null;}"+
      "\nfunction show(b,kind){tip.hidden=false;tipKind=kind;tipOwner=b;}"+
      "\nfunction update(){} function scheduleHide(){}";
    new Function('items','document','window','bar','tip','performance','setTimeout','clearTimeout','queueMicrotask',code)(
      [{b:button}],doc,win,bar,tip,{now:()=>now},
      fn=>{const id=++serial;timers.set(id,fn);return id;},id=>timers.delete(id),()=>{});
    function event(id,where,primary=true,type='touch'){
      return {pointerId:id,pointerType:type,isPrimary:primary,button:0,
        clientX:25,clientY:25,target:where==='button'?target:outside,
        blocked:false,preventDefault(){this.blocked=true;},
        stopImmediatePropagation(){this.blocked=true;},stopPropagation(){}};
    }
    function dispatch(where,type,e){
      for(const fn of listeners[where][type]||[]){fn(e);if(e.blocked)break;}
      return e;
    }
    function down(id,where='button',primary=true,type='touch'){
      const e=event(id,where,primary,type);dispatch('window','pointerdown',e);
      if(!e.blocked)dispatch('document','pointerdown',e);
      if(!e.blocked&&where==='button')dispatch('button','pointerdown',e);
      return e;
    }
    function end(id,where='button',primary=true,type='touch',skipDocument=false,name='pointerup'){
      const e=event(id,where,primary,type);dispatch('window',name,e);
      if(!skipDocument&&!e.blocked)dispatch('document',name,e);
      return e;
    }
    function click(id,where='button',primary=true,type='touch'){
      const e=event(id,where,primary,type);dispatch('document','click',e);
      if(!e.blocked&&where==='button')dispatch('button','click',e);
      if(!e.blocked&&where==='button')commands++;
      now+=100;return !e.blocked;
    }
    function tap(id,type='touch'){down(id,'button',true,type);end(id,'button',true,type);return click(id,'button',true,type);}
    function hold(id){down(id);for(const fn of [...timers.values()])fn();end(id);return click(id);}
    return {down,end,click,tap,hold,tip,commands:()=>commands};
  }
  function must(value,message){if(!value)throw Error(message);}
  // Missing both termination notifications: the next primary touch must recover.
  for(const type of ['touch','pen']){
    const s=scenario();s.down(10,'outside',true,type);
    for(const id of [11,12,13])must(s.tap(id,type),'Stale '+type+' blocked a fresh primary tap');
    must(s.commands()===3,'A valid tap must execute exactly one command');
  }
  // A window-level end still cleans up even when a field handler prevents document delivery.
  for(const name of ['pointerup','pointercancel']){
    const s=scenario();s.down(20,'outside',true,'pen');s.end(20,'outside',true,'pen',true,name);
    must(s.tap(21),'Intercepted '+name+' left a stale pen contact');
  }
  // A real simultaneous pair must not execute a toolbar command.
  for(const second of ['touch','pen']){
    const s=scenario();s.down(30);s.down(31,'outside',second==='pen',second);
    s.end(30);must(!s.click(30),'Genuine multi-contact triggered toolbar');
    s.end(31,'outside',second==='pen',second);
    must(s.tap(32)&&s.commands()===1,'Toolbar did not recover after multi-contact');
  }
  // Long press is help, not a drawing command. A fresh deliberate tap still works.
  {
    const s=scenario();must(!s.hold(40)&&!s.tip.hidden,'Long press must show help without command');
    must(s.tap(41)&&s.commands()===1,'Tap immediately after held help failed');
  }
  // Held-help dismissal must consume only that gesture, even if its end is lost.
  {
    const s=scenario();must(!s.hold(50),'Held help unexpectedly activated');
    must(s.down(51,'outside').blocked,'Outside dismissal leaked into canvas');
    must(s.tap(52)&&s.commands()===1,'Lost dismissal end locked subsequent toolbar tap');
  }
  // Normal dismissal release/click remains swallowed; no drawing command is generated.
  {
    const s=scenario();s.hold(60);must(s.down(61,'outside').blocked,'Outside dismissal down leaked');
    must(s.end(61,'outside').blocked,'Outside dismissal up leaked');
    must(!s.click(61,'outside'),'Outside dismissal click leaked');
    must(s.tap(62)&&s.commands()===1,'Normal dismissal broke next toolbar tap');
  }
}

checkToolbarPointerRecovery(text);
console.log('PASS toolbar pointer recovery: interrupted gestures, real multi-contact, held help and fresh taps');
