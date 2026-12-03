'use strict';
// Exercise the actual generated header block, not a separately copied implementation.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const runtime=fs.readFileSync(path.join(__dirname,'../sentlog/phone-runtime.js'),'utf8');
const start="  if (phone && header) {\n",end="  ['projectsView','drawingsView'].forEach(id => {";
assert.equal(runtime.split(start).length,2);
const from=runtime.indexOf(start),to=runtime.indexOf(end,from);
assert.ok(to>from,'generated header boundary missing');
const block=runtime.slice(from,to);
let height=48,stored='',writes=0,observer=null,frames=[];
const header={getBoundingClientRect:()=>({height})};
const style={getPropertyValue:()=>stored,setProperty:(key,value)=>{assert.equal(key,'--sl-header-height');stored=value;writes++;}};
class ResizeObserver{constructor(cb){observer=cb;}observe(target){assert.equal(target,header);}}
const context={phone:true,header,document:{documentElement:{style}},window:{ResizeObserver},ResizeObserver,requestAnimationFrame:cb=>{frames.push(cb);return frames.length-1;}};
vm.runInNewContext(block,context);
assert.equal(stored,'48px');assert.equal(writes,1);
height=72;observer();observer();observer();
assert.equal(writes,1,'no style write during observer delivery');
assert.equal(frames.length,1,'duplicate frame must be coalesced, even with request ID 0');
frames.shift()();assert.equal(stored,'72px');assert.equal(writes,2);
observer();frames.shift()();assert.equal(writes,2,'unchanged height must not write');
height=60;observer();frames.shift()();assert.equal(stored,'60px');assert.equal(writes,3);
vm.runInNewContext(block,{phone:false,header,document:{documentElement:{style}}});assert.equal(writes,3);
console.log('PASS generated phone header: deferred resize writes, coalescing, no redundant updates and desktop isolation');
