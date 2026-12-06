'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const d=require(path.join(root,'sentlog/shape-dimensions.js'));

assert.equal(d.manualEdgeM({edgeDimensionsM:{0:.8}},0),.8);
assert.equal(d.manualEdgeM({edgeDimensionsM:{}},0),null);
assert.equal(d.formatLengthM(.8),'0.800 m');

let r=d.rectResizeGeometry({x:10,y:20,w:100,h:50},0,1.5,{width:500,height:500});
assert.deepEqual(r.geometry,{x:10,y:20,w:150,h:50});
r=d.rectResizeGeometry({x:10,y:20,w:100,h:50},1,.5,{width:500,height:500});
assert.deepEqual(r.geometry,{x:10,y:20,w:100,h:25});
assert.equal(d.rectResizeGeometry({x:450,y:20,w:40,h:50},0,2,{width:500,height:500}).error,'outside');

const aligned=(a,b)=>Math.abs(a.x-b.x)<1e-7||Math.abs(a.y-b.y)<1e-7||Math.abs(Math.abs(a.x-b.x)-Math.abs(a.y-b.y))<1e-7;
const rect=[{x:0,y:0},{x:100,y:0},{x:100,y:50},{x:0,y:50}];
r=d.resizePolygonEdge(rect,0,1.5,{width:500,height:500},aligned,null);
assert.ok(!r.error,r);assert.deepEqual(r.points,[{x:0,y:0},{x:150,y:0},{x:150,y:50},{x:0,y:50}]);
assert.ok(r.points.every((p,i,a)=>aligned(p,a[(i+1)%a.length])));
r=d.resizePolygonEdge(rect,3,2,{width:500,height:500},aligned,null);
assert.ok(!r.error,r);assert.equal(Math.hypot(r.points[0].x-r.points[3].x,r.points[0].y-r.points[3].y),100);
assert.ok(r.points.every((p,i,a)=>aligned(p,a[(i+1)%a.length])));

const source=fs.readFileSync(path.join(root,'sentlog/shape-dimensions.js'),'utf8');
for(const marker of ['edgeDimensionsM','縮尺未設定：寸法値だけを記録','applyScaledPolygon','applyScaledRect','shapeDimensionHitId'])
 assert.ok(source.includes(marker),marker);
const sync=fs.readFileSync(path.join(root,'sentlog/sync-view.js'),'utf8');
assert.match(sync,/SentlogShapeDimensions\?\.isEditing/);
const index=fs.readFileSync(path.join(root,'sentlog/index.html'),'utf8');
assert.match(index,/shape-dimensions\.js\?v=175/);assert.match(index,/phone-runtime\.js\?v=175/);
const sw=fs.readFileSync(path.join(root,'sentlog/sw.js'),'utf8');assert.match(sw,/sentlog-pwa-v186/);
console.log('PASS editable shape dimensions: unscaled stored values, rect resizing, closed polygon chain resizing, sync/cache integration');

// Exercise the real completed-shape editor with synthetic records only.

function checkZoomIndependentDimensions(source){
  function exercise(kind,zoom,withScale=true){
    const record=kind==='rect'
      ?{id:'shape',kind,page:1,x:100,y:100,w:100,h:80,edgeDimensionsM:{1:8},photos:['photo-1']}
      :{id:'shape',kind,page:1,points:[{x:100,y:100},{x:200,y:100},{x:200,y:180},{x:100,y:180}],edgeDimensionsM:{1:8},photos:['photo-1']};
    const state={width:1000,height:700,currentPage:1,shapes:[record]};
    let form=null,writes=0,history=0;
    function el(tag){
      return {tag,children:[],style:{},dataset:{},value:'',textContent:'',
        append(...items){this.children.push(...items);},appendChild(item){this.children.push(item);},
        setAttribute(){},addEventListener(){},focus(){},select(){},remove(){if(form===this)form=null;}};
    }
    const document={body:{appendChild(node){form=node;}},createElement:el,addEventListener(){}};
    const window={document,addEventListener(){},visualViewport:{width:390,height:700}};
    const args={window,document,state,scale:zoom,selected:'shape',currentView:'list',
      $:()=>el('svg'),render(){},currentShapes:()=>[],
      getPaperMm:()=>({w:1000,h:700}),pageScaleDenom:()=>withScale?100:null,
      lineLengthMm:pts=>Math.hypot(pts[1].x-pts[0].x,pts[1].y-pts[0].y)*100,
      polygonAreaMm2:()=>0,polygonAligned:(a,b)=>Math.abs(a.x-b.x)<1e-7||Math.abs(a.y-b.y)<1e-7,
      polygonSegmentsCross:()=>false,
      pushHistory(){history++;},persist(){writes++;},selectShape(){},innerWidth:390,innerHeight:700};
    new Function(...Object.keys(args),source)(...Object.values(args));
    const api=window.SentlogShapeDimensions;
    function submit(index,value){
      api.openEdgeEditor(record.id,index);
      if(!form)throw Error('Editor did not open');
      form.children.find(x=>x.tag==='input').value=String(value);
      form.onsubmit({preventDefault(){}});
      return form?form.children.find(x=>x.tag==='div'&&x.style.cssText.includes('min-height:15px')).textContent:null;
    }
    const before=JSON.stringify(record);
    for(const invalid of [0,-1,10001,NaN]){
      if(!submit(0,invalid)||JSON.stringify(record)!==before||writes!==0||history!==0)
        throw Error('Invalid length must not mutate or persist');
    }
    if(withScale){
      if(!submit(0,1000)||JSON.stringify(record)!==before||writes!==0||history!==0)
        throw Error('Out-of-bounds length must not mutate or persist');
    }
    for(const [index,target] of [[0,.2],[1,.001]]){
      const msg=submit(index,target);
      if(msg!==null)throw Error(kind+' zoom '+zoom+' valid length rejected: '+msg);
      if(record.edgeDimensionsM[index]!==target)throw Error('Manual dimension was not preserved');
      if(withScale&&Math.abs(api.measuredEdgeM(record,index)-target)>1e-8)
        throw Error('Geometry does not match the entered physical dimension');
      if(record.id!=='shape'||JSON.stringify(record.photos)!=='["photo-1"]')
        throw Error('Unrelated identity or photo metadata changed');
    }
    if(writes!==2||history!==2)throw Error('Expected exactly one persist and undo snapshot per successful edit');
    if(!withScale){
      const snapshot=JSON.parse(before);
      if(kind==='rect'&&['x','y','w','h'].some(k=>record[k]!==snapshot[k]))throw Error('Unscaled rectangle moved');
      if(kind==='polygon'&&JSON.stringify(record.points)!==JSON.stringify(snapshot.points))throw Error('Unscaled polygon moved');
    }
    return JSON.stringify(record);
  }
  for(const kind of ['rect','polygon']){
    const low=exercise(kind,.1);
    const high=exercise(kind,10);
    if(low!==high)throw Error('Geometry depends on screen zoom: '+kind);
    exercise(kind,.1,false);
  }
}

checkZoomIndependentDimensions(source);
console.log('PASS zoom-independent completed-shape dimension editing');
