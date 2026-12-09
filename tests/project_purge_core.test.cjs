'use strict';
const assert=require('node:assert/strict');
const P=require('../sentlog/project-purge-core.js');
const owner='3d4b8e01-8d8a-4eed-82c5-30388d8de298';
const a='11111111-1111-4111-8111-111111111111';
const b='22222222-2222-4222-8222-222222222222';
const at=(path,id=a)=>owner+'/'+id+'/'+path;
const asset=(path,id=a)=>({owner_id:owner,project_id:id,storage_path:at(path,id)});
const object=(path,id=a)=>({bucket_id:'sentlog-temp',name:at(path,id),metadata:{size:10}});
function run(changes={}){return P.classify({ownerId:owner,projectId:a,fullyEnumerated:true,assets:[asset('photos/x.jpg')],objects:[object('photos/x.jpg')],...changes});}
{
 const result=run({objects:[object('photos/x.jpg'),object('photos/untracked.jpg'),object('photos/other-case.jpg',b)]});
 assert.equal(result.temporaryFiles.length,2);
 assert.equal(result.temporaryBytes,20);
 assert(result.temporaryFiles.every(file=>file.path.startsWith(owner+'/'+a+'/')));
 assert.equal(result.temporaryFiles.filter(file=>!file.inAssetCatalog).length,1);
 assert.equal(result.readyForTemporaryStorageRemoval,true);
 assert.equal(result.readyForPermanentDeletion,false);
}
{
 const result=run({objects:[object('photos/x.jpg'),
   {bucket_id:'sentlog-pc-originals',name:owner+'/content-hash/original.jpg'},
   {bucket_id:'sentlog-device-rescue-v1',name:owner+'/runs/backup/parts/chunk.bin'}]});
 assert.equal(result.temporaryFiles.length,1);
 assert.equal(result.retainedBackups.length,2);
 assert.equal(result.readyForPermanentDeletion,false);
}
assert.equal(run({fullyEnumerated:false}).readyForTemporaryStorageRemoval,false);
assert.equal(run({foreignAssets:[asset('photos/x.jpg',b)]}).readyForTemporaryStorageRemoval,true);
{
 const result=run({foreignAssets:[{owner_id:owner,project_id:b,storage_path:at('photos/x.jpg')}]});
 assert.equal(result.temporaryFiles.length,0);
 assert.equal(result.readyForTemporaryStorageRemoval,false);
 assert(result.unsafe.some(item=>item.kind==='shared-reference'));
}
{
 const result=run({objects:[object('photos/../escape.jpg')]});
 assert.equal(result.readyForTemporaryStorageRemoval,false);
}
assert.throws(()=>run({assets:[asset('photos/x.jpg'),asset('other.jpg',b)]}),/別案件/);
assert.throws(()=>run({objects:[object('photos/x.jpg'),object('photos/x.jpg')]}),/重複/);
assert.equal(P.pathOk(at('photos/../escape.jpg')),false);
assert.equal(P.pathOk(at('photos/valid.jpg')),true);
console.log('PASS project deletion object scope is fail-closed and shared backups remain protected');
