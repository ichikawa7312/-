import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createClient } from '@supabase/supabase-js';
import { DeviceStore, digestFile, PART } from '../dist/storage.js';
import { syncData, obtainFile } from '../dist/sync.js';
import { apiUrl, publicKey } from '../dist/config.js';

// Supply two disposable, confirmed users of the isolated development project.
const fixture = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : null;
const [user, other] = fixture || [{id:crypto.randomUUID()},{id:crypto.randomUUID()}];
const service = fixture ? null : (await import('./sync-fixture.mjs')).isolatedService();
async function signIn(person) {
  if (service) return service.client(person.id);
  const client = createClient(apiUrl, publicKey, {auth:{persistSession:false,autoRefreshToken:false}});
  const {error,data} = await client.auth.signInWithPassword({email:person.email,password:person.password});
  if (error) throw new Error('Test sign-in: ' + error.message);
  assert.equal(data.user.id, person.id);
  return client;
}
const [first,second,outsider] = await Promise.all([signIn(user),signIn(user),signIn(other)]);
const deviceA = new DeviceStore(user.id, new IDBFactory());
const deviceB = new DeviceStore(user.id, new IDBFactory());
const hidden = new DeviceStore(other.id, new IDBFactory());
const plan = await deviceA.createProject('同期試験 ' + crypto.randomUUID());
const pdf = new File(['%PDF-1.4\nArk sample\n%%EOF\n'], 'テスト図面.pdf', {type:'application/pdf'});
const photo = new File([new Uint8Array(PART+12),crypto.randomUUID()], 'photo.jpg', {type:'image/jpeg'});
await deviceA.attach(plan.id,'pdf',pdf);
const preview = new File(['synthetic preview pixels'], 'photo-light.jpg',{type:'image/jpeg'});
const describe = async (kind,file) => ({project:plan.id,kind,hash:await digestFile(file),
  name:file.name,created:Date.now(),bytes:file.size,mime:file.type});
const original = await describe('original',photo), light=await describe('preview',preview);
const media = {project:plan.id,drawing:'sheet',id:crypto.randomUUID(),
  payload:{type:'media',recordId:'shape1',photoId:'photo1',original,preview:light}};
await deviceA.storeAssets([{data:original,file:photo,upload:false},{data:light,file:preview,upload:true}],[media]);
const restarted = new DeviceStore(user.id, deviceA.factory);
assert.equal((await restarted.pending()).length,4);
await syncData(first,restarted,plan.id);
assert.equal((await restarted.pending()).length,0);
await syncData(second,deviceB,plan.id);
const files = await deviceB.attachments(plan.id);
assert.deepEqual(files.map(x=>x.kind).sort(),['pdf','preview']);
assert.equal(await deviceB.hasFile(original.hash),0);
assert.equal(await deviceB.hasFile(light.hash),1);
assert.equal((await deviceB.records(plan.id)).length,1);
const pdfHeader=files.find(x=>x.kind==='pdf');
assert.equal(await deviceB.hasFile(pdfHeader.hash),0);
assert.equal(await digestFile(await obtainFile(second,deviceB,pdfHeader)),await digestFile(pdf));
await restarted.requestOriginal(original);
const sameName = await restarted.createProject(plan.name);
const otherFile = new File([crypto.randomUUID()], 'photo.jpg', {type:'image/jpeg'});
const otherOriginal = {...await describe('original',otherFile),project:sameName.id};
await restarted.storeAssets([{data:otherOriginal,file:otherFile,upload:false}]);
await restarted.requestOriginal(otherOriginal);
await syncData(first,restarted,plan.id,undefined,{onlyThisProject:true});
assert.equal((await restarted.pending()).filter(entry=>entry.data.project===sameName.id && entry.manual).length,1);
assert.equal((await first.from('ark_attachments').select('digest').eq('owner_id',user.id)
  .eq('project_id',sameName.id).eq('kind','original')).data.length,0);
console.log('PASS row upload uses project ID and leaves another same-name case and its queued original untouched');
await syncData(first,restarted,sameName.id);
await syncData(second,deviceB,plan.id);
assert.equal((await deviceB.attachments(plan.id)).filter(a=>a.kind==='original').length,1);
assert.equal(await deviceB.hasFile(original.hash),0);
assert.equal(await digestFile(await obtainFile(second,deviceB,original)),original.hash);
assert.equal((await obtainFile(null,deviceB,original)).size,photo.size);
console.log('PASS offline save/reopen, two-device light-only automatic pull, explicit multi-part original and readback');
const extra = new File([crypto.randomUUID()], 'other.jpg',{type:'image/jpeg'});
await Promise.all([restarted.attach(plan.id,'preview',extra),deviceB.attach(plan.id,'preview',extra)]);
const ack = restarted.acknowledge.bind(restarted);
restarted.acknowledge = async () => { throw new Error('Simulated interruption before local acknowledgement'); };
await Promise.all([assert.rejects(syncData(first,restarted,plan.id),/Simulated interruption/),syncData(second,deviceB,plan.id)]);
assert.equal((await restarted.pending()).length,1);
restarted.acknowledge = ack;
await syncData(first,restarted,plan.id);
assert.equal((await restarted.pending()).length,0);
assert.equal((await restarted.attachments(plan.id)).length,4);
assert.equal(await deviceB.attach(plan.id,'preview',extra),false);
console.log('PASS concurrent upload and retry without duplication');
await syncData(outsider,hidden,plan.id);
assert.equal((await hidden.projects()).length,0);
assert.equal((await hidden.attachments(plan.id)).length,0);
console.log('PASS independent account has an empty case list');

if (service) {
  await first.from('ark_retirements').upsert({owner_id:user.id,project_id:plan.id,
    kind:'case',digest:'',manifest_hash:'a'.repeat(64),event_id:crypto.randomUUID()},{onConflict:'event_id'});
  const deferred = await syncData(first,restarted,plan.id,()=>plan.id);
  assert.equal(deferred.has(plan.id),true);
  assert.equal((await restarted.projects()).some(p=>p.id===plan.id),true);
  await restarted.storeAssets([],[{id:crypto.randomUUID(),project:plan.id,drawing:'sheet',payload:{type:'test'}}]);
  await syncData(first,restarted,plan.id,()=>plan.id);
  assert.equal((await restarted.pending()).length,1);
  console.log('PASS retirement while drawing preserves editor writes and blocks outbound resurrection');
}
