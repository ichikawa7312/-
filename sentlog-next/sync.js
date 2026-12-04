import { PART, digestFile } from './storage.js';

import { reserveAttachment, refreshRetirements, isRetiredEntry } from './lifecycle.js';

function checked(response) {
  if (response.error) throw response.error;
  return response.data;
}

const PAGE = 200;
const partCount = bytes => Math.max(1, Math.ceil(bytes / PART));

async function existingParts(bucket, directory) {
  const names = new Set();
  for (let offset = 0; ; offset += PAGE) {
    const rows = checked(await bucket.list(directory, { limit:PAGE, offset, sortBy:{column:'name',order:'asc'} }));
    for (const row of rows) names.add(row.name);
    if (rows.length < PAGE) return names;
  }
}

async function sendFile(bucket, directory, file) {
  const names = await existingParts(bucket, directory);
  for (let i = 0; i < partCount(file.size); i++) {
    if (names.has(String(i))) continue;
    const path = directory + '/' + i;
    const chunk = file.slice(i * PART, (i + 1) * PART, 'application/octet-stream');
    const sent = await bucket.upload(path, chunk, {contentType:'application/octet-stream', upsert:false});
    if (sent.error) {
      // Another device can finish the same immutable part between list and upload.
      if (!(await existingParts(bucket, directory)).has(String(i))) throw sent.error;
    }
  }
}

async function sendEntry(api, local, entry) {
  const {owner} = local;
  const d = entry.data;
  if (entry.type === 'project') {
    checked(await api.from('ark_projects').upsert({owner_id:owner,id:d.id,name:d.name,created_ms:d.created},
      {onConflict:'owner_id,id',ignoreDuplicates:true}));
  } else if (entry.type === 'record') {
    checked(await api.from('ark_records').upsert({owner_id:owner,project_id:d.project,
      drawing:d.drawing,id:d.id,payload:d.payload}, {onConflict:'owner_id,project_id,id',ignoreDuplicates:true}));
  } else {
    // A queued original from an older lab version requires the same explicit send as a new photo.
    if ((d.kind === 'original' || d.kind === 'photo') && !entry.manual) {
      await local.acknowledge(entry.key);
      return;
    }
    const file = await local.fileFor(d.hash);
    if (!file) throw new Error('端末に原本が見つかりません。');
    await reserveAttachment(api,local.owner,d);
    await sendFile(api.storage.from('ark-files'), owner + '/' + d.hash, file);
    checked(await api.from('ark_attachments').upsert({owner_id:owner,project_id:d.project,kind:d.kind,
      digest:d.hash,name:d.name,created_ms:d.created,byte_count:file.size,mime:d.mime},
      {onConflict:'owner_id,project_id,kind,digest',ignoreDuplicates:true}));
  }
  await local.acknowledge(entry.key);
}

async function receivePages(local, store, cursorKey, makeQuery, convert) {
  let last = await local.meta(cursorKey) || 0;
  for (;;) {
    const rows = checked(await makeQuery().gt('list_seq',last).order('list_seq').limit(PAGE));
    if (!rows.length) return;
    await local.receive(store,rows.map(convert));
    last = Number(rows.at(-1).list_seq);
    // Rows commit first; a crash before moving the cursor simply redelivers them.
    await local.advanceCursor(cursorKey,last);
    if (rows.length < PAGE) return;
  }
}

export async function syncData(api, local, projectId, editingProject, {onlyThisProject=false}={}) {
  if (!local.owner) throw new Error('ログイン後に同期できます。');
  const deferred = await refreshRetirements(api,local,editingProject);
  let firstError;
  const pending = await local.pending();
  for (const entry of pending) {
    const project = entry.type === 'project' ? entry.data.id : entry.data.project;
    if (onlyThisProject && project !== projectId) continue;
    if (deferred.has(project) || await isRetiredEntry(local,entry)) continue;
    try { await sendEntry(api, local, entry); }
    catch (e) {
      firstError ??= e;
      // Stop quickly when connection is lost; locally committed queue records remain.
      if (globalThis.navigator?.onLine === false || /network|fetch failed|failed to fetch|networkerror/i.test(e.message)) break;
    }
  }
  await receivePages(local, 'projects', 'list/projects', () => api.from('ark_projects')
    .select('id,name,created_ms,list_seq').eq('owner_id',local.owner),
    d => ({id:d.id,name:d.name,created:Number(d.created_ms)}));
  if (projectId && !deferred.has(projectId)) {
    await pullRecords(api,local,projectId);
    await receivePages(local, 'attachments', 'list/files/' + projectId, () => api.from('ark_attachments')
      .select('row_id,kind,digest,name,created_ms,byte_count,mime,list_seq')
      .eq('owner_id',local.owner).eq('project_id',projectId),
      d => ({project:projectId,kind:d.kind,hash:d.digest,name:d.name,
        created:Number(d.created_ms),bytes:Number(d.byte_count),mime:d.mime}));
    // Only light copies are brought to the currently used case automatically.
    for (const item of await local.attachments(projectId)) {
      if (item.kind === 'preview' && !(await local.hasFile(item.hash))) await obtainFile(api,local,item);
    }
  }
  if (firstError) throw firstError;
  return deferred;
}

export async function pullRecords(api,local,project) {
  let seq = await local.meta('cursor/' + project) || 0;
  for (;;) {
    const rows = checked(await api.from('ark_records').select('id,drawing,payload,server_seq')
      .eq('owner_id',local.owner).eq('project_id',project).gt('server_seq',seq).order('server_seq').limit(PAGE));
    if (!rows.length) return;
    await local.receiveRecords(project,rows.map(row => ({project,id:row.id,drawing:row.drawing,payload:row.payload,seq:Number(row.server_seq)})));
    if (rows.length < PAGE) return;
    seq = Number(rows.at(-1).server_seq);
  }
}

export async function downloadVerified(api, local, item) {
  if (!local.owner || !api) throw new Error('原本を取得するにはオンラインでログインしてください。');
  const chunks = [];
  for (let i = 0; i < partCount(item.bytes); i++) {
    const data = checked(await api.storage.from('ark-files').download(local.owner + '/' + item.hash + '/' + i));
    chunks.push(data);
  }
  const file = new Blob(chunks, {type:item.mime || 'application/octet-stream'});
  if (file.size !== item.bytes || await digestFile(file) !== item.hash) throw new Error('受信ファイルが原本と一致しません。');
  return file;
}

export async function obtainFile(api, local, item) {
  const cached = await local.fileFor(item.hash);
  if (cached) return cached;
  if (!local.owner || !api) throw new Error('この端末に原本がありません。オンラインで取り込んでください。');
  const file = await downloadVerified(api,local,item);
  await local.cacheFile(item.hash, file);
  return file;
}
