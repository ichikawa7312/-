'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto');
const core=require('../sentlog/device-backup-core.js');
function collector(){
 const blobs=new Map();let n=0;
 return {blobs,add:async blob=>{const bytes=Buffer.from(await blob.arrayBuffer()),sha256=crypto.createHash('sha256').update(bytes).digest('hex'),path='binary/'+(++n)+'.bin';blobs.set(path,blob);return {path,size:blob.size,sha256,crc32:0};},
 load:async data=>blobs.get(data.path)};
}
test('encodes and decodes objects, maps, sets, dates and typed arrays without loss',async()=>{
 const x=collector(),value={a:0,b:false,n:-0,z:NaN,inf:Infinity,large:18n,empty:undefined,
 date:new Date('2026-12-01T00:00:00Z'),map:new Map([['a',2]]),set:new Set(['x','y']),
 bytes:new Uint8Array([2,5,8]),raw:new Uint8Array([3,1]).buffer,nullable:null};
 const encoded=await core.encode(value,x.add),decoded=await core.decode(encoded,x.load,{Blob,File:class extends Blob{}});
 assert.equal(decoded.a,0);assert.equal(decoded.b,false);assert.ok(Object.is(decoded.n,-0));
 assert.ok(Number.isNaN(decoded.z));assert.equal(decoded.inf,Infinity);assert.equal(decoded.large,18n);
 assert.equal(decoded.empty,undefined);assert.equal(decoded.date.toISOString(),'2026-12-01T00:00:00.000Z');
 assert.equal(decoded.map.get('a'),2);assert.deepEqual(Array.from(decoded.set),['x','y']);
 assert.deepEqual(Array.from(decoded.bytes),[2,5,8]);assert.deepEqual(Array.from(new Uint8Array(decoded.raw)),[3,1]);
});
test('preserves records with dangerous keys as data',async()=>{
 const x=collector(),input=Object.create(null);input.__proto__='raw';input.constructor='string';
 const decoded=await core.decode(await core.encode(input,x.add),x.load);
 assert.equal(Object.getPrototypeOf(decoded),null);assert.equal(decoded.__proto__,'raw');assert.equal(decoded.constructor,'string');
});
test('fails closed for unsupported/cyclic values',async()=>{
 const x=collector(),cycle=[];cycle.push(cycle);
 await assert.rejects(core.encode(cycle,x.add),/循環参照/);
 await assert.rejects(core.encode(new WeakMap(),x.add),/未対応/);
 await assert.rejects(core.encode(new Blob(['x']),async()=>({path:'a',size:1,sha256:'bad'})),/照合情報/);
});
test('exports only selected functional localStorage keys',()=>{
 assert.equal(core.allowedLocalKey('surveyFieldNoteDrawingV1:abc'),true);
 assert.equal(core.allowedLocalKey('sentlogCloudDeviceV1'),true);
 for(const key of ['sentlogArchiveLocalV1','sentlogReplaceBackupV1:D1','sentlogSyncMergeCheckpointV1:P1:hash'])assert.equal(core.allowedLocalKey(key),true);
 for(const key of ['sentlogCloudSessionV1','sentlogAccessToken','jwt','unknown-app','sentlogArchiveLocalV1-extra','sentlogReplaceBackupV1','sentlogSyncMergeCheckpointV1','sentlogArchiveControlV1:owner',null])assert.equal(core.allowedLocalKey(key),false);
});

// Exercise the actual ZIP writer with a logical >4 GiB entry and a subsequent
// record whose local header offset itself needs ZIP64. A sparse synthetic file
// avoids wasting runner disk blocks; every byte is still read and CRC-checked
// by Python's independent ZIP reader. No browser/iOS or OPFS claim is implied.
test('ZIP64: independent reader verifies >4 GiB entry and >4 GiB offset', {timeout:240000},async()=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
 const {execFileSync}=require('node:child_process');
 const zip=require('../sentlog/original-photo-zip.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sentlog-zip64-'));
 const archive=path.join(dir,'synthetic.zip');
 let fd;
 try{
  fd=fs.openSync(archive,'wx');
  const size=2**32+1,zero=new ArrayBuffer(zip.CHUNK_BYTES);
  const last=Uint8Array.of(173).buffer;
  const synthetic={size,slice(start,end){
   assert.ok(start>=0&&end<=size&&end>start);
   assert.ok(end-start<=zip.CHUNK_BYTES);
   return {arrayBuffer:async()=>{
    if(end-start===zip.CHUNK_BYTES&&end<=2**32)return zero;
    assert.equal(start,2**32);assert.equal(end,size);return last;
   }};
  }};
  let position=0;
  const writer=zip.createWriter({write(bytes){
   // Hole only for a known all-zero fixture payload, never for ZIP metadata.
   if(bytes.buffer!==zero){
    let done=0;
    while(done<bytes.length){
     const n=fs.writeSync(fd,bytes,done,bytes.length-done,position+done);
     assert.ok(n>0);done+=n;
    }
   }
   position+=bytes.length;return bytes.length;
  }});
  await writer.add({path:'binary/large-original.bin',blob:synthetic});
  await writer.add({path:'records/after-boundary.json',blob:new Blob(['{"wal":"retained"}'])});
  const result=await writer.close();
  assert.equal(result.zip64,true);assert.equal(result.entryCount,2);
  assert.equal(result.byteLength,BigInt(position));
  fs.ftruncateSync(fd,position);fs.closeSync(fd);fd=undefined;
  assert.ok(fs.statSync(archive).size>2**32);
  const report=execFileSync('python3',['-c',[
   'import hashlib, sys, zipfile',
   'with zipfile.ZipFile(sys.argv[1]) as z:',
   '    assert z.namelist() == ["binary/large-original.bin", "records/after-boundary.json"]',
   '    info = z.getinfo("binary/large-original.bin")',
   '    assert info.file_size == 2**32+1 and info.compress_size == info.file_size',
   '    assert z.getinfo("records/after-boundary.json").header_offset > 2**32',
   '    actual = hashlib.sha256(); expected = hashlib.sha256(); total = 0',
   '    zero = bytes(1024*1024)',
   '    with z.open(info) as stream:',
   '        while True:',
   '            part = stream.read(len(zero))',
   '            if not part: break',
   '            actual.update(part); total += len(part)',
   '    for _ in range(4096): expected.update(zero)',
   '    expected.update(bytes([173]))',
   '    assert total == info.file_size and actual.digest() == expected.digest()',
   '    assert z.read("records/after-boundary.json") == b\'{"wal":"retained"}\'',
   '    print("ZIP64 independent CRC/SHA-256 and trailing record offset verified",total)',
  ].join('\n'),archive],{encoding:'utf8',timeout:180000});
  console.log(report.trim());
 }finally{
  if(fd!==undefined)fs.closeSync(fd);
  fs.rmSync(dir,{recursive:true,force:true});
 }
});
