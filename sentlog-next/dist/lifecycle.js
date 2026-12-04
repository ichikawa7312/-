import { digestFile, PART } from './storage.js';

const pattern = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fileKey = f => f.kind + '/' + f.hash;
const fileKinds = new Set(['pdf','dxf','raster','preview','photo','original']);
const caseKey = id => 'retired/case/' + id;
const originalKey = (id,kind,hash) => 'retired/file/' + [id,kind,hash].join('/');
const receiptKey = id => 'archive/receipt/' + id;
const lifecycleMarker = (id,kind,hash) => kind === 'case' ? caseKey(id) : originalKey(id,kind,hash);
const errorText = {
  ARK_PC_ARCHIVE_OUTDATED:'PC保管後に新しい記録または写真が追加されました。再度PC保管・照合してください。',
  ARK_SHARED_ORIGINAL:'同じ原本をこの案件の複数の写真が参照しています。個別の削除を中止しました。',
  ARK_ORIGINAL_NOT_ARCHIVED:'この原本のPC保存・照合を確認できません。',
  ARK_CASE_RETIRED:'この案件は他の端末で削除済みです。この端末の未送信データはPCへ保存できます。',
  ARK_PURGE_IN_PROGRESS:'同じ原本の削除処理中です。完了後に同期してください。',
  ARK_ORIGINAL_RETIRED:'この原本はPC保管・確認後にクラウドから削除済みです。'
};
function checked(response) {
  if (!response.error) return response.data;
  const key = Object.keys(errorText).find(k => response.error.message?.includes(k));
  throw new Error(key ? errorText[key] : response.error.message || 'クラウドを確認できません。');
}
function request(req) {
  return new Promise((resolve,reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function finish(tx) {
  return new Promise((resolve,reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('端末への変更が中断されました。'));
  });
}
function requireReceipt(store, receipt) {
  if (!receipt || (receipt.owner || '') !== (store.owner || '') || !uuid.test(receipt.project)
      || !pattern.test(receipt.manifestHash) || !Array.isArray(receipt.recordIds) || !Array.isArray(receipt.files)
      || !receipt.recordIds.every(x => typeof x === 'string' && uuid.test(x))
      || !receipt.files.every(f => fileKinds.has(f.kind) && pattern.test(f.hash))) {
    throw new Error('PCで照合した案件の保存目録が必要です。');
  }
  return receipt;
}
function coverage(receipt, assets, records) {
  const files = new Set(receipt.files.map(fileKey)), ids = new Set(receipt.recordIds);
  if (assets.some(a => !files.has(fileKey(a)))) return false;
  return records.every(r => ids.has(r.id) && (r.payload?.type !== 'media'
    || [r.payload.original,r.payload.preview].every(f => f && files.has(fileKey(f)))));
}
function projectOf(entry) {
  return entry.type === 'project' ? entry.data.id : entry.data.project;
}
export async function reserveAttachment(api, owner, item) {
  checked(await api.from('ark_file_claims').upsert({owner_id:owner,project_id:item.project,kind:item.kind,digest:item.hash},
    {onConflict:'owner_id,project_id,kind,digest',ignoreDuplicates:true}));
}
export async function publishArchiveReceipt(api, store, input) {
  const receipt = requireReceipt(store,input);
  // Do not send PC paths or survey contents. The immutable manifest identifies the on-disk verification.
  await store.setMeta(receiptKey(receipt.project),receipt);
  if (api && store.owner) checked(await api.from('ark_archive_receipts').upsert({
    owner_id:store.owner,project_id:receipt.project,manifest_hash:receipt.manifestHash,
    files:receipt.files.map(({kind,hash})=>({kind,hash})),record_ids:receipt.recordIds
  },{onConflict:'owner_id,project_id,manifest_hash',ignoreDuplicates:true}));
  return receipt;
}
function fromRow(r) {
  return {owner:r.owner_id,project:r.project_id,manifestHash:r.manifest_hash,files:r.files,recordIds:r.record_ids};
}
async function readVerifiedReceipt(api, store, id, hash, original) {
  if (!api || !store.owner) {
    const r = await store.meta(receiptKey(id));
    if (!r || (hash && r.manifestHash !== hash)) throw new Error('PCへ保存し、照合を完了してください。');
    return requireReceipt(store,r);
  }
  let q = api.from('ark_archive_receipts').select('owner_id,project_id,manifest_hash,files,record_ids')
    .eq('owner_id',store.owner).eq('project_id',id);
  if (hash) q=q.eq('manifest_hash',hash);
  if (original) q=q.contains('files',[{kind:original.kind,hash:original.hash}]);
  const rows = checked(await q.order('verified_at',{ascending:false}).limit(1));
  if (!rows.length) throw new Error('会社PCでこの案件を保存・照合してから実行してください。');
  return requireReceipt(store,fromRow(rows[0]));
}
export async function isRetired(store, project, attachment) {
  return Boolean(await store.meta(caseKey(project)) || (attachment &&
    await store.meta(originalKey(project,attachment.kind,attachment.hash))));
}
export function isRetiredEntry(store, entry) {
  return isRetired(store,projectOf(entry),entry.type==='attachment' ? entry.data : null);
}
export async function activeProjects(store, projects) {
  const markers=await Promise.all(projects.map(p=>store.meta(caseKey(p.id))));
  return projects.filter((_,i)=>!markers[i]);
}
export async function heldProjects(store) {
  const projects=await store.projects();
  const markers=await Promise.all(projects.map(p=>store.meta(caseKey(p.id))));
  return projects.filter((_,i)=>markers[i]);
}

// Use only inside a transaction that also locks attachments and queue. Outside references keep identical bytes.
async function clearUnshared(tx, candidateHashes, ignoredProject) {
  const attachments = tx.objectStore('attachments'), queue = tx.objectStore('queue'), records = tx.objectStore('records');
  const [keys,waiting,allRecords] = await Promise.all([request(attachments.getAllKeys()),request(queue.getAll()),request(records.getAll())]);
  const protectedHashes = new Set(keys.map(k=>k[2]));
  for (const entry of waiting) if (entry.type==='attachment') protectedHashes.add(entry.data.hash);
  for (const r of allRecords) {
    if (r.project===ignoredProject || r.payload?.type!=='media') continue;
    if (r.payload.original) protectedHashes.add(r.payload.original.hash);
    if (r.payload.preview) protectedHashes.add(r.payload.preview.hash);
  }
  let count=0;
  for (const hash of new Set(candidateHashes)) {
    if (!protectedHashes.has(hash)) { tx.objectStore('files').delete(hash); count++; }
  }
  return count;
}
async function reconcileCase(store, project, receipt, allowPending=false) {
  const tx=(await store.open()).transaction(['meta','attachments','records','projects','files','queue'],'readwrite');
  const done=finish(tx);
  const meta=tx.objectStore('meta'), attachments=tx.objectStore('attachments'), records=tx.objectStore('records');
  const [assets,events,entries,previous,p]=await Promise.all([
    request(attachments.index('project').getAll(project)),request(records.index('project').getAll(project)),
    request(tx.objectStore('queue').getAll()),request(meta.get(caseKey(project))),request(tx.objectStore('projects').get(project))
  ]);
  const waiting=entries.filter(e=>projectOf(e)===project);
  const pendingAssets=waiting.filter(e=>e.type==='attachment').map(e=>e.data);
  const pendingRecords=waiting.filter(e=>e.type==='record').map(e=>e.data);
  const knownEntries=waiting.every(e=>['project','attachment','record'].includes(e.type));
  const covered=receipt && knownEntries && coverage(receipt,[...assets,...pendingAssets],[...events,...pendingRecords]);
  // Unacknowledged local work stays together with its context and can be exported by project ID.
  const hold=Boolean((waiting.length && !allowPending) || (!covered && (p || assets.length || events.length || waiting.length)));
  const marker={project,held:hold,reconciled:true,name:p?.name||previous?.name||'',manifestHash:receipt?.manifestHash||previous?.manifestHash};
  meta.put(marker,caseKey(project));
  if (hold) {
    if (!p && (assets.length||events.length||waiting.length)) tx.objectStore('projects').put({id:project,name:marker.name||'保全中の案件',created:0});
    await done; return marker;
  }
  if (allowPending) {
    for (const e of waiting) tx.objectStore('queue').delete(e.key);
  }
  for (const a of assets) attachments.delete([project,a.kind,a.hash]);
  for (const r of events) records.delete(r.id);
  tx.objectStore('projects').delete(project); meta.delete('cursor/'+project);
  const hashes=assets.map(f=>f.hash);
  for (const r of events) if (r.payload?.type==='media') {
    if (r.payload.original) hashes.push(r.payload.original.hash);
    if (r.payload.preview) hashes.push(r.payload.preview.hash);
  }
  if (hashes.length) await clearUnshared(tx,hashes,project);
  await done;
  return marker;
}
export async function refreshRetirements(api, store, editingProject = () => null) {
  const deferred = new Set();
  if (!api || !store.owner) return deferred;
  const columns='event_id,project_id,kind,digest,manifest_hash';
  let cursor='';
  for (;;) {
    let q=api.from('ark_retirements').select(columns).eq('owner_id',store.owner).order('event_id').limit(200);
    if (cursor) q=q.gt('event_id',cursor);
    const rows=checked(await q);
    for (const r of rows) {
      const key=lifecycleMarker(r.project_id,r.kind,r.digest);
      const prior=await store.meta(key);
      if (r.kind==='case') {
        if (r.project_id === editingProject()) { deferred.add(r.project_id); continue; }
        // With no local data, a small permanent marker suffices; protected local work can be reconsidered separately.
        if (prior?.held && prior.reconciled) continue;
        if (prior && !prior.held && !(await store.projects()).some(p=>p.id===r.project_id)) continue;
        await store.setMeta(key,{...(prior||{}),project:r.project_id,manifestHash:r.manifest_hash,held:true});
        const receipt=await readVerifiedReceipt(api,store,r.project_id,r.manifest_hash);
        await reconcileCase(store,r.project_id,receipt);
      } else if (!prior) {
        // Cloud original removal never gives consent to discard a second device's copy.
        await store.setMeta(key,{project:r.project_id,kind:r.kind,hash:r.digest,manifestHash:r.manifest_hash});
      }
    }
    if (rows.length<200) break;
    cursor=rows.at(-1).event_id;
  }
  return deferred;
}
async function removeApprovedCloudBytes(api, store, hashes) {
  const bucket=api.storage.from('ark-files');
  let removed=0;
  const candidates=hashes ? new Set(hashes) : null;
  let cursor='';
  const approved=[];
  for (;;) {
    let q=api.from('ark_purgeable_files').select('digest').eq('owner_id',store.owner).order('digest').limit(200);
    if (cursor) q=q.gt('digest',cursor);
    const page=checked(await q);
    for (const row of page) if (!candidates || candidates.has(row.digest)) approved.push(row.digest);
    if (page.length<200) break;
    cursor=page.at(-1).digest;
  }
  for (const hash of approved) {
    const dir=store.owner+'/'+hash;
    let last='';
    for (;;) {
      const names=checked(await bucket.list(dir,{limit:100,sortBy:{column:'name',order:'asc'}})).map(p=>p.name);
      if (!names.length) break;
      if (names.some(n=>!/^\d+$/.test(n)) || names.join(',')===last) throw new Error('クラウドの削除処理が中断されました。再実行できます。');
      last=names.join(',');
      checked(await bucket.remove(names.map(n=>dir+'/'+n)));
      removed+=names.length;
    }
    checked(await api.from('ark_purgeable_files').delete().eq('owner_id',store.owner).eq('digest',hash));
  }
  return removed;
}
function assertOriginal(original,project) {
  if (!['original','photo'].includes(original.kind)||original.project!==project||!pattern.test(original.hash))
    throw new Error('対象の写真原本を特定できません。');
}
function confirmName(project, message) {
  if (!project?.name || !project?.id) throw new Error('対象の案件が開かれていません。');
  return window.prompt(message+'\n\n確認のため案件名「'+project.name+'」を入力してください。')===project.name;
}
export async function confirmCloudPurge({api,store,project,original=null}) {
  if (original) assertOriginal(original,project.id);
  if (!api || !store.owner || !navigator.onLine) throw new Error('オンラインで対象のアカウントにログインしてください。');
  const kind=original?.kind||'case', hash=original?.hash||'';
  const existing=checked(await api.from('ark_retirements').select('manifest_hash').eq('owner_id',store.owner)
    .eq('project_id',project.id).eq('kind',kind).eq('digest',hash).maybeSingle());
  const receipt=await readVerifiedReceipt(api,store,project.id,existing?.manifest_hash,original);
  if (!existing && !original) {
    const [assets,records,queue]=await Promise.all([store.attachments(project.id),store.records(project.id),store.pending()]);
    if (!coverage(receipt,assets,records) || queue.some(e=>projectOf(e)===project.id))
      throw new Error('この端末にPC未照合または未送信のデータがあります。同期とPC保管を完了してください。');
  }
  const action=original?'「'+original.name+'」の原本をSupabaseから削除します。':'この案件をSupabaseと同期した端末から削除します。未送信の記録がある端末ではPCへの保全が必要です。';
  if (!confirmName(project,action+' PCの保管分は残ります。')) return {cancelled:true};
  if (!existing) checked(await api.from('ark_retirements').upsert({owner_id:store.owner,project_id:project.id,kind,digest:hash,
    manifest_hash:receipt.manifestHash},{onConflict:'owner_id,project_id,kind,digest',ignoreDuplicates:true}));
  if (original) await store.setMeta(originalKey(project.id,kind,hash),{project:project.id,kind,hash,manifestHash:receipt.manifestHash});
  else await reconcileCase(store,project.id,receipt);
  const removedParts=await removeApprovedCloudBytes(api,store,original?[hash]:receipt.files.map(f=>f.hash));
  return {cancelled:false,removedParts};
}
export async function confirmLocalCasePurge({api,store,project}) {
  const retired=await store.meta(caseKey(project.id));
  if (store.owner && !retired) throw new Error('ログイン中の案件は、PC保管後にクラウド側の案件削除を先に実行してください。');
  const receipt=await readVerifiedReceipt(api,store,project.id);
  if (!confirmName(project,'PCへ保存・照合したこの案件の記録を、この端末から削除します。')) return {cancelled:true};
  const result=await reconcileCase(store,project.id,receipt,true);
  if (result.held) throw new Error('PCに保管されていないデータをこの端末に残しました。再度PCへ保存・照合してください。');
  return {cancelled:false};
}
export async function confirmLocalOriginalPurge({api,store,project,original}) {
  assertOriginal(original,project.id);
  if (!api || !store.owner || !navigator.onLine) throw new Error('原本がクラウドに保存されたことをオンラインで確認してください。');
  const row=checked(await api.from('ark_attachments').select('byte_count').eq('owner_id',store.owner)
    .eq('project_id',project.id).eq('kind',original.kind).eq('digest',original.hash).maybeSingle());
  if (row) {
    // Always reread from the remote service. An IndexedDB cache hit is not a verification of remote persistence.
    const n=Number(row.byte_count);
    if (n!==original.bytes || !Number.isSafeInteger(n) || n<0) throw new Error('原本のサイズが一致しません。');
    const chunks=[];
    for(let i=0;i<Math.max(1,Math.ceil(n/PART));i++) chunks.push(checked(await api.storage.from('ark-files')
      .download(store.owner+'/'+original.hash+'/'+i)));
    const verified=new Blob(chunks);
    if (verified.size!==n || await digestFile(verified)!==original.hash) throw new Error('クラウド原本の照合に失敗しました。');
  } else {
    // A PC-verified original already retired from cloud can still be safely released after a new local consent.
    const retired=await store.meta(originalKey(project.id,original.kind,original.hash));
    if (!retired) throw new Error('クラウドへの原本送信と照合を先に完了してください。');
    await readVerifiedReceipt(api,store,project.id,retired.manifestHash,original);
  }
  if (!confirmName(project,'「'+original.name+'」の照合が完了しました。この端末からこの原本の保存分を削除します。')) return {cancelled:true};
  const tx=(await store.open()).transaction(['attachments','records','files','queue','meta'],'readwrite'),done=finish(tx);
  const waiting=await request(tx.objectStore('queue').getAll());
  if (waiting.some(e=>e.type==='attachment' && e.data.hash===original.hash && e.data.project===project.id)) {
    await done; throw new Error('この原本は送信待ちです。完了後に実行してください。');
  }
  // Keep the file index for later retrieval. Other attachment references protect identical bytes, including drawings/previews.
  const keys=await request(tx.objectStore('attachments').getAllKeys());
  const keysForHash=keys.filter(k=>k[2]===original.hash && !(k[0]===project.id && k[1]===original.kind));
  const media=(await request(tx.objectStore('records').getAll())).filter(r=>r.payload?.type==='media');
  const withinCase=new Set(media.filter(r=>r.project===project.id && r.payload.original?.hash===original.hash)
    .map(r=>r.payload.photoId || r.id));
  const peerMedia=withinCase.size>1 || media.some(r=>r.payload.preview?.hash===original.hash ||
    (r.project!==project.id && r.payload.original?.hash===original.hash));
  const shared=Boolean(keysForHash.length || peerMedia || waiting.some(e=>e.type==='attachment'&&e.data.hash===original.hash));
  if (!shared) tx.objectStore('files').delete(original.hash);
  tx.objectStore('meta').put({project:project.id,hash:original.hash,shared},'released/'+project.id+'/'+original.hash);
  await done;
  return {cancelled:false,shared};
}

// Explicit user action for a previous, separately confirmed cleanup interrupted by loss of network.
export async function resumeCloudCleanup(api,store) {
  if (!api || !store.owner || !navigator.onLine) throw new Error('オンラインでログインしてください。');
  const queued=checked(await api.from('ark_purgeable_files').select('digest').eq('owner_id',store.owner).limit(1));
  if (!queued.length) return {cancelled:false,removedParts:0};
  if (window.prompt('以前、PCとの照合と削除確認を済ませたクラウドファイルの削除を再開します。確認のため「再開」と入力してください。')!=='再開') return {cancelled:true};
  return {cancelled:false,removedParts:await removeApprovedCloudBytes(api,store,null)};
}
