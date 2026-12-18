'use strict';
// Exercise the real label-settings module: press on A's visible text even when
// the later transparent rectangle for B captures the browser event.
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync('sentlog/label-settings.js','utf8');
assert.doesNotThrow(()=>new vm.Script(source));
const fakeElement=(tag='div')=>{
  const handlers=new Map(),attrs={x:'0',y:'0',width:'10',height:'10'};
  return {
    tag,dataset:{},style:{},children:[],textContent:'',
    setAttribute(k,v){attrs[k]=String(v)},getAttribute:k=>attrs[k],
    append(...elements){this.children.push(...elements)},appendChild(e){this.children.push(e)},
    before(){},classList:{toggle(){},contains(){return false}},
    addEventListener(type,fn,options){const list=handlers.get(type)||[];list.push({fn,options});handlers.set(type,list)},
    emit(type,e){for(const item of handlers.get(type)||[])if(!e.immediateStopped)item.fn(e)},
    get listeners(){return handlers},
    closest(selector){return selector==='[data-label-target]'&&this.dataset.labelTarget==='true'?this:null}
  };
};
function setup(){
  const stage=fakeElement('div'),sidebar=fakeElement('section'),marker=fakeElement('label'),svg=fakeElement('svg');
  const labels=[],shapes=[
    {id:'A',kind:'line',page:1,autoLabel:'ひび割れ-1',labelPos:{x:130,y:50},photos:[{id:'photo-A'}],memo:'A記録'},
    {id:'B',kind:'line',page:1,autoLabel:'ひび割れ-2',labelPos:{x:165,y:70},photos:[{id:'photo-B'}],memo:'B記録'},
    {id:'old',kind:'line',page:2,autoLabel:'別ページ',labelPos:{x:140,y:50},photos:[]}
  ];
  let renderCount=0,saveCount=0;
  const rects=new Map([
    ['A',{left:105,top:45,right:160,bottom:59}],
    ['B',{left:136,top:64,right:192,bottom:79}],
    ['old',{left:80,top:42,right:170,bottom:65}]
  ]);
  const texts=shapes.map(s=>({dataset:{damageLabelId:s.id,damageLabelRole:'name'},getBoundingClientRect:()=>rects.get(s.id)}));
  svg.querySelectorAll=(selector)=>selector.startsWith('text[data-damage-label-id]')?texts:[];
  const hits={};
  const c={
    Math,Number,Object,Date,Array,Map,JSON,console,window:null,
    document:{
      getElementById:id=>({stageWrap:stage,sidebar,sentlogLabelSize:null,leaderMarkerSelect:{parentElement:marker}}[id]||null),
      createElement:fakeElement
    },
    navigator:{maxTouchPoints:1},matchMedia:()=>({matches:false}),
    state:{shapes,labelSize:'normal',currentPage:1},
    selected:null,labelDrag:null,panStart:null,tx:0,ty:0,tool:'pan',currentView:'editor',activeDrawingId:'drawing-1',scale:1,gestureLock:false,activeTouches:new Map(),
    svg,
    autoLabelFor:s=>s.autoLabel||s.no||'',
    labelFontSize:()=>18,
    bindLabelTarget:(hit,id)=>{hit.dataset.id=id;hit.addEventListener('pointerdown',event=>{
      if(c.tool!=='pan')return;
      event.preventDefault();event.stopPropagation();
      c.selectShape(id);const s=c.state.shapes.find(x=>x.id===id);
      c.labelDrag={id,pointerId:event.pointerId,start:c.point(event),origin:c.getLabelPos(s),moved:false,historyPushed:false};
      stage.setPointerCapture(event.pointerId);
    });},
    render:()=>{renderCount++;},
    selectShape:id=>{c.selected=id;c.render();},
    getLabelPos:s=>({...s.labelPos}),
    point:e=>({x:e.clientX/c.scale,y:e.clientY/c.scale}),
    persist:()=>{saveCount++;},showError:()=>{}
  };
  c.window=c;
  stage.setPointerCapture=id=>{stage.captured=id};
  vm.createContext(c);vm.runInContext(source,c);
  for(const id of ['A','B']){hits[id]=fakeElement('rect');hits[id].setAttribute('x',50);hits[id].setAttribute('y',20);c.bindLabelTarget(hits[id],id);}
  function event(x,y,target,kind='touch'){
    return {
      clientX:x,clientY:y,pointerId:42,pointerType:kind,button:0,target,defaultPrevented:false,
      immediateStopped:false,preventDefault(){this.defaultPrevented=true},
      stopPropagation(){this.stopped=true},stopImmediatePropagation(){this.immediateStopped=true}
    };
  }
  function press(id,x,y,kind='touch'){
    const hit=hits[id],e=event(x,y,hit,kind);
    stage.emit('pointerdown',e); // stage capture before target's own listener
    if(!e.immediateStopped)hit.emit('pointerdown',e);
    return e;
  }
  return {c,stage,hits,rects,texts,press,event,get saved(){return saveCount},get renders(){return renderCount}};
}
{
  const t=setup(),before=JSON.stringify(t.c.state.shapes);
  const e=t.press('B',140,52);
  assert(e.immediateStopped,'B hit intercepted when finger is actually over A');
  assert.equal(t.c.selected,'A');
  assert.equal(t.c.labelDrag.id,'A');
  assert.equal(t.stage.captured,42,'real pointer is captured by the drawing viewport');
  assert.equal(t.saved,0,'selection alone never saves or modifies records');
  assert.equal(JSON.stringify(t.c.state.shapes),before,'all stored geometry/photos/comments unchanged');
}
{
  const t=setup(),e=t.press('A',155,73);
  assert(e.immediateStopped,'A hit redirected when finger is actually over B');
  assert.equal(t.c.selected,'B');assert.equal(t.c.labelDrag.id,'B');
}
{
  const t=setup(),e=t.press('A',140,50);
  assert.equal(e.immediateStopped,false,'already correct A remains on original input path');
  assert.equal(t.c.selected,'A');assert.equal(t.c.labelDrag.id,'A');
}
{
  const t=setup();
  t.press('B',152,59,'pen');
  assert.equal(t.c.selected,'A','pen at label edge uses visual proximity');
  t.c.labelDrag=null;
  // Zoomed way out, still choose the visible glyph, not the 44px target.
  t.c.scale=.25;
  t.rects.set('A',{left:40,top:38,right:65,bottom:46});
  t.rects.set('B',{left:50,top:61,right:76,bottom:69});
  t.press('B',54,41,'touch');
  assert.equal(t.c.selected,'A','zoom-out selection is screen-pixel based');
}
{
  const t=setup();
  t.press('B',250,200);assert.equal(t.c.selected,null,'outside visible text must not select hidden padding');
  assert.equal(t.c.panStart.x,250,'blank padded area starts regular canvas pan');
  t.c.tool='rect';t.c.labelDrag=null;t.c.selected=null;t.press('A',145,50);
  assert.equal(t.c.selected,null,'drawing tool does not activate label movement');
  t.c.tool='pan';
  t.c.gestureLock=true;t.c.selected=null;t.c.labelDrag=null;t.press('B',145,50);
  assert.notEqual(t.c.selected,'A','pinch guard prevents proximity redirect');
}
{
  const t=setup();const e=t.event(143,51,t.hits.B,'mouse');
  e.button=2;t.stage.emit('pointerdown',e);
  assert.equal(t.c.selected,null,'right-click must not start movement');
}
{
  const t=setup();t.c.state.currentPage=2;t.press('B',135,51);
  assert.notEqual(t.c.selected,'A','off-page label cannot be selected');
}
{
  const t=setup(),blocked=fakeElement('rect');
  blocked.closest=s=>s.includes('data-memo-id')?blocked:null;
  const e=t.event(141,52,blocked,'touch');
  t.stage.emit('pointerdown',e);
  assert.equal(t.c.selected,null,'memo and dimension targets retain their own editing interaction');
}
{
  const t=setup();
  // Text width is not allowed to alter the original >=44px finger grab region.
  assert(Number(t.hits.A.getAttribute('width'))>=44);
  assert(Number(t.hits.A.getAttribute('height'))>=44);
}
{
  const t=setup();
  // When a transparent B hit overlaps visible A at high zoom, the routed
  // drag must use A's saved baseline, not the screen-adjusted A position.
  t.c.scale=8;
  t.c.getLabelPos=s=>({x:s.labelPos.x/8,y:s.labelPos.y/8});
  const e=t.press('B',140,52);
  assert(e.immediateStopped);
  assert.equal(t.c.labelDrag.id,'A');
  assert.equal(t.c.labelDrag.origin.x,130);
  assert.equal(t.c.labelDrag.origin.y,50);
}
{
  const t=setup();
  // The invisible edge of B's 44px touch rectangle is not B's name.
  // A press in that region must pan rather than select B (or save anything).
  const before=JSON.stringify(t.c.state.shapes);
  const e=t.press('B',180,52,'mouse');
  assert.equal(e.immediateStopped,true,'padded edge is swallowed before B can select');
  assert.equal(t.c.selected,null,'not selecting a neighbour outside visible text');
  assert.equal(t.c.labelDrag,null,'no false label drag');
  assert.equal(t.c.panStart.x,180,'normal canvas panning starts instead');
  assert.equal(t.c.panStart.y,52);
  assert.equal(JSON.stringify(t.c.state.shapes),before,'no modification of stored annotations');
  assert.equal(t.saved,0,'padding press must not persist');
}
{
  const t=setup();
  // On a touch-capable Windows PC, mouse input must still have a narrow glyph
  // tolerance, independently of maxTouchPoints and the 44px touch rectangle.
  const e=t.press('B',180,52,'touch');
  assert.equal(e.immediateStopped,true);
  assert.equal(t.c.selected,null);
  assert.equal(t.c.panStart.x,180);
}
{
  const t=setup();
  // A visible label inside its own glyph bounds wins even when the other
  // label has an enlarged transparent drag area above it.
  t.rects.set('A',{left:130,top:43,right:160,bottom:60});
  t.rects.set('B',{left:135,top:59,right:190,bottom:81});
  t.press('B',145,51,'touch');
  assert.equal(t.c.selected,'A');
}
console.log('PASS precise damage label selection: A/B overlap, pen/touch/mouse, zoom, same hit, off-page, tool/pinch guards, memo isolation, unchanged records and >=44px grabs');
