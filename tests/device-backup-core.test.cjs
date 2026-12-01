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
 await assert.rejects(core.encode('x',async()=>({path:'x',size:0,sha256:'bad'})),/書き出し先|/); // no binary
 await assert.rejects(core.encode(new Blob(['x']),async()=>({path:'a',size:1,sha256:'bad'})),/照合情報/);
});
test('exports only selected functional localStorage keys',()=>{
 assert.equal(core.allowedLocalKey('surveyFieldNoteDrawingV1:abc'),true);
 assert.equal(core.allowedLocalKey('sentlogCloudDeviceV1'),true);
 for(const key of ['sentlogCloudSessionV1','sentlogAccessToken','jwt','unknown-app'])assert.equal(core.allowedLocalKey(key),false);
});
