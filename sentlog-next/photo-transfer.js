import { digestFile } from './storage.js';
import { syncData } from './sync.js';
import { reviewDeviceOriginals, verifyCloudFile } from './lifecycle.js';

export async function sendProjectOriginals({api,store,project,editingProject,checkActive,status,approveSend,chooseRelease}) {
  status('この端末にある原本を確認中…');
  const files=await store.attachments(project.id);
  const pending=[], verified=[];
  const receiptKey=item=>'cloud/'+project.id+'/'+item.hash;
  for (const item of files) {
    if (!['photo','original'].includes(item.kind) || !await store.hasFile(item.hash)) continue;
    const receipt=await store.meta(receiptKey(item));
    if (!receipt) pending.push(item);
    else if (receipt.reviewPending && receipt.kind===item.kind) verified.push(item);
  }
  checkActive();
  if (!pending.length && !verified.length) { status('この端末に未送信の原本はありません。'); return; }
  if (pending.length && !await approveSend(pending.length)) { status('原本をこの端末に残しました。'); return; }
  for (const [i,item] of pending.entries()) {
    checkActive();
    status('原本を送信・照合中 '+(i+1)+' / '+pending.length);
    const file=await store.fileFor(item.hash);
    if (!file || file.size!==item.bytes || await digestFile(file)!==item.hash) throw new Error('端末の原本を照合できないため送信を中止しました。');
    await store.requestOriginal(item);
    await syncData(api,store,project.id,editingProject,{onlyThisProject:true});
    await verifyCloudFile(api,store,item);
    await store.setMeta(receiptKey(item),{hash:item.hash,kind:item.kind,bytes:item.bytes,when:Date.now(),reviewPending:true});
    verified.push(item);
  }
  checkActive();
  const result=await reviewDeviceOriginals({api,store,project,originals:verified,checkActive,
    approve:()=>chooseRelease(verified.length)});
  for (const item of verified) {
    const prior=await store.meta(receiptKey(item));
    await store.setMeta(receiptKey(item),{...prior,reviewPending:false});
  }
  if (result.cancelled) status('送信・照合済み '+verified.length+'件。この端末に原本を残しました。');
  else status('この端末の原本を'+result.completed+'件削除しました。'+
    (result.kept?'軽い写真や他の参照を保護するため'+result.kept+'件は残しました。':'軽い写真はこの端末に残っています。'));
}
