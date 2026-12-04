import test from 'node:test';
import assert from 'node:assert/strict';
import {IDBFactory} from 'fake-indexeddb';
import {isolatedService} from './sync-fixture.mjs';
import {DeviceStore,digestFile} from '../dist/storage.js';
import {sendProjectOriginals} from '../dist/photo-transfer.js';
import {archivedCloudOriginals,confirmCloudOriginalPurge,confirmLocalOriginalPurge,publishArchiveReceipt,reviewCloudOriginals} from '../dist/lifecycle.js';

Object.defineProperty(globalThis,'navigator',{value:{onLine:true},configurable:true});
async function sample() {
  const store=new DeviceStore(crypto.randomUUID(),new IDBFactory());
  const project=await store.createProject('同じ名前');
  const api=isolatedService().client(store.owner);
  const data=new Blob([crypto.randomUUID()]), light=new Blob(['preview']);
  const item=async(kind,file)=>({project:project.id,kind,hash:await digestFile(file),bytes:file.size,name:'現場写真.jpg',created:1,mime:'image/jpeg'});
  const original=await item('original',data), preview=await item('preview',light);
  const row={id:crypto.randomUUID(),project:project.id,drawing:'drawing',payload:{type:'media',photoId:'p',original,preview}};
  await store.storeAssets([{data:original,file:data,upload:false},{data:preview,file:light,upload:true}],[row]);
  const args={api,store,project,checkActive:()=>{},status:()=>{},approveSend:()=>true,chooseRelease:()=>true};
  const remote=f=>api.storage.from('ark-files').download(store.owner+'/'+f.hash+'/0');
  return {args,api,store,project,original,preview,data,row,remote};
}

test('送信後に残す・消すを選ぶ。写真、同名の別案件、調査記録を保護',async()=>{
  for (const deleteIt of [true,false]) {
    const {args,store,project,original,preview,remote,data}=await sample();
    const other=await store.createProject(project.name);
    await store.attach(other.id,'pdf',new Blob(['drawing']));
    let asked=0;
    await sendProjectOriginals({...args,chooseRelease:async count=>{asked++;assert.equal(count,1);assert.equal((await remote(original)).data.size,data.size);return deleteIt;}});
    assert.equal(asked,1);
    assert.equal(await store.hasFile(original.hash),deleteIt?0:1);
    assert.equal(await store.hasFile(preview.hash),1);
    assert.equal((await store.records(project.id)).length,1);
    assert.equal((await store.attachments(other.id)).length,1);
    assert.equal((await store.projects()).length,2);
    assert.equal(await digestFile((await remote(original)).data),original.hash);
    assert.equal(await digestFile((await remote(preview)).data),preview.hash);
  }
});
test('送信をやめた場合、または照合時のデータ不一致では両方の端末ファイルが残る',async()=>{
  const {args,store,original,preview,api}=await sample();
  let asked=false;
  await sendProjectOriginals({...args,approveSend:()=>false,chooseRelease:()=>{asked=true;}});
  const bucket=api.storage.from();const download=bucket.download.bind(bucket);
  bucket.download=path=>path.includes(original.hash)?{data:new Blob(['broken'])}:download(path);
  api.storage.from=()=>bucket;
  await assert.rejects(sendProjectOriginals({...args,chooseRelease:()=>{asked=true;}}),/一致/);
  assert.equal(asked,false);
  assert.equal(await store.hasFile(original.hash),1);
  assert.equal(await store.hasFile(preview.hash),1);
});
test('共有ファイル・軽量写真欠落・アカウント切替は端末原本を温存',async()=>{
  for(const mode of ['shared','no-preview','account']) {
    const {args,store,original,preview,data}=await sample();
    if(mode==='shared') {const other=await store.createProject('同じ名前');await store.attach(other.id,'original',data);}
    if(mode==='no-preview') {
      const tx=(await store.open()).transaction('files','readwrite');
      tx.objectStore('files').delete(preview.hash);await new Promise(r=>tx.oncomplete=r);
    }
    if(mode==='no-preview') await assert.rejects(sendProjectOriginals(args));
    else if(mode==='account') {
      let changed=false;
      await assert.rejects(sendProjectOriginals({...args,chooseRelease:()=>{changed=true;return true;},checkActive:()=>{if(changed)throw Error('account');}}),/account/);
    } else await sendProjectOriginals(args);
    assert.equal(await store.hasFile(original.hash),1);
  }
});
test('削除対象なし・別案件・図面を指定しても案件削除に入らない',async()=>{
  const {args,original}=await sample();
  for(const fn of [confirmCloudOriginalPurge,confirmLocalOriginalPurge]) {
    for(const item of [undefined,null,{...original,kind:'pdf'},{...original,project:crypto.randomUUID()}])
      await assert.rejects(fn({...args,api:null,original:item}),/特定/);
  }
});
test('PC再照合後だけクラウド原本を整理し、軽量写真、案件、メディア記録、端末原本が残る',async()=>{
  const {args,api,store,project,original,preview,row,remote}=await sample();
  await sendProjectOriginals({...args,chooseRelease:()=>false});
  const originals=await archivedCloudOriginals({...args,originals:[original]});
  assert.deepEqual(originals,[original]);
  const manifestHash='a'.repeat(64);
  await publishArchiveReceipt(api,store,{owner:store.owner,project:project.id,manifestHash,files:[original,preview],recordIds:[row.id]});
  const settings={...args,originals,manifestHash,approve:()=>false,verifyDisk:()=>{throw Error('disk changed');}};
  assert.equal((await reviewCloudOriginals(settings)).cancelled,true);
  await assert.rejects(reviewCloudOriginals({...settings,approve:()=>true}),/disk changed/);
  assert.ok((await remote(original)).data);
  await assert.rejects(reviewCloudOriginals({...settings,manifestHash:'f'.repeat(64),approve:()=>true}),/照合/);
  await assert.rejects(reviewCloudOriginals({...settings,approve:()=>true,checkActive:()=>{throw Error('switched');}}),/switched/);
  assert.equal((await reviewCloudOriginals({...settings,approve:()=>true,verifyDisk:async items=>assert.deepEqual(items,originals)})).completed,1);
  assert.ok((await remote(original)).error);
  assert.equal(await digestFile((await remote(preview)).data),preview.hash);
  assert.equal(await store.hasFile(original.hash),1);
  for(const table of ['ark_projects','ark_records']) assert.equal((await api.from(table).select()).data.length,1);
  assert.deepEqual((await api.from('ark_retirements').select()).data.map(r=>r.kind),['original']);
});
