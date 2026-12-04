import assert from 'node:assert/strict';
import {makeChanges,applyChanges,getConflicts,resolveConflict} from '../dist/drawing-deltas.js';
const clone=structuredClone;
const start={
  project:'丸子川橋',sourceType:'pdf',fileName:'径間.pdf',pageCount:2,currentPage:1,width:1200,height:800,
  pageSettings:{1:{paperSize:'A1',scaleDenom:50}},pdfPageInfo:{1:{w:1200,h:800}},pageRotations:{},
  shapes:[{id:'crack1',type:'ひび割れ',kind:'polyline',points:[{x:1,y:2},{x:3,y:4}],page:1,
    width:0.25,memo:'以前の記録',photos:[]},{id:'memo2',recordKind:'drawing-memo',text:'東面',points:[{x:2,y:3}],page:2}],
};
function edit(prior,device,change) {const next=clone(prior);change(next);return makeChanges(prior,next,device);}
const shape=s=>s.shapes.find(x=>x.id==='crack1');
const seed=makeChanges(null,start,'初期端末'), base=applyChanges(null,seed);
assert.equal(shape(base).memo,'以前の記録');
const a=edit(base,'iPhone',s=>{shape(s).width=.3;shape(s).memo+='\n撮影者A';shape(s).photos.push({id:'photoA',name:'1.jpg',createdAt:11});s.currentPage=2;});
const b=edit(base,'iPad',s=>{shape(s).member='下フランジ';shape(s).memo+='\n撮影者B';shape(s).photos.push({id:'photoB',name:'2.jpg',createdAt:12});});
const combined=applyChanges(base,[...a,...b,...a]);
assert.equal(shape(combined).width,.3);assert.equal(shape(combined).member,'下フランジ');
assert.equal(shape(combined).memo.split('以前の記録').length,2);
assert.match(shape(combined).memo,/撮影者A/);assert.match(shape(combined).memo,/撮影者B/);
assert.deepEqual(shape(combined).photos.map(p=>p.id).sort(),['photoA','photoB']);
assert.equal(getConflicts(combined).length,0);
assert.deepEqual(applyChanges(base,[...b,...a]),combined);
assert.deepEqual(applyChanges(combined,a),combined);
assert.equal(makeChanges(combined,clone(combined),'iPad').length,0);
const c=edit(base,'iPad2',s=>shape(s).width=.45);
const conflict=applyChanges(combined,c);
const [choice]=getConflicts(conflict);assert.deepEqual(choice.path,['shape','crack1','field','width']);
assert.deepEqual(choice.candidates.map(x=>x.device).sort(),['iPad2','iPhone']);
const pick=choice.candidates.find(x=>x.value===.45);
const resolved=resolveConflict(conflict,choice,pick.id,'PC');
const final=applyChanges(conflict,resolved);
assert.equal(getConflicts(final).length,0);assert.equal(shape(final).width,.45);
assert.throws(()=>resolveConflict(final,choice,pick.id,'PC'),/別の変更/);
const del=edit(base,'iPhone',s=>s.shapes.splice(0,1));
const deleted=applyChanges(base,del);assert.equal(shape(deleted),undefined);
const rescue=applyChanges(deleted,b);assert(shape(rescue));assert.match(shape(rescue).memo,/撮影者B/);
const pending=getConflicts(rescue).find(c=>c.path.at(-1)==='present');assert(pending);
const keep=pending.candidates.find(c=>c.value===true);
const kept=applyChanges(rescue,resolveConflict(rescue,pending,keep.id,'PC'));assert(shape(kept));assert.equal(getConflicts(kept).length,0);
const pa=edit(base,'A',s=>s.pageSettings[1].scaleDenom=75),pb=edit(base,'B',s=>s.pageSettings[1].paperSize='A2');
assert.deepEqual(applyChanges(base,[...pa,...pb]).pageSettings[1],{paperSize:'A2',scaleDenom:75});
const newNote=edit(base,'A',s=>s.shapes.splice(1,0,{id:'note3',recordKind:'drawing-memo',points:[{x:1,y:1}],text:'A'}));
assert.deepEqual(applyChanges(base,newNote).shapes.map(s=>s.id),['crack1','note3','memo2']);
const reversed=edit(base,'A',s=>s.shapes.reverse());assert.deepEqual(applyChanges(base,reversed).shapes.map(s=>s.id),['memo2','crack1']);
const tmp=clone(final);
tmp.currentPage=2;tmp.nextGlobalNo=110;shape(tmp).globalNo=101;shape(tmp).photos[0].data='data:image/jpeg;base64,fake';tmp.zoom=4;
assert.deepEqual(makeChanges(final,tmp,'misc'),[]);
const edits=edit(final,'phone',s=>shape(s).width=0.55);
const mid=applyChanges(final,edits);const edits2=edit(mid,'phone',s=>shape(s).width=.6);
const tailFirst=applyChanges(applyChanges(final,edits2),edits);
assert.deepEqual(tailFirst,applyChanges(mid,edits2));
assert.equal(shape(tailFirst).width,.6);
const pageOne=edit(base,'PC',s=>s.pageRotations['1']=90),pageTwo=edit(base,'iPad',s=>s.pageRotations['2']=180);
assert.deepEqual(applyChanges(base,[...pageOne,...pageTwo]).pageRotations,{1:90,2:180});
// Deleting the final comment, reopening and retrying must not resurrect a concatenation.
const clear=edit(combined,'PC',s=>shape(s).memo='');const clean=applyChanges(combined,clear);
assert.equal(shape(clean).memo,'');assert.equal(shape(applyChanges(clean,[])).memo,'');
console.log('PASS: concurrent additions, photo linkage, scalar/delete conflict + resolution, shape order, page settings, retries, out-of-order and sanitized payloads');
const renderChange=clone(final);renderChange.currentPage=2;renderChange.width=800;renderChange.height=1200;
assert.deepEqual(makeChanges(final,renderChange,'iPad'),[]);
const hidden=edit(final,'iPad',s=>s.pageStates={2:{hidden:true}});assert.equal(applyChanges(final,hidden).pageStates[2].hidden,true);
const other=applyChanges(null,makeChanges(null,{...start,fileName:'another.pdf'},'iPad'));
let docA=final,docB=other;const actors=new Set();
for(let i=0;i<8;i++) {
  const aa=edit(docA,'iPad',s=>shape(s).member='東'+i), bb=edit(docB,'iPad',s=>shape(s).member='西'+i);
  actors.add(aa[0].actor);actors.add(bb[0].actor);
  docA=applyChanges(docA,aa);docB=applyChanges(docB,bb);
}
assert.equal(actors.size,2);
console.log('PASS: toggling sheets reuses writer streams; visible-page changes remain local and page visibility syncs');
