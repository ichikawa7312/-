'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const src=fs.readFileSync(process.env.SENTLOG_ZOOM_SOURCE||'sentlog/part09.txt','utf8');
const position=src.match(/function getLabelPos\(s\)\{[\s\S]*?\n\}/)?.[0];
assert(position&&position.includes('sentrace-dxf-label-zoom-v1'),'release builder did not install the expected position function');
const move=src.match(/const labelZoom=state\.sourceType==='dxf'\?Math\.max\(1,scale\):1;\s*s\.labelPos=\{x:labelDrag\.origin\.x\+dx\*labelZoom,y:labelDrag\.origin\.y\+dy\*labelZoom\};/)?.[0];
assert(move,'drag must write the inverse 100%-equivalent movement');
assert.match(src,/const original=s\.labelPos&&Number\.isFinite\(s\.labelPos\.x\)&&Number\.isFinite\(s\.labelPos\.y\)/);

const ctx={Math,Number,state:{sourceType:'dxf'},currentView:'editor',scale:1,
  shapeAnchorPoint:s=>({x:s.x,y:s.y})};
vm.createContext(ctx);vm.runInContext(position,ctx);
const base={id:'A',x:100,y:100,labelPos:{x:150,y:140},photos:[{id:'photo'}],memo:'kept'};
const old=JSON.stringify(base);
const p=()=>ctx.getLabelPos(base);
function check(x,y,z,label){ctx.scale=z;assert(Math.abs(p().x-x)<1e-8,label+' x');assert(Math.abs(p().y-y)<1e-8,label+' y');}
check(150,140,1,'100% original');
check(125,120,2,'200% zoom reduces world offset');
check(106.25,105,8,'800% zoom reduces world offset');
const a={x:base.x,y:base.y};
for(const z of [1,2,4,8]){
  ctx.scale=z;
  const q=p();
  assert.equal(Math.round((q.x-a.x)*z*1e6)/1e6,50,'screen x distance independent of zoom');
  assert.equal(Math.round((q.y-a.y)*z*1e6)/1e6,40,'screen y distance independent of zoom');
}
check(150,140,.5,'50% original view preserved');
assert.equal(JSON.stringify(base),old,'zooming never rewrites records');
ctx.state.sourceType='pdf';check(150,140,8,'PDF behavior unchanged');ctx.state.sourceType='dxf';
ctx.currentView='drawings';check(150,140,8,'non-editor unaffected');ctx.currentView='editor';
const absent={x:100,y:100};
assert.equal(ctx.getLabelPos(absent).x,100,'default centered text unaffected');
assert.equal(ctx.getLabelPos({x:100,y:100,labelPos:{x:NaN,y:9}}).x,100,'invalid position guarded');

const drag=vm.runInContext('(s,labelDrag,dx,dy)=>{'+move+' return s.labelPos;}',ctx);
ctx.scale=8;
const before={x:150,y:140};
const shape={x:100,y:100,labelPos:{...before}};
const labelDrag={origin:{...before}};
drag(shape,labelDrag,4,-3); // 32px right, 24px up at 800%.
assert.equal(shape.labelPos.x,182);
assert.equal(shape.labelPos.y,116);
assert.equal((ctx.getLabelPos(shape).x-ctx.getLabelPos(base).x)*ctx.scale,32,'drag follows pointer horizontally at 800%');
assert.equal((ctx.getLabelPos(shape).y-ctx.getLabelPos(base).y)*ctx.scale,-24,'drag follows pointer vertically at 800%');
ctx.scale=1;
assert.equal(ctx.getLabelPos(shape).x,182,'zoom back keeps the new scale-1 position');
assert.equal(ctx.getLabelPos(shape).y,116,'zoom back keeps the new scale-1 position');
// The DXF and PDF rendering pipelines intentionally export at scale=1.
const renderer=fs.readFileSync('sentlog/drawing-export-renderer.js','utf8');
const dxf=fs.readFileSync('sentlog/dxf.js','utf8');
assert(renderer.includes('scale=1;tx=ty=0;applyTransform();render();'));
assert(dxf.includes('try{scale=1;applyTransform();render();return capturePrimitives();}'));
console.log('PASS DXF zoomed damage-name placement: stable 100% positions, no record writes on zoom, pointer-accurate 800% dragging, PDF unchanged, exports at scale 1');
