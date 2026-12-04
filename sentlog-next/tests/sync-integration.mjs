import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createClient } from '@supabase/supabase-js';
import { DeviceStore, digestFile, PART } from '../storage.js';
import { syncData, obtainFile } from '../sync.js';
import { apiUrl, publicKey } from '../config.js';

// Supply two disposable, confirmed users of the isolated development project.
const [user, other] = JSON.parse(await readFile(process.argv[2], 'utf8'));
async function signIn(person) {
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
await deviceA.attach(plan.id,'photo',photo);
assert.equal((await deviceA.pending()).length,3);
const restarted = new DeviceStore(user.id, deviceA.factory);
assert.equal((await restarted.pending()).length,3);
console.log('PASS offline save and reopen');
await syncData(first,restarted,plan.id);
assert.equal((await restarted.pending()).length,0);
await syncData(second,deviceB,plan.id);
const files = await deviceB.attachments(plan.id);
assert.equal(files.length,2);
for (const item of files) {
  assert.equal(await deviceB.hasFile(item.hash),0);
  const blob = await obtainFile(second,deviceB,item);
  const original = item.kind === 'pdf' ? pdf : photo;
  assert.equal(await digestFile(blob),await digestFile(original));
  assert.equal((await obtainFile(null,deviceB,item)).size,original.size);
}
console.log('PASS two sessions, metadata-only pull, both originals verified and cached');
const extra = new File([crypto.randomUUID()], 'other.jpg',{type:'image/jpeg'});
await Promise.all([restarted.attach(plan.id,'photo',extra),deviceB.attach(plan.id,'photo',extra)]);
const ack = restarted.acknowledge.bind(restarted);
restarted.acknowledge = async () => { throw new Error('Simulated interruption before local acknowledgement'); };
await Promise.all([assert.rejects(syncData(first,restarted,plan.id),/Simulated interruption/),syncData(second,deviceB,plan.id)]);
assert.equal((await restarted.pending()).length,1);
restarted.acknowledge = ack;
await syncData(first,restarted,plan.id);
assert.equal((await restarted.pending()).length,0);
assert.equal((await restarted.attachments(plan.id)).length,3);
assert.equal(await deviceB.attach(plan.id,'photo',extra),false);
console.log('PASS concurrent upload and retry without duplication');
await syncData(outsider,hidden,plan.id);
assert.equal((await hidden.projects()).length,0);
assert.equal((await hidden.attachments(plan.id)).length,0);
console.log('PASS independent account has an empty case list');
