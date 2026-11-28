'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const read=path=>fs.readFileSync(path,'utf8');
const index=read('sentlog/index.html'),worker=read('sentlog/sw.js'),
  cloud=read('sentlog/cloud-sync.js'),builder=read('scripts/build_checkpoint_delivery_release.py');
const token='cloud-sync.js?v=20261129-checkpoint-delivery-221';
const count=(text,needle)=>text.split(needle).length-1;
assert.equal(count(index,token),2,'both loader and asset verification must use the patched cloud script');
assert.equal(count(index,'cloud-sync.js?v=20261128-safe-original-recovery-221'),0,'never load mixed old/new cloud code');
assert.deepEqual(worker.match(/sentlog-pwa-v\d+/g),['sentlog-pwa-v264']);
assert(worker.includes('if(!ownStatic&&!pdfEngine)return'),'never intercept cloud/storage traffic');
assert(cloud.includes('const sentlogDeltaCheckpointFailures=new Map();'));
assert(cloud.includes('sentlogDeltaCheckpointFailures.clear();'));
assert(cloud.includes('if(sentlogDeltaCheckpointFailures.has(cp.client_key))result.checkpointDeferred=true;'));
assert(builder.includes('INDEX.write_text')&&builder.includes('SW.write_text'));
console.log('PASS patched cloud identity, PWA guard, account cleanup and separately visible PC checkpoint backlog');
