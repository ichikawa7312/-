// Fault-injected worker tests: no live IndexedDB, no network, no user files.
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const codec=require('../sentlog/device-backup-core.js');
const hash=require('../sentlog/blob-sha256.js');
const source=fs.readFileSync(path.join(__dirname,'../sentlog/device-backup-worker.js'),'utf8');
function setup({failOpen=false,failRemove=false,shortWrite=false,quota=false,estimate=null}={}){
 const calls=[],messages=[];
 const writer={write(b){return shortWrite?b.length+1:b.length;},flush(){},close(){calls.push('close');}};
 const file={async createSyncAccessHandle(){if(failOpen)throw Error('simulated access handle failure');return writer;}};
 const folder={async getFileHandle(name,options){calls.push(['file',name,options.create]);return file;}};
 const dir={async getDirectoryHandle(name,options){calls.push(['temporary',name,options.create]);return folder;},
  async removeEntry(name,options){calls.push(['remove',name,options.recursive]);if(failRemove)throw Error('simulated locked file');}};
 const root={async getDirectoryHandle(name,options){calls.push(['namespace',name,options.create]);return dir;}};
 const context=vm.createContext({self:{postMessage:m=>messages.push(m),SentlogDeviceBackupCore:codec,SentlogBlobSha256:hash},importScripts(){},
  navigator:{storage:{getDirectory:async()=>root,estimate:estimate|| (async()=>({quota:1024**3,usage:quota?1024**3:0}))}},
  crypto:{randomUUID:()=> 'synthetic-attempt'},AbortController,Blob,Uint8Array,setTimeout,clearTimeout});
 vm.runInContext(source,context);
 return {context,calls,messages,job:{cancel:new AbortController()},dir};
}
test('OPFS access-handle failure removes only the current staging directory',async()=>{
 const x=setup({failOpen:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),/access handle failure/);
 assert.deepEqual(x.calls,[
  ['namespace','sentlog-device-backup-temp-v1',true],
  ['temporary','backup-synthetic-attempt',true],['file','snapshot.zip',true],
  ['remove','backup-synthetic-attempt',true]]);
});
test('staging cleanup failure is reported rather than pretending capacity was recovered',async()=>{
 const x=setup({failOpen:true,failRemove:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),{code:'BACKUP_STAGING_CLEANUP'});
});
test('quota refusal never creates a temporary archive',async()=>{
 const x=setup({quota:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),{code:'BACKUP_QUOTA'});
 assert.deepEqual(x.calls,[]);
});
test('invalid write count rejects and only the failed temporary ZIP is eligible for cleanup',async()=>{
 const x=setup({shortWrite:true});
 const sink=await x.context.makeSink(x.job,null,null);
 await assert.rejects(sink.write(new Uint8Array(8)),/ZIPを保存できません/);
 await sink.abort();await x.context.removeStaging(sink);
 assert.deepEqual(x.calls.slice(-2),['close',['remove','backup-synthetic-attempt',true]]);
});
test('stream wait responds to cancel without waiting 45 seconds for a browser consumer', {timeout:1000},async()=>{
 const x=setup();
 const port={start(){},close(){},postMessage(){}};
 const sink=await x.context.makeSink(x.job,null,port);
 const pending=sink.write(new Uint8Array(8));
 x.job.cancel.abort();
 await assert.rejects(pending,{code:'BACKUP_CANCELLED'});
 await sink.abort();
 assert.deepEqual(x.calls,[]);
});
test('cleanup confirmation is not acknowledged when a staging directory is locked',async()=>{
 const x=setup({failRemove:true});
 x.context.fixture={kind:'opfs',dir:x.dir,id:'backup-synthetic-attempt'};
 vm.runInContext('completed=fixture',x.context);
 await x.context.self.onmessage({data:{type:'remove'}});
 assert.equal(x.messages[0].type,'cleanup-failed');
 assert.equal(vm.runInContext('completed===fixture',x.context),true);
});

test('same-key record verification accepts unchanged data and rejects changed comments or equal-size originals',async()=>{
 const x=setup(),key='photo:D1:A1',base='databases/00/00',stem=base+'/item-0000001';
 const first={comment:'old comment',original:new Blob([new Uint8Array([1,2,3])])};
 const expected=await x.context.recordFingerprint(x.job,key,first,stem);
 x.context.readValue=async()=>first;
 await x.context.verifyStoreValues(x.job,null,'files',[key],base,[expected]);
 x.context.readValue=async()=>({...first,comment:'new comment'});
 await assert.rejects(x.context.verifyStoreValues(x.job,null,'files',[key],base,[expected]),{code:'SOURCE_CHANGED'});
 x.context.readValue=async()=>({...first,original:new Blob([new Uint8Array([1,2,4])])});
 await assert.rejects(x.context.verifyStoreValues(x.job,null,'files',[key],base,[expected]),{code:'SOURCE_CHANGED'});
});
test('record verification ignores only transport CRC, preserves a user field named crc32',async()=>{
 const x=setup(),key='record',stem='databases/00/00/item-0000001';
 const value={crc32:'user field',original:new Blob(['abc'])};
 let seq=0;
 const pack=async blob=>({path:stem+'-binary-'+String(++seq).padStart(3,'0')+'.bin',
  size:blob.size,sha256:await hash.digest(blob),crc32:123});
 const encoded={key:await codec.encode(key,pack),value:await codec.encode(value,pack)};
 const expected=await x.context.encodedFingerprint(x.job,encoded);
 assert.equal(await x.context.recordFingerprint(x.job,key,value,stem),expected);
 assert.notEqual(await x.context.recordFingerprint(x.job,key,{...value,crc32:'changed'},stem),expected);
});

test('final cross-store pass detects edits to an earlier store and newly present databases',async()=>{
 const x=setup();
 const schema={keyPath:null,autoIncrement:false,indexes:[]},key='record',base='databases/00/00';
 const first={comment:'first'},expected=await x.context.recordFingerprint(x.job,key,first,base+'/item-0000001');
 const meta={name:'files',schema,keysStable:null,valuesStableOnSecondRead:null};
 const info={name:'surveyFieldNoteDB',present:true,version:1,stores:[meta]};
 const absent={name:'sentlog-delta-v1',present:false};
 const discovery={names:[info.name,absent.name],complete:true};
 const plans=[{info,stores:[{meta,keys:[key],base,fingerprints:[expected]}]},{info:absent,stores:[]}];
 const db={version:1,objectStoreNames:['files'],close(){}};
 x.context.indexedDB={cmp:(a,b)=>a===b?0:1};
 x.context.listNames=async()=>discovery;
 x.context.existingDb=async name=>name===info.name?db:null;
 x.context.readSchema=()=>schema;
 x.context.listKeys=async()=>[key];
 x.context.readValue=async()=>first;
 await x.context.verifyExportSources(x.job,discovery,plans);
 assert.equal(meta.keysStable,true);
 assert.equal(meta.valuesStableOnSecondRead,true);
 x.context.readValue=async()=>({comment:'edited during later store export'});
 await assert.rejects(x.context.verifyExportSources(x.job,discovery,plans),{code:'SOURCE_CHANGED'});
 x.context.readValue=async()=>first;
 x.context.existingDb=async()=>db;
 await assert.rejects(x.context.verifyExportSources(x.job,discovery,plans),{code:'SOURCE_CHANGED'});
 x.context.existingDb=async name=>name===info.name?db:null;
 x.context.listNames=async()=>({names:[...discovery.names,'sentlog-new-db'],complete:true});
 await assert.rejects(x.context.verifyExportSources(x.job,discovery,plans),{code:'SOURCE_CHANGED'});
});

test('final localStorage verification fails closed on changed values or cancellation',async()=>{
 const x=setup();
 let pending=x.context.verifyLocalSnapshot(x.job);
 assert.equal(x.messages.at(-1).type,'local-check');
 x.job.localCheck(true);
 await pending;
 assert.equal(x.job.localCheck,null);
 pending=x.context.verifyLocalSnapshot(x.job);
 x.job.localCheck(false);
 await assert.rejects(pending,{code:'SOURCE_CHANGED'});
 pending=x.context.verifyLocalSnapshot(x.job);
 x.job.cancel.abort();
 await assert.rejects(pending,{code:'BACKUP_CANCELLED'});
 assert.equal(x.job.localCheck,null);
});

test('stream completion requires matching bridge byte count and ignores extra credit', {timeout:1000},async()=>{
 const x=setup(),sent=[];
 const port={start(){},close(){sent.push('closed');},postMessage(m){sent.push(m);}};
 const sink=await x.context.makeSink(x.job,null,port);
 port.onmessage({data:{type:'next'}});
 await sink.write(new Uint8Array(8));
 const pending=sink.close();
 assert.equal(sent.at(-1).type,'end');assert.equal(sent.at(-1).bytes,8);
 port.onmessage({data:{type:'next'}});
 assert.notEqual(sent.at(-1),'closed');
 port.onmessage({data:{type:'end-ack',bytes:8}});
 await pending;assert.equal(sent.at(-1),'closed');
 assert.deepEqual(x.calls,[]);
});
test('stream completion rejects mismatched receiver size, late cancellation and user cancel', {timeout:1000},async()=>{
 for(const mode of ['size','receiver','user']){
  const x=setup(),port={start(){},close(){},postMessage(){}};
  const sink=await x.context.makeSink(x.job,null,port);
  port.onmessage({data:{type:'next'}});
  await sink.write(new Uint8Array(8));
  const pending=sink.close();
  if(mode==='size')port.onmessage({data:{type:'end-ack',bytes:7}});
  if(mode==='receiver')port.onmessage({data:{type:'abort'}});
  if(mode==='user')x.job.cancel.abort();
  await assert.rejects(pending,{code:mode==='size'?'BACKUP_STREAM_SIZE':mode==='receiver'?'BACKUP_STREAM_ABORTED':'BACKUP_CANCELLED'});
  await sink.abort();assert.deepEqual(x.calls,[]);
 }
});
test('download bridge acknowledges actual bytes and refuses mismatched streams',async()=>{
 const src=fs.readFileSync(path.join(__dirname,'../sentlog/device-backup-download/sw.js'),'utf8');
 for(const count of [8,7,undefined]){
  const handlers={},sent=[];
  const ctx=vm.createContext({self:{isSecureContext:true,addEventListener:(name,fn)=>{handlers[name]=fn;}},URL,ReadableStream,Response,ArrayBuffer,Uint8Array});
  vm.runInContext(src,ctx);
  const control={postMessage(){},close(){}};
  const port={postMessage:m=>sent.push(m),close(){},start(){}};
  const token='12345678-1234-1234-1234-123456789abc';
  handlers.message({data:{type:'sentlog-zip-open',token,filename:'test.zip'},ports:[control,port]});
  let response;
  handlers.fetch({request:{method:'GET',url:'https://example.test/device-backup-download/receive.html?token='+token},respondWith:r=>{response=r;}});
  const reader=response.body.getReader();
  const first=reader.read();
  port.onmessage({data:{type:'chunk',buffer:new ArrayBuffer(8)}});
  assert.equal((await first).value.byteLength,8);
  const last=reader.read();
  port.onmessage({data:{type:'end',bytes:count}});
  if(count===7){await assert.rejects(last,/ZIP length mismatch/);assert.equal(sent.at(-1).type,'abort');}
  else{assert.equal((await last).done,true);assert.equal(sent.at(-1).type,'end-ack');assert.equal(sent.at(-1).bytes,8);}
 }
});

test('OPFS staging reserves headroom even if storage estimates lag the actual writes',async()=>{
 const MiB=1024*1024;
 let estimates=0;
 const x=setup({estimate:async()=>{estimates++;return {quota:80*MiB,usage:0};}});
 const sink=await x.context.makeSink(x.job,null,null);
 await sink.write(new Uint8Array(8*MiB));
 await sink.write(new Uint8Array(8*MiB));
 await assert.rejects(sink.write(new Uint8Array(1)),{code:'BACKUP_QUOTA'});
 assert.ok(estimates>=3);
 await sink.abort();await x.context.removeStaging(sink);
 assert.deepEqual(x.calls.slice(-2),['close',['remove','backup-synthetic-attempt',true]]);
});
test('OPFS staging rechecks available quota during export and refuses further writes if it shrinks',async()=>{
 const MiB=1024*1024;
 let usage=0;
 const x=setup({estimate:async()=>({quota:1024*MiB,usage})});
 const sink=await x.context.makeSink(x.job,null,null);
 await sink.write(new Uint8Array(8*MiB));
 usage=1000*MiB;
 await assert.rejects(sink.write(new Uint8Array(8*MiB)),{code:'BACKUP_QUOTA'});
 await sink.abort();await x.context.removeStaging(sink);
 assert.deepEqual(x.calls.slice(-2),['close',['remove','backup-synthetic-attempt',true]]);
});
test('direct destination does not create OPFS staging even with exhausted origin quota',async()=>{
 const x=setup({quota:true});
 const chunks=[];let committed=false;
 const handle={async createWritable(options){assert.deepEqual({...options},{keepExistingData:false,mode:'exclusive'});return {async write(bytes){chunks.push(...bytes);},async close(){committed=true;},async abort(){}};},
  async getFile(){return new Blob([new Uint8Array(committed?chunks:[])]);}};
 const sink=await x.context.makeSink(x.job,handle,null);
 await sink.write(new Uint8Array([1,2,3]));await sink.close();
 assert.equal((await sink.file()).size,3);
 assert.equal(sink.kind,'direct');
 assert.deepEqual(x.calls,[]);
});


const {MessageChannel}=require('node:worker_threads');
const peer=require('../sentlog/device-backup-peer.js');
const {EventEmitter}=require('node:events');
const {createHash}=require('node:crypto');
function syntheticPeer(){
 const a=new EventEmitter(),b=new EventEmitter();
 for(const [from,to] of [[a,b],[b,a]]){
  Object.assign(from,{ordered:true,maxRetransmits:null,maxPacketLifeTime:null,bufferedAmount:0,readyState:'open',
   addEventListener:from.on.bind(from),
   send(data){if(from.readyState!=='open')throw Error('closed');
    const copy=typeof data==='string'?data:data.slice().buffer;
    setImmediate(()=>{if(to.readyState==='open')to.emit('message',{data:copy});});
   },
   close(){if(from.readyState==='closed')return;
    from.readyState=to.readyState='closed';setImmediate(()=>{from.emit('close');to.emit('close');});
   }});
 }
 return [a,b];
}
test('peer prototype: actual ZIP writer and worker sink stream >24MiB with exhausted origin quota', {timeout:30000},async()=>{
 const os=require('node:os'),{execFileSync}=require('node:child_process');
 const zip=require('../sentlog/original-photo-zip.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sentlog-peer-'));
 const filename=path.join(dir,'one.zip');
 let fd=fs.openSync(filename,'wx'),saved=0,closeCount=0;
 const [a,b]=syntheticPeer(),{port1,port2}=new MessageChannel();
 const x=setup({quota:true});
 try{
  peer.attachReceiver(b,{
   async write(bytes){assert.ok(bytes.length<=peer.BLOCK);assert.equal(fs.writeSync(fd,bytes),bytes.length);saved+=bytes.length;},
   async close(){fs.fsyncSync(fd);fs.closeSync(fd);fd=null;closeCount++;},
   async size(){return fs.statSync(filename).size;},async abort(){if(fd!==null){fs.closeSync(fd);fd=null;}}
  });
  peer.attachSender(a,port1);
  const sink=await x.context.makeSink(x.job,null,port2);
  const writer=zip.createWriter({write:sink.write});
  const payload=new Uint8Array(27*1024*1024);for(let i=0;i<payload.length;i+=1024)payload[i]=i%251;
  const sha=createHash('sha256').update(payload).digest('hex');
  await writer.add({path:'original.jpg',blob:new Blob([payload])});
  await writer.add({path:'records.json',blob:new Blob(['{"comment":"retained","wal":"pending"}'])});
  const stats=await writer.close();await sink.close();
  assert.equal(saved,Number(stats.byteLength));assert.equal(closeCount,1);
  assert.deepEqual(x.calls,[]);assert.equal((await sink.file()).size,saved);
  execFileSync('python3',['-c',`import zipfile,hashlib,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; assert hashlib.sha256(z.read("original.jpg")).hexdigest()==sys.argv[2]; assert z.read("records.json")==b'{"comment":"retained","wal":"pending"}'`,filename,sha]);
 }finally{port1.close();port2.close();a.close();if(fd!==null)fs.closeSync(fd);fs.rmSync(dir,{recursive:true,force:true});}
});
test('peer prototype: receiver write failure, size mismatch and disconnect never acknowledge completion', {timeout:10000},async()=>{
 for(const mode of ['write','size','disconnect']){
  const [a,b]=syntheticPeer(),{port1,port2}=new MessageChannel();const x=setup({quota:true});
  let saved=0,aborted=0,closed=0;
  try{
   peer.attachReceiver(b,{
    async write(bytes){if(mode==='write')throw Error('disk full');saved+=bytes.length;if(mode==='disconnect')b.close();},
    async close(){closed++;},async size(){return saved-1;},async abort(){aborted++;}
   });
   peer.attachSender(a,port1);
   const sink=await x.context.makeSink(x.job,null,port2);
   await sink.write(new Uint8Array(100));
   await assert.rejects(sink.close(),{code:'BACKUP_STREAM_ABORTED'});
   await sink.abort();
   assert.equal(closed,mode==='size'?1:0);assert.equal(aborted,mode==='size'?0:1);assert.deepEqual(x.calls,[]);
  }finally{port1.close();port2.close();a.close();}
 }
});

test('direct destination rejects an existing nonempty file before creating a writer',async()=>{
 const x=setup();let opened=0;
 const handle={async getFile(){return new Blob(['preserve']);},async createWritable(){opened++;throw Error('must not open');}};
 await assert.rejects(x.context.makeSink(x.job,handle,null),{code:'BACKUP_DESTINATION_EXISTS'});
 assert.equal(opened,0);assert.deepEqual(x.calls,[]);
});
test('direct destination refuses commit when another writer changes the selected file',async()=>{
 const x=setup();let original=new Blob([]),closed=0,aborted=0;
 const handle={async getFile(){return original;},async createWritable(){return {
  async write(){},async close(){closed++;},async abort(){aborted++;}
 };}};
 const sink=await x.context.makeSink(x.job,handle,null);
 await sink.write(new Uint8Array([1,2,3]));
 original=new Blob(['external original']);
 await assert.rejects(sink.close(),{code:'BACKUP_DESTINATION_EXISTS'});
 await assert.rejects(sink.file());
 await sink.abort();
 assert.equal(closed,0);assert.equal(aborted,1);
 assert.equal(await original.text(),'external original');assert.deepEqual(x.calls,[]);
});
