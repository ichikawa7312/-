import { PART, digestFile } from './storage.js';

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
  } else {
    const file = await local.fileFor(d.hash);
    if (!file) throw new Error('端末に原本が見つかりません。');
    await sendFile(api.storage.from('ark-files'), owner + '/' + d.hash, file);
    checked(await api.from('ark_attachments').upsert({owner_id:owner,project_id:d.project,kind:d.kind,
      digest:d.hash,name:d.name,created_ms:d.created,byte_count:file.size,mime:d.mime},
      {onConflict:'owner_id,project_id,kind,digest',ignoreDuplicates:true}));
  }
  await local.acknowledge(entry.key);
}

async function receivePages(local, store, key, makeQuery, convert) {
  let last;
  for (;;) {
    let q = makeQuery().order(key).limit(PAGE);
    if (last) q = q.gt(key, last);
    const rows = checked(await q);
    await local.receive(store, rows.map(convert));
    if (rows.length < PAGE) return;
    last = rows[rows.length - 1][key];
  }
}

export async function syncData(api, local, projectId) {
  if (!local.owner) throw new Error('ログイン後に同期できます。');
  let firstError;
  const pending = await local.pending();
  for (const entry of pending) {
    try { await sendEntry(api, local, entry); }
    catch (e) {
      firstError ??= e;
      // Stop quickly when connection is lost; locally committed queue records remain.
      if (globalThis.navigator?.onLine === false || /network|fetch failed|failed to fetch|networkerror/i.test(e.message)) break;
    }
  }
  await receivePages(local, 'projects', 'id', () => api.from('ark_projects')
    .select('id,name,created_ms').eq('owner_id',local.owner),
    d => ({id:d.id,name:d.name,created:Number(d.created_ms)}));
  if (projectId) {
    await receivePages(local, 'attachments', 'row_id', () => api.from('ark_attachments')
      .select('row_id,kind,digest,name,created_ms,byte_count,mime')
      .eq('owner_id',local.owner).eq('project_id',projectId),
      d => ({project:projectId,kind:d.kind,hash:d.digest,name:d.name,
        created:Number(d.created_ms),bytes:Number(d.byte_count),mime:d.mime}));
  }
  if (firstError) throw firstError;
}

export async function obtainFile(api, local, item) {
  const cached = await local.fileFor(item.hash);
  if (cached) return cached;
  if (!local.owner || !api) throw new Error('この端末に原本がありません。オンラインで取り込んでください。');
  const chunks = [];
  for (let i = 0; i < partCount(item.bytes); i++) {
    const data = checked(await api.storage.from('ark-files').download(local.owner + '/' + item.hash + '/' + i));
    chunks.push(data);
  }
  const file = new Blob(chunks, {type:item.mime || 'application/octet-stream'});
  if (file.size !== item.bytes || await digestFile(file) !== item.hash) {
    throw new Error('原本との照合に失敗しました。もう一度取り込んでください。');
  }
  await local.cacheFile(item.hash, file);
  return file;
}
