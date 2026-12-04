import assert from 'node:assert/strict';
import { archiveAll, saveVerified } from '../dist/pc-archive.js';
import { digestFile } from '../dist/storage.js';

class FileEntry {
  kind='file';
  constructor(name){ this.name=name;this.content=new Blob();this.modified=1; }
  async getFile(){ return Object.assign(this.content.slice(),{lastModified:this.modified}); }
  async createWritable(){
    let next=new Blob();
    return {
      write:async blob=>{ next=blob; },
      close:async()=>{ if (this.failClose) throw Error('simulated full disk'); this.content=next;this.modified++; },
      abort:async()=>{}
    };
  }
}
class Directory {
  kind='directory';children=new Map();
  async getFileHandle(name,{create=false}={}) {return this.get(name,create,'file',()=>new FileEntry(name));}
  async getDirectoryHandle(name,{create=false}={}) {return this.get(name,create,'directory',()=>new Directory());}
  get(name,create,kind,make) {
    let handle=this.children.get(name);
    if (!handle && create) {handle=make();this.children.set(name,handle);}
    if (!handle) throw new DOMException('missing','NotFoundError');
    if (kind!==handle.kind) throw new DOMException('wrong type','TypeMismatchError');
    return handle;
  }
  async *entries(){ yield* this.children; }
  flatten(prefix=''){
    const result=[];
    for(const [name,value] of this.children) {
      const path=prefix+'/'+name;
      if(value.kind==='file') result.push({path,node:value});
      else result.push(...value.flatten(path));
    }
    return result;
  }
}
const root=new Directory();
const source=new Blob(['撮影原本']);
const drawing=new Blob(['図面データ']);
const originals=await Promise.all([source,drawing].map(digestFile));
const fixtures=[
  {project:'case',kind:'original',hash:originals[0],name:'../危険/CON.JPG',bytes:source.size},
  {project:'case',kind:'pdf',hash:originals[1],name:'CON.pdf',bytes:drawing.size}
];
const records=[{id:'event1',drawingName:'図面A',state:{shapes:[{id:'sha1',damage:'ひび割れ',crackWidth:0.15,comment:'=1+1',photos:[{id:'photo1'}]}]}}];
const receipts=[],cases=[];
let blobReads=0;
const api={
  owner:'user:A',projects:async()=>[{id:'case',name:'../CASE?'}],list:async()=>fixtures,
  records:async()=>records,blob:async item=>{blobReads++;return item.kind==='pdf'?drawing:source;},
  receipt:async(id,item)=>receipts.push(item.hash),caseReceipt:async(id,entry)=>cases.push(entry)
};
const first=await archiveAll(root,api,{force:true});
assert.equal(first.complete,1);
assert.equal(first.files,2);
assert.equal(cases.length,1);
assert.deepEqual(cases[0].recordIds,['event1']);
assert.deepEqual(receipts.sort(),originals.sort());
const initial=root.flatten();
assert.equal(initial.length,5);
assert(!initial.some(f=>f.path.split('/').includes('..')));
assert(initial.some(f=>f.path.includes('/写真/')));
assert(initial.some(f=>f.path.includes('/図面/')));
const book=initial.find(f=>f.path.endsWith('.xlsx'));
assert(book);
const manifest=JSON.parse(await initial.find(f=>f.path.includes('保存目録--')).node.content.text());
assert.equal(manifest.complete,true);
assert.equal(manifest.records.hash,await digestFile(initial.find(f=>f.path.endsWith(manifest.records.name)).node.content));
assert.equal(manifest.workbook.hash,await digestFile(book.node.content));
const cache=new Map();
const options={cache:{get:key=>cache.get(key),set:(key,val)=>cache.set(key,val)}};
await archiveAll(root,api,options); // populate verification stamps from disk
const receiptCount=cases.length;
await archiveAll(root,api,options);
assert.equal(cases.length,receiptCount); // a cached file must not authorize new cleanup
assert.equal(blobReads,2);
assert.equal(root.flatten().length,initial.length);
const originalFile=initial.find(f=>f.path.includes('/写真/')).node;
originalFile.content=new Blob(['外部で改変']);
originalFile.modified++;
await archiveAll(root,api,{force:true});
assert.equal(await originalFile.content.text(),'外部で改変'); // preserve modified file
assert(root.flatten().some(i=>/_[1-9]\.JPG$/.test(i.path)));
assert.equal(blobReads,3);
const renameApi={...api,projects:async()=>[{id:'case',name:'新案件名'}]};
await archiveAll(root,renameApi,{force:true});
const distinctCaseDirs=new Set(root.flatten().map(f=>f.path.split('/')[3]));
assert.equal(distinctCaseDirs.size,1);
const otherUser={...api,owner:'user:B'};
await archiveAll(root,otherUser,{force:true});
assert.equal(new Set(root.flatten().map(f=>f.path.split('/')[2])).size,2);
const beforePartial=cases.length;
const missing={...api,list:async()=>[...fixtures,{project:'case',kind:'original',name:'未受信.jpg',hash:'0'.repeat(64),bytes:9}]};
const partial=await archiveAll(root,missing,{force:true});
assert.equal(partial.complete,0);
assert.equal(partial.errors.length,1);
assert.equal(cases.length,beforePartial);
const isolated=new Directory(),entries=new Map();
const [hash]=await Promise.all([digestFile(source)]);
const failing=isolated.getFileHandle.bind(isolated);
let fail=true;
isolated.getFileHandle=async(...args)=>{const f=await failing(...args);f.failClose=fail;return f;};
const src={name:'test.jpg',hash,size:source.size,blob:()=>source};
await assert.rejects(saveVerified(isolated,entries,src),/full disk/);
assert.equal(entries.size,0);
fail=false;
const retry=await saveVerified(isolated,entries,src);
assert.equal(await digestFile((await isolated.getFileHandle(retry.filename)).content),hash);
const aborted=new AbortController();
aborted.abort();
await assert.rejects(archiveAll(root,api,{signal:aborted.signal}),{name:'AbortError'});
console.log('PASS disk recovery, SHA256 verification, immutable corrupted file handling, duplicate prevention, account separation, case rename, incomplete receipts, Excel and JSON records');

const reviewRoot=new Directory(), reviewCache=new Map();
let cloudHasOriginal=false;
const reviewApi={...api,cloudCandidates:async(project,assets)=>cloudHasOriginal?assets:[]};
assert.deepEqual((await archiveAll(reviewRoot,reviewApi,{cache:reviewCache})).reviews,[]);
cloudHasOriginal=true;
const {reviews}=await archiveAll(reviewRoot,reviewApi,{cache:reviewCache});
assert.equal(reviews.length,1); // uploaded after the PC already cached the matching original
const review=reviews[0];
assert.deepEqual(review.originals,[fixtures[0]]);
await review.verifyDisk(review.originals);
await review.keep();
assert.deepEqual((await archiveAll(reviewRoot,reviewApi,{cache:reviewCache})).reviews,[]);
const reread=(await archiveAll(reviewRoot,reviewApi,{force:true,cache:reviewCache})).reviews[0];
reviewRoot.flatten().find(f=>f.path.includes('/写真/')).node.content=new Blob(['破損']);
await assert.rejects(reread.verifyDisk(reread.originals),/内容が変わりました/);
assert.deepEqual((await archiveAll(reviewRoot,{...reviewApi,list:missing.list},{force:true})).reviews,[]);
console.log('PASS PC review uses the selected folder, identifies late cloud uploads, remembers keep, stops on stale disk and incomplete archives');
