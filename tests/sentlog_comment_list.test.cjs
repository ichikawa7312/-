'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const Collaboration=require('../sentlog/record-collaboration.js');

const html=fs.readFileSync('sentlog/comment-list.html','utf8');
const app=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert(app,'comment-list.html must contain its self-contained export script');
assert(html.includes('connect-src &#39;none&#39;')||html.includes("connect-src 'none'"),'export page must not contact the cloud');

const copy=value=>JSON.parse(JSON.stringify(value));
const key=key=>'__sentlog_record__:'+key;
function harness(data){
 const storage=new Map(Object.entries(data).map(([name,value])=>[key(name),JSON.stringify(value)]));
 const elements={};
 const downloaded=[],calls=[];
 function element(tag,id){
  return {tag,id,value:'',disabled:false,textContent:'',href:'',download:'',options:[],
   append(child){this.options.push(child);if(this.tag==='select'&&this.options.length===1)this.value=child.value;},
   replaceChildren(){this.options=[];this.value='';},
   click(){if(tag==='a')downloaded.push({name:this.download,blob:blobs.get(this.href)});},
   remove(){}};
 }
 for(const id of ['load','export','project','status','result'])elements[id]=element(id==='project'?'select':'div',id);
 const blobs=new Map();let nextUrl=0;
 const db={
  objectStoreNames:{contains:name=>name==='files'},
  transaction(name,mode){
   assert.equal(name,'files');assert.equal(mode,'readonly','export must never write IndexedDB');
   calls.push(mode);
   return {objectStore(store){assert.equal(store,'files');return {
    get(k){
     const request={};
     queueMicrotask(()=>{request.result=storage.get(k);request.onsuccess?.()});
     return request;
    }
   }}};
  },
  close(){}
 };
 const indexedDB={open(name){
  assert.equal(name,'surveyFieldNoteDB');
  const request={};
  queueMicrotask(()=>{request.result=db;request.onsuccess?.()});
  return request;
 }};
 const document={
  getElementById:id=>elements[id],
  createElement:tag=>element(tag),
  body:{append(){}}
 };
 const URL={
  createObjectURL(blob){const url='blob:test-'+(++nextUrl);blobs.set(url,blob);return url;},
  revokeObjectURL(){}
 };
 const context={document,indexedDB,URL,Blob,setTimeout:()=>{},window:{SentlogRecordCollaboration:Collaboration},console,Date};
 vm.runInNewContext(app,context,{filename:'comment-list.html'});
 return {elements,storage,downloaded,calls};
}
const project=(id,name,drawings)=>({id,name,drawings:drawings.map(([id,name])=>({id,name}))});
const base=Collaboration.upgrade({id:'sh-conflict',name:'ひび割れ',memo:'修正前',photos:[]});
const row=Collaboration.view(base).comments[0],commentId=row.id,headIds=row.headIds;
const a=Collaboration.editComment(base,commentId,'A端末の調査結果',{expectedHeads:headIds,actor:{deviceId:'a',deviceName:'A'},at:10,revisionId:'revision-a'});
const b=Collaboration.editComment(base,commentId,'B端末の調査結果',{expectedHeads:headIds,actor:{deviceId:'b',deviceName:'B'},at:11,revisionId:'revision-b'});
const merged=Collaboration.mergeRecords(a,b,{base});
assert(merged.ok,merged.reason);
const fixture={
 surveyFieldNoteWorkspaceV1:{projects:[project('p1','川沿い橋',[['d1','一般図'],['dMissing','断面図']]),project('p2','別案件',[['d2','詳細図']])]},
 'surveyFieldNoteDrawingV1:d1':{shapes:[
  {id:'sh1',globalNo:1,name:'浮き',memo:'=SUM(1,2)'},
  {id:'sh2',recordNo:2,name:'漏水',memo:'打音 "低音"\n要経過観察'},
  merged.record,
  {id:'no-comment',name:'異常なし',memo:''}
 ]},
 'surveyFieldNoteDrawingV1:d2':{shapes:[{id:'other',name:'別案件の損傷',memo:'別案件限定のコメント'}]}
};
const initial=copy(fixture);
(async()=>{
 const h=harness(fixture);
 await h.elements.load.onclick();
 assert.equal(h.elements.project.options.length,2,'two projects should be offered');
 assert.equal(h.elements.project.value,'p1');
 await h.elements.export.onclick();
 assert.equal(h.downloaded.length,0,'missing drawing must block incomplete CSV');
 assert.match(h.elements.status.textContent,/出力を停止/);
 assert.match(h.elements.result.textContent,/断面図/);
 h.storage.set(key('surveyFieldNoteDrawingV1:dMissing'),JSON.stringify({shapes:[]}));
 await h.elements.export.onclick();
 assert.equal(h.downloaded.length,1);
 const bytes=Buffer.from(await h.downloaded[0].blob.arrayBuffer());
 const csv=bytes.toString('utf8');
 assert.deepEqual([...bytes.subarray(0,3)],[0xEF,0xBB,0xBF],'UTF-8 BOM must be present in the actual downloaded bytes');
 assert(csv.startsWith('\uFEFF"案件名","図面名"'),'Excel column headings must be CSV quoted');
 assert(csv.includes('"川沿い橋","一般図"'));
 assert(csv.includes('"'+"'"+'=SUM(1,2)"'),'spreadsheet formula injection must be escaped');
 assert(csv.includes('打音 ""低音""\n要経過観察'),'quotes and line breaks must be preserved');
 assert(csv.includes('A端末の調査結果')&&csv.includes('B端末の調査結果'),'all live competing comments must be preserved');
 assert(csv.includes('コメントの競合あり'),'conflicts must be explicitly flagged');
 assert(!csv.includes('別案件限定のコメント'),'selected project must not mix other projects');
 assert(!csv.includes('no-comment'),'records without comments should not appear');
 assert.match(h.elements.result.textContent,/要確認：1件/);
 h.elements.project.value='p2';
 await h.elements.export.onclick();
 assert.equal(h.downloaded.length,2);
 const csv2=await h.downloaded[1].blob.text();
 assert(csv2.includes('別案件限定のコメント'));
 assert(!csv2.includes('A端末の調査結果'));
 assert(h.calls.length>0&&h.calls.every(x=>x==='readonly'),'all database transactions must be read-only');
 assert.deepEqual(fixture,initial,'export must not modify the input records');

 const empty=harness({surveyFieldNoteWorkspaceV1:{projects:[]}});
 await empty.elements.load.onclick();
 assert.equal(empty.elements.export.disabled,true,'no projects should not enable export');
 console.log('PASS Sentlog comment CSV: project isolation, read-only access, missing-drawing safety, Unicode/CSV, conflicting revisions');
})().catch(error=>{console.error(error);process.exitCode=1});
