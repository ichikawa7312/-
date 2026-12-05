'use strict';
const assert=require('node:assert/strict'),M=require('../sentlog/sync-merge.js');
const clone=x=>JSON.parse(JSON.stringify(x));
const shape=(id,memo='')=>({id,type:'ひび割れ',kind:'polyline',points:[{x:1,y:2},{x:5,y:6}],no:'手入力-'+id,memo,photos:[]});
const make=(shapes,updatedAt=1)=>{const meta={id:'d',name:'正面図',sourceType:null,fileName:'',updatedAt};return {project:{id:'p',name:'試験',updatedAt,drawings:[meta]},drawings:[{meta:clone(meta),state:{sourceType:null,fileName:'',shapes:clone(shapes),pageSettings:{},pageRotations:{},width:100,currentPage:1}}]};};
const base=make([shape('common')]),local=make([shape('common'),shape('ipad')],2),remote=make([shape('common'),shape('phone')],3);
const before=JSON.stringify([base,local,remote]);
let r=M.merge(local,remote,{preserve:true,now:4});
assert(r.ok);assert.deepEqual(r.payload.drawings[0].state.shapes.map(s=>s.id),['common','phone','ipad']);
assert.deepEqual(r.payload.drawings[0].state.shapes.map(s=>s.no),['手入力-common','手入力-phone','手入力-ipad']);
assert.deepEqual(r.payload.drawings[0].state.shapes.map(s=>s.typeNo),[1,2,3]);
assert.equal(JSON.stringify([base,local,remote]),before,'inputs must remain unchanged');
assert(!M.merge(local,remote).ok,'no common ancestor must never silently infer deletions');
assert(M.merge(local,remote,{base}).ok,'independent new records merge with an ancestor');
r=M.merge(local,r.payload,{preserve:true});assert(r.ok);assert.equal(r.payload.drawings[0].state.shapes.length,3,'retry/other-device merge does not duplicate records');

const edited=clone(base);edited.drawings[0].state.shapes[0].memo='更新';
r=M.merge(edited,remote,{base});assert(r.ok);assert.equal(r.payload.drawings[0].state.shapes[0].memo,'更新');
const deleted=make([]);
r=M.merge(deleted,remote,{base});assert(r.ok);assert.deepEqual(r.payload.drawings[0].state.shapes.map(s=>s.id),['phone']);
assert(!M.merge(deleted,edited,{base}).ok,'delete/edit conflict must stop');
r=M.merge(deleted,edited,{preserve:true});assert(r.ok);assert.equal(r.payload.drawings[0].state.shapes[0].memo,'更新','explicit preserve retains one-sided records');
const otherEdit=clone(edited);otherEdit.drawings[0].state.shapes[0].memo='異なる更新';
assert(!M.merge(edited,otherEdit,{base}).ok);assert(!M.merge(edited,otherEdit,{preserve:true}).ok,'no latest-timestamp winner for same field');
const geometry=clone(base);geometry.drawings[0].state.shapes[0].points[0].x=99;
// Never invent a combined version of the same annotation, even for different fields.
assert(!M.merge(geometry,edited,{base}).ok);
const otherGeometry=clone(base);otherGeometry.drawings[0].state.shapes[0].points[1].y=99;
assert(!M.merge(geometry,otherGeometry,{base}).ok);

const pa=clone(base),pb=clone(base);pa.drawings[0].state.shapes[0].photos=[{id:'a',name:'a.jpg'}];pb.drawings[0].state.shapes[0].photos=[{id:'b',name:'b.jpg'}];
r=M.merge(pa,pb,{preserve:true});assert(r.ok);assert.deepEqual(r.payload.drawings[0].state.shapes[0].photos.map(p=>p.id),['b','a']);
pb.drawings[0].state.shapes[0].photos=[{id:'a',name:'different.jpg'}];assert(!M.merge(pa,pb,{preserve:true}).ok,'different metadata for the same photo is not ignored');
const photoBase=clone(pa),photoDeleted=clone(base),photoAdded=clone(pa);photoAdded.drawings[0].state.shapes[0].photos.push({id:'b',name:'b.jpg'});
r=M.merge(photoDeleted,photoAdded,{base:photoBase});assert(r.ok);assert.deepEqual(r.payload.drawings[0].state.shapes[0].photos.map(p=>p.id),['b']);

// A shared survey point may receive its comment on iPad and its photo later on
// iPhone. The newer photo edit must not turn a stale empty memo into a deletion.
{
  const started=Date.parse('2026-11-18T04:00:00Z');
  const photo={id:'iphone-survey-photo',name:'近接.jpg',createdAt:started+2000};
  const survey=(memo,photos=[])=>({
    id:'shared-survey',page:1,kind:'field-record',recordKind:'field-record',recordType:'survey',
    type:'調査',recordNo:1,displayKind:'point',point:{x:100,y:120},
    points:[{x:100,y:120},{x:100,y:120}],surveyItems:['外観目視'],memo,photos
  });
  const emptyBase=make([survey('')],started);
  const ipadComment=make([survey('iPadで記入した調査コメント')],started+1000);
  const iphonePhoto=make([survey('',[photo])],started+2000);
  const before=JSON.stringify([emptyBase,ipadComment,iphonePhoto]);
  for(const [localSide,remoteSide] of [[ipadComment,iphonePhoto],[iphonePhoto,ipadComment]]){
    const result=M.merge(localSide,remoteSide,{base:emptyBase});
    assert(result.ok,'same-point comment and photo edits merge in either device order');
    const record=result.payload.drawings[0].state.shapes[0];
    assert.equal(record.memo,'iPadで記入した調査コメント','later photography does not clear the independently added comment');
    assert.deepEqual(record.photos,[photo]);
    assert.equal(record.id,'shared-survey');
    assert.deepEqual(record.point,{x:100,y:120});
  }
  assert.equal(JSON.stringify([emptyBase,ipadComment,iphonePhoto]),before,'comment/photo merging never mutates its snapshots');

  const savedBase=make([survey('同期済みのコメント')],started);
  const photoOnly=make([survey('同期済みのコメント',[photo])],started+2000);
  for(const [localSide,remoteSide] of [[savedBase,photoOnly],[photoOnly,savedBase]]){
    const result=M.merge(localSide,remoteSide,{base:savedBase});
    assert(result.ok);
    assert.equal(result.payload.drawings[0].state.shapes[0].memo,'同期済みのコメント','photo-only updates retain an existing saved comment');
    assert.deepEqual(result.payload.drawings[0].state.shapes[0].photos,[photo]);
  }

  const editedComment=make([survey('iPadで追記した新しいコメント')],started+1000);
  const clearedComment=make([survey('')],started+1000);
  for(const textEdit of [editedComment,clearedComment]){
    for(const [localSide,remoteSide] of [[textEdit,photoOnly],[photoOnly,textEdit]]){
      const result=M.merge(localSide,remoteSide,{base:savedBase});
      assert(result.ok,'an explicit comment change and a photo remain independent');
      assert.equal(result.payload.drawings[0].state.shapes[0].memo,textEdit.drawings[0].state.shapes[0].memo,
        'intentional edits, including clearing a saved comment, are not undone by later photography');
      assert.deepEqual(result.payload.drawings[0].state.shapes[0].photos,[photo]);
    }
  }
  const divergentComment=make([survey('iPhoneで別の説明に変更',[photo])],started+3000);
  assert(!M.merge(editedComment,divergentComment,{base:savedBase}).ok,'genuine competing comments still require review');
  console.log('PASS survey comment/photo merge: later iPhone photo, either device order, saved text, intentional clearing and real conflicts');
}

const scaled=clone(local);scaled.drawings[0].state.pageSettings={'1':{scaleDenom:100}};
assert(!M.merge(scaled,remote,{preserve:true}).ok,'unknown coordinate-frame changes require review');
assert(!M.merge(scaled,remote,{base}).ok,'a coordinate-frame change cannot reinterpret peer annotations');
const rotated=clone(local);rotated.drawings[0].state.pageRotations={'1':90};assert(!M.merge(rotated,remote,{preserve:true}).ok);
const view=clone(local);view.drawings[0].state.currentPage=5;view.drawings[0].state.width=2000;view.drawings[0].state.typeCounters={x:9};assert(M.merge(view,remote,{preserve:true}).ok);

const d2=make([shape('extra')]);d2.project.drawings[0].id='d2';d2.drawings[0].meta.id='d2';const multi=clone(local);multi.project.drawings.push(d2.project.drawings[0]);multi.drawings.push(d2.drawings[0]);
r=M.merge(multi,remote,{base});assert(r.ok);assert.equal(r.payload.drawings.length,2);
const noDrawings=clone(base);noDrawings.project.drawings=[];noDrawings.drawings=[];
assert(M.merge(noDrawings,base,{base}).ok);assert.equal(M.merge(noDrawings,base,{base}).payload.drawings.length,0);
assert(!M.merge(noDrawings,edited,{base}).ok);
const bad=clone(base);bad.project.id='different';assert(!M.merge(bad,base,{preserve:true}).ok);
const duplicate=clone(base);duplicate.drawings[0].state.shapes.push(shape('common'));assert(!M.merge(duplicate,base,{preserve:true}).ok);
const absent=clone(base);absent.drawings=[];assert(!M.merge(absent,base,{preserve:true}).ok);
const mismatched=clone(base);mismatched.drawings[0].meta.name='不一致';assert(!M.merge(mismatched,base,{preserve:true}).ok);
const nullValue=clone(local);nullValue.project.optional=null;
r=M.merge(nullValue,remote,{preserve:true});assert(r.ok);assert.equal(r.payload.project.optional,null);
const memo=shape('memo');memo.recordKind='drawing-memo';const dimension=shape('dimension');dimension.recordKind='dimension-line';
r=M.merge(make([shape('common'),memo,dimension]),remote,{base});assert(r.ok);assert.equal(r.payload.drawings[0].state.nextGlobalNo,3);assert.equal(r.payload.drawings[0].state.shapes.length,4);
console.log('PASS merge: independent additions, photos, repeat, three-way edits/deletions, conflicting geometry, malformed data, manual labels, immutable inputs');

// The reported seven-page PDF can carry a stale count from before it was opened.
function pdfPack(pack,count){
  const p=clone(pack);Object.assign(p.drawings[0].meta,{sourceType:'pdf',fileName:'16_操作台.pdf',pageCount:count});
  p.project.drawings[0]=clone(p.drawings[0].meta);Object.assign(p.drawings[0].state,{sourceType:'pdf',fileName:'16_操作台.pdf',pageCount:count});return p;
}
const pdfLocal=pdfPack(local,1),pdfRemote=pdfPack(remote,7),pdfBefore=JSON.stringify([pdfLocal,pdfRemote]);
pdfLocal.drawings[0].state.shapes[1].page=7;
assert(!M.merge(pdfLocal,pdfRemote,{preserve:true}).ok,'an unverified count mismatch must still stop');
const verified={preserve:true,verifiedPdfPageCounts:{d:7}};
r=M.merge(pdfLocal,pdfRemote,verified);assert(r.ok);assert.equal(r.payload.project.drawings[0].pageCount,7);assert.equal(r.payload.drawings[0].state.pageCount,7);
assert.equal(r.payload.drawings[0].state.shapes.find(s=>s.id==='ipad').page,7);
assert.equal(pdfLocal.drawings[0].state.pageCount,1);assert.equal(pdfRemote.drawings[0].state.pageCount,7);
const rotatedPdf=clone(pdfLocal);rotatedPdf.drawings[0].state.pageRotations={'1':90};assert(!M.merge(rotatedPdf,pdfRemote,verified).ok);
const scaledPdf=clone(pdfLocal);scaledPdf.drawings[0].state.pageSettings={'1':{scaleDenom:100}};assert(!M.merge(scaledPdf,pdfRemote,verified).ok);
const outside=clone(pdfLocal);outside.drawings[0].state.shapes[1].page=8;assert(!M.merge(outside,pdfRemote,verified).ok);
assert(!M.merge(pdfLocal,pdfRemote,{preserve:true,verifiedPdfPageCounts:{d:0}}).ok);
const pdfBase=pdfPack(base,1);assert(M.merge(pdfLocal,pdfRemote,{base:pdfBase,verifiedPdfPageCounts:{d:7}}).ok);
console.log('PASS verified PDF count: stale 1/7 reconciled, page-7 records retained, genuine rotation/scale and out-of-range pages blocked');


{
 const b=make([shape('label')]),l=clone(b),r=clone(b);
 l.drawings[0].state.shapes[0].labelPos={x:694,y:837,anchor:'middle'};
 r.drawings[0].state.shapes[0].labelPos={x:753,y:1064,anchor:'middle'};
 l.drawings[0].state.shapes[0].labelPosEditedAt=100;
 r.drawings[0].state.shapes[0].labelPosEditedAt=200;
 const before=JSON.stringify([b,l,r]);
 assert(M.onlyDisplayDifferences(l,r));
 for(const options of [{base:b},{}]){
   const result=M.merge(l,r,options);assert(result.ok);
   assert.equal(result.payload.drawings[0].state.shapes[0].labelPos.x,753);
   assert.equal(result.payload.drawings[0].state.shapes[0].labelPosEditedAt,200);
 }
 assert.equal(JSON.stringify([b,l,r]),before,'no input mutation');
 const older=clone(r);older.drawings[0].state.shapes[0].labelPosEditedAt=50;
 const newer=M.merge(l,older,{base:b});assert(newer.ok);
 assert.equal(newer.payload.drawings[0].state.shapes[0].labelPos.x,694);
 const memo=clone(b),position=clone(b);
 memo.drawings[0].state.shapes[0].memo='調査内容の追記';
 position.drawings[0].state.shapes[0].labelPos={x:20,y:40};
 const joined=M.merge(position,memo,{base:b});assert(joined.ok);
 assert.equal(joined.payload.drawings[0].state.shapes[0].labelPos.x,20);
 assert.equal(joined.payload.drawings[0].state.shapes[0].memo,'調査内容の追記');
 assert(!M.onlyDisplayDifferences(position,memo));
 assert(!M.merge(position,memo).ok,'critical text changes require a verified baseline');
 const wrong=clone(l);wrong.drawings[0].state.shapes[0].labelPos={x:'invalid',y:3};
 assert(!M.onlyDisplayDifferences(wrong,r));assert(!M.merge(wrong,r).ok);
 const photos=clone(r);photos.drawings[0].state.shapes[0].photos.push({id:'photo-2',name:'test.jpg'});
 assert(!M.onlyDisplayDifferences(l,photos));assert(!M.merge(l,photos).ok);
 const legacyL=clone(l),legacyR=clone(r);
 delete legacyL.drawings[0].state.shapes[0].labelPosEditedAt;
 delete legacyR.drawings[0].state.shapes[0].labelPosEditedAt;
 legacyL.drawings[0].meta.updatedAt=1000;legacyL.project.drawings[0].updatedAt=1000;
 legacyR.drawings[0].meta.updatedAt=2000;legacyR.project.drawings[0].updatedAt=2000;
 const legacy=M.merge(legacyL,legacyR,{base:b});assert(legacy.ok);
 assert.equal(legacy.payload.drawings[0].state.shapes[0].labelPos.x,753);
 const deletion=clone(r);deletion.drawings[0].state.shapes=[];
 assert(!M.onlyDisplayDifferences(l,deletion));assert(!M.merge(l,deletion).ok);
 console.log('PASS auto labelPos: last edit, legacy, independent memo, important conflicts kept safe');
}

// The manual review button can run after the background workers have
// evicted this project's drawings from the mobile in-memory mirror.
async function checkManualMergeLoading(){
  const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
  const source=fs.readFileSync(path.join(__dirname,'../sentlog/sync-merge-runtime.txt'),'utf8');
  const handler=source.slice(source.indexOf('async function mergeSelectedProject('),source.indexOf('function refreshMergePanel()'));
  for(const scenario of ['cold','review','unreadable','missing','owner-changed','desktop']){
    const cp={id:'remote-id',client_key:'local-id',status:'active'},steps=[];
    const session={user:{id:'user-a'}};let warm=scenario==='desktop';
    const store={lazyStartup:scenario!=='desktop',settled:async()=>{},assertSafe(){},
      async ensureProjectLoaded(id){
        assert.equal(id,cp.client_key);steps.push('load');
        if(scenario==='unreadable')throw Error('unreadable');
        if(scenario==='owner-changed')session.user.id='user-b';
        warm=true;return scenario!=='missing';
      },
      evictProject(id){assert.equal(id,cp.client_key);steps.push('evict');warm=false;}
    };
    const context={window:{SentlogRecords:store,sentlogCloudIdle:async()=>{steps.push('idle');}},session,
      ensureSession:async()=>{},archive:{refresh:async()=>{},canSync:()=>true},enc:encodeURIComponent,
      rest:async url=>url.includes('snapshots')?[{revision:1}]:[cp],refreshMergePanel(){},
      syncNow:async()=>steps.push('sync'),mergeBusy:false,syncConflicts:new Map(),mergeNotice:'',mergeReview:null,
      tryMergeProject:async(project,snapshot,opts)=>{
        steps.push('merge');assert(warm);assert.equal(opts.manual,true);
        if(scenario==='review')return {applied:false,review:{choices:{}},reason:'review'};
        return {applied:true};
      }};
    vm.runInNewContext(handler,context);await context.mergeSelectedProject(cp);
    assert.equal(context.mergeBusy,false);
    const success=scenario==='cold'||scenario==='desktop';
    const expected=['idle',...(scenario==='desktop'?[]:['load']),...(success||scenario==='review'?['merge']:[]),
      ...(scenario==='desktop'?[]:['evict']),...(success?['sync']:[])];
    assert.deepEqual(steps,expected,scenario);
    if(scenario==='review')assert(context.mergeReview);
    if(!success)assert(context.mergeNotice);
  }
  console.log('PASS manual merge loads and releases only its exact mobile project, retains reviews and blocks unsafe writes');
}
checkManualMergeLoading().catch(error=>{console.error(error);process.exitCode=1;});
