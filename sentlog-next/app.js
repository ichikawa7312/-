import { DeviceStore } from './storage.js';
import { auth, apiFor, client } from './account.js';
import { syncData, obtainFile, downloadVerified } from './sync.js';

import { createEditorSession, preferredDrawings, labelDrawing, storePhoto, projectFiles, record, materialize, getDeviceName } from './field-data.js';
import { sendProjectOriginals } from './photo-transfer.js';
import { mountArchive } from './pc-archive.js';

import { getConflicts, resolveConflict } from './drawing-deltas.js';
import { activeProjects, heldProjects, isRetired, resumeCloudCleanup, publishArchiveReceipt, confirmCloudCasePurge, confirmCloudOriginalPurge, archivedCloudOriginals, reviewCloudOriginals, confirmLocalCasePurge, confirmLocalOriginalPurge } from './lifecycle.js';

const byId = id => document.getElementById(id);
const rememberedKey = 'arukulog-last-account';
let user = null;
try { user = JSON.parse(localStorage.getItem(rememberedKey)); } catch {}
let local = new DeviceStore(user?.id);
let selected, busy = false, revision = 0;
let syncing = false, requested = false, timer;
let authEpoch = 0;
let caseNotice, guestImportId;
let channel;
const guest = new DeviceStore();
let activeEditor, unmountArchive;
const editingProject = () => activeEditor && selected?.id;

// One unbound editor can prepare its tools while the drawing list is visible.
let preparedFrame;
function makeDrawingFrame() {
  const frame = document.createElement('iframe');
  frame.allow = 'camera; fullscreen';
  frame.title = '図面の作図画面';
  frame.src = './editor/index.html#prepare';
  return frame;
}
function prepareDrawingFrame() {
  if (activeEditor || preparedFrame) return;
  preparedFrame = makeDrawingFrame();
  const workbench = byId('drawing-workbench');
  workbench.inert = true;
  workbench.hidden = false;
  byId('drawing-frame').replaceChildren(preparedFrame);
}
function dismissEditor() {
  preparedFrame = undefined;
  activeEditor = undefined;
  byId('drawing-frame').replaceChildren(); byId('drawing-workbench').hidden = true;
  delete window.arkEditor;
}
async function openDrawing(store,project,item) {
  if (activeEditor || busy || store !== local || selected?.id !== project.id) return;
  const session = createEditorSession({store,project,item,source:fetchOriginal,onSave:schedule,
    onClose:async () => {
      if (activeEditor !== session) return;
      dismissEditor();
      await showProject(project); schedule();
    }});
  // Read the selected original while the drawing tools load. The bridge handles any error.
  session.initialLoad = session.load();
  session.initialLoad.catch(() => {});
  activeEditor = session;
  window.arkEditor = session;
  const frame = preparedFrame || makeDrawingFrame();
  preparedFrame = undefined;
  frame.title = (item.label || item.name) + ' 作図・現場記録';
  const workbench = byId('drawing-workbench');
  workbench.inert = false;
  workbench.hidden = false;
  if (!frame.isConnected) byId('drawing-frame').replaceChildren(frame);
  frame.contentWindow?.dispatchEvent(new Event('ark-open-drawing'));
}

function drawRow(list,store,project,item,index,drawings) {
  const wrap = document.createElement('div'); wrap.className = 'drawing-row';
  const open = document.createElement('button'); open.type = 'button'; open.textContent = item.label || item.name;
  const hint = document.createElement('small'); hint.textContent = [item.group,'開いて書き込む'].filter(Boolean).join(' · ');
  open.append(hint);
  open.onclick = () => openDrawing(store,project,item).catch(e => message(explain(e),true));
  const options = document.createElement('details'), summary = document.createElement('summary');
  summary.textContent = '図面の操作'; options.append(summary);
  const action = (name,work) => {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = name;
    button.onclick = async () => {
      if (store !== local || busy) return;
      try { await work(); if (store === local) await showProject(project); schedule(); } catch(e) { message(explain(e),true); }
    };
    options.append(button);
  };
  action('原本をダウンロード',() => saveCopy(store,item));
  action('名前を変更',async () => {
    const name = prompt('図面の表示名',item.label || item.name)?.trim();
    if (name) await labelDrawing(store,project.id,item.hash,'label',name);
  });
  action('グループを変更',async () => {
    const group = prompt('グループ名',item.group || '');
    if (group !== null) await labelDrawing(store,project.id,item.hash,'group',group.trim());
  });
  if (index && (drawings[index-1].group || '') === (item.group || '')) action('ひとつ上へ',async () => {
    const previous = drawings[index-1], above = drawings[index-2];
    const upper = previous.position ?? previous.created;
    const lower = above && above.group === previous.group ? (above.position ?? above.created) : upper - 2048;
    if (upper - lower > 0.01) await labelDrawing(store,project.id,item.hash,'position',(upper+lower)/2);
    else {
      const ordered = [...drawings]; [ordered[index-1],ordered[index]] = [ordered[index],ordered[index-1]];
      for (const [n,d] of ordered.entries()) await labelDrawing(store,project.id,d.hash,'position',(n+1)*1024);
    }
  });
  wrap.append(open,options); row(list,wrap);
}

function reportCase(store,project,text,error=false) {
  if (store !== local) return;
  const previous = caseNotice && byId('case-status-' + caseNotice.id);
  if (previous) previous.textContent = '';
  caseNotice = {id:project.id,text,error};
  const status = byId('case-status-' + project.id);
  if (status) {
    status.textContent = text;
    status.classList.toggle('error',error);
  }
}

function openAccount(project) {
  if (busy) return;
  guestImportId = !user && project ? project.id : undefined;
  message(project ? '「' + project.name + '」の原本写真を送信するには、ログイン後にこの案件をアカウントにコピーしてください。' : '',false,'auth-message');
  byId('account-dialog').showModal();
  (user ? byId('account-close') : byId('email')).focus();
}

function chooseDeviceOriginals(project,count) {
  const dialog=byId('original-review');
  byId('original-review-title').textContent='この端末の原本を消しますか？';
  byId('original-review-info').textContent='「'+project.name+'」の原本 '+count+'件をクラウドで照合しました。軽い写真はこの端末に、原本はクラウドに残ります。';
  dialog.returnValue='keep';
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='release'),{once:true});
    dialog.showModal();
    byId('keep-originals').focus();
  });
}

async function sendOriginals(store,project) {
  if (!project || store !== local || busy) return;
  if (!store.owner) { openAccount(project); return; }
  if (!navigator.onLine) { reportCase(store,project,'原本の送信はオンラインで行ってください。',true); return; }
  lock(true);
  try {
    const api=await apiFor(store.owner);
    const checkActive=()=>{ if (store!==local || !navigator.onLine) throw new Error('接続またはアカウントが変わりました。'); };
    await sendProjectOriginals({api,store,project,editingProject,checkActive,
      status:text=>reportCase(store,project,text),
      approveSend:count=>confirm('「'+project.name+'」の原本写真 '+count+'件を送信しますか？'),
      chooseRelease:count=>chooseDeviceOriginals(project,count)});
  } catch(e) { reportCase(store,project,explain(e),true); }
  finally { lock(false); }
}

async function purgeProject(api,store,project) {
  return store.owner ? confirmCloudCasePurge({api,store,project}) : confirmLocalCasePurge({api,store,project});
}

async function deleteListedProject(store,project) {
  if (busy || store !== local) return;
  lock(true);
  try {
    const api = store.owner ? await apiFor(store.owner) : null;
    if (store !== local) return;
    const result = await purgeProject(api,store,project);
    if (result.cancelled || store !== local) return;
    await showHome();
    message('「' + project.name + '」を削除しました。');
  } catch(e) { reportCase(store,project,explain(e),true); }
  finally { lock(false); }
}

function showOriginalActions(store,project,assets) {
  const panel = byId('original-actions');
  panel.replaceChildren();
  const originals = assets.filter(a => a.kind === 'photo' || a.kind === 'original');
  if (!store.owner || !originals.length) return;
  const section = document.createElement('details'), summary=document.createElement('summary');
  summary.textContent = '写真原本の整理'; section.append(summary);
  const run = (name,job) => {
    const b = document.createElement('button'); b.type='button'; b.textContent=name; b.className='secondary';
    b.onclick=async () => {
      if (busy || store!==local || selected?.id!==project.id) return;
      lock(true);
      try {
        const api = await apiFor(store.owner);
        if (store !== local || selected?.id !== project.id) return;
        const result=await job(api);
        if (store !== local || selected?.id !== project.id) return;
        if (await isRetired(store,project.id)) await showHome(); else await showProject(project);
        if (result?.kept) message('軽い写真または他の参照を保護するため、端末の原本を残しました。');
      } catch(e) {message(explain(e),true);}
      finally {lock(false);}
    };
    section.append(b);
  };
  const choose=document.createElement('select');
  choose.setAttribute('aria-label','整理する写真原本');
  for (const [i,item] of originals.entries()) choose.add(new Option(item.name + ' · ' + item.hash.slice(0,8),i));
  section.append(choose);
  run('照合して端末の原本を削除',api => confirmLocalOriginalPurge({api,store,project,original:originals[choose.selectedIndex]}));
  run('PC保管済みのクラウド原本を削除',api => confirmCloudOriginalPurge({api,store,project,original:originals[choose.selectedIndex]}));
  panel.append(section);
}

async function conflictOptions(store,project,drawings,view) {
  const box=byId('edit-conflicts'); box.replaceChildren();
  for (const drawing of drawings) {
    const state=materialize(await store.records(project.id,drawing.hash));
    for (const conflict of getConflicts(state)) {
      if (view!==revision) return;
      const section=document.createElement('fieldset'),legend=document.createElement('legend');
      const path=conflict.path.join(' / ');
      legend.textContent=(drawing.label || drawing.name) + ' の同時編集 · ' + path;
      section.append(legend);
      for (const candidate of conflict.candidates) {
        const b=document.createElement('button'); b.className='secondary';
        const rendered=candidate.unset ? '削除' : typeof candidate.value==='string' ? candidate.value : JSON.stringify(candidate.value);
        b.textContent=candidate.device + '：' + rendered.slice(0,100);
        b.onclick=async () => {
          if (local!==store || !confirm(b.textContent+' を採用しますか？')) return;
          try {
            const fresh=materialize(await store.records(project.id,drawing.hash));
            const ops=resolveConflict(fresh,conflict,candidate.id,getDeviceName());
            await store.storeAssets([],ops.map(op => record(project.id,drawing.hash,{type:'edit',op},op.id)));
            await showProject(project); schedule();
          } catch(e) {message(explain(e),true);}
        };
        section.append(b);
      }
      box.append(section);
    }
  }
}

function archiveView() {
  unmountArchive?.();
  const store = local;
  async function update(projectId) {
    if (store !== local) throw new Error('アカウントが切り替わりました。');
    if (store.owner && navigator.onLine) await syncData(await apiFor(store.owner),store,projectId,editingProject);
  }
  unmountArchive = mountArchive(byId('archive-panel'),{
    owner:store.owner || '',
    projects:async () => {await update(); return store.projects();},
    list:async project => {await update(project); return projectFiles(store,project);},
    records:project => store.records(project),
    reportRows:async (project,rows) => (await preferredDrawings(store,project)).map(d => ({drawingName:d.label || d.name,state:materialize(rows.filter(r => r.drawing===d.hash)) || {shapes:[]}})),
    blob:async item => {
      const found=await store.fileFor(item.hash);
      if (found) return found;
      if (!store.owner || !navigator.onLine) throw new Error('原本のある端末から手動送信してください。');
      return downloadVerified(await apiFor(store.owner),store,item);
    },
    receipt:(project,item) => store.setMeta('pc/' + project + '/' + item.hash,{hash:item.hash,bytes:item.bytes,when:Date.now()}),
    caseReceipt:async (project,receipt) => publishArchiveReceipt(store.owner && navigator.onLine ? await apiFor(store.owner) : null,store,receipt),
    cloudCandidates:async (project,items)=>{
      if (store!==local || !store.owner || !navigator.onLine) return [];
      return archivedCloudOriginals({api:await apiFor(store.owner),store,project,originals:items});
    },
    releaseArchived:async (project,originals,manifestHash,verifyDisk,checkFolder)=>{
      const checkActive=()=>{
        checkFolder();
        if (local!==store || !navigator.onLine) throw new Error('接続またはアカウントが変わりました。');
      };
      return reviewCloudOriginals({api:await apiFor(store.owner),store,project,originals,manifestHash,
        verifyDisk,checkActive,approve:()=>true}); // Invoked only by the explicit, project-scoped delete button.
    },
    status:text => { if (local === store) message(text); }
  });
}

function subscribe(owner) {
  if (channel) { client.removeChannel(channel); channel = null; }
  if (!owner) return;
  const own = {event:'INSERT',schema:'public',filter:'owner_id=eq.' + owner};
  const current = client.channel('cases-' + owner);
  channel = current;
  current.on('postgres_changes',{...own,table:'ark_projects'},() => {
    if (local.owner === owner) schedule();
  }).on('postgres_changes',{...own,table:'ark_attachments'},event => {
    if (local.owner === owner && selected?.id === event.new.project_id) schedule();
  }).on('postgres_changes',{...own,table:'ark_records'},event => {
    if (local.owner === owner && selected?.id === event.new.project_id) schedule();
  }).on('postgres_changes',{...own,table:'ark_retirements'},() => {if (local.owner===owner) schedule();}).subscribe(status => {
    if (status === 'SUBSCRIBED' && channel === current) schedule();
  });
}
async function importOptions(requestedId) {
  const active = local, panel = byId('import-panel');
  panel.hidden = true;
  if (!user) return;
  const options = await guest.projects();
  if (local !== active || !options.length) return;
  const select = byId('import-case');
  select.replaceChildren();
  for (const p of options) select.add(new Option(p.name,p.id));
  panel.hidden = false;
  if (requestedId && options.some(p => p.id === requestedId)) {
    select.value = requestedId; panel.open = true;
    select.focus();
  }
}
byId('import-now').onclick = async () => {
  if (busy || !user) return;
  const target = local;
  const id = byId('import-case').value;
  lock(true);
  try {
    const project = (await guest.projects()).find(p => p.id === id);
    if (!project) throw new Error('取り込み元の案件を開けません。');
    await target.storeProject(project);
    for (const item of await guest.attachments(id)) {
      if (target !== local) return;
      const blob = await guest.fileFor(item.hash);
      if (!blob) throw new Error('原本が見つかりません。' + item.name);
      await target.attach(id,item.kind,blob,item);
    }
    if (target !== local) return;
    await target.storeAssets([],await guest.records(id));
    await showProject(project); message('案件を取り込みました。');
    schedule();
  } catch (e) { message(explain(e),true); }
  finally { lock(false); }
};
const home = byId('home'), detail = byId('detail');

function message(text = '', isError = false, id = 'message') {
  byId(id).textContent = text;
  byId(id).classList.toggle('error', isError);
}
function explain(error) {
  if (error?.name === 'QuotaExceededError') return 'この端末の空き容量が不足しています。';
  if (/invalid login credentials/i.test(error?.message)) return 'メールアドレスとパスワードを確認してください。';
  if (/email not confirmed/i.test(error?.message)) return '受信メールで登録を確認してからログインしてください。';
  if (/failed to fetch|load failed|network/i.test(error?.message)) return '通信状態を確認してください。';
  return error?.message || '処理を完了できませんでした。';
}
function row(list, content, empty = false) {
  const li = document.createElement('li');
  if (empty) li.className = 'empty';
  li.append(content); list.append(li);
}
function lock(value) {
  busy = value;
  for (const id of ['back','drawings','photos','keep-files','sign-out','account-toggle','import-now','add-open','add-cancel','add-submit']) byId(id).disabled = value;
  for (const button of byId('projects').querySelectorAll('button')) button.disabled = value;
}
function setSyncState(text,attention=false) {
  byId('sync-state').textContent = text;
  const alert = byId('sync-alert');
  alert.hidden = !attention;
  alert.textContent = attention ? text : '';
}
function accountView() {
  byId('who').textContent = user?.email || '端末専用';
  byId('account-toggle').textContent = byId('account-title').textContent = user ? 'アカウント' : 'ログイン';
  byId('sign-out').hidden = byId('sync-now').hidden = !user;
  byId('keep-files').hidden = !user || !selected;
  byId('auth-form').hidden = Boolean(user);
  setSyncState(user ? '端末に保存してから同期します。' : '端末専用の案件はこのブラウザーに保存されます。');
}
async function showHome() {
  if (preparedFrame) dismissEditor();
  const view = ++revision;
  selected = undefined; detail.hidden = true; home.hidden = false;
  byId('projects').replaceChildren();
  const store = local;
  const items = await activeProjects(store,await store.projects());
  if (view !== revision || store !== local) return;
  const list = byId('projects');
  const counts = new Map();
  for (const p of items) counts.set(p.name,(counts.get(p.name) || 0) + 1);
  for (const item of items.sort((a,b) => b.created - a.created)) {
    const li = document.createElement('li');
    const line = document.createElement('div'); line.className = 'project-line';
    const open = document.createElement('button'); open.type = 'button'; open.className = 'project-open';
    open.textContent = item.name;
    if (counts.get(item.name) > 1) {
      const note = document.createElement('small');
      note.textContent = new Date(item.created).toLocaleString('ja-JP') + ' · ' + item.id.slice(0,6);
      open.append(note);
    }
    open.onclick = () => {
      if (busy || store !== local) return;
      message(); showProject(item).catch(e => message(explain(e),true)); schedule();
    };
    const actions = document.createElement('div'); actions.className = 'project-actions';
    const send = document.createElement('button'); send.type = 'button'; send.className = 'project-send';
    send.textContent = '写真をクラウドへ'; send.onclick = () => sendOriginals(store,item);
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'project-delete';
    remove.textContent = '削除'; remove.onclick = () => deleteListedProject(store,item);
    actions.setAttribute('role','group'); actions.setAttribute('aria-label',open.textContent + 'の操作');
    actions.append(send,remove); line.append(open,actions);
    const status = document.createElement('p'); status.className = 'project-status';
    status.id = 'case-status-' + item.id; status.setAttribute('role','status');
    if (caseNotice?.id === item.id) {
      status.textContent = caseNotice.text; status.classList.toggle('error',caseNotice.error);
    }
    for (const button of [open,send,remove]) button.disabled = busy;
    li.append(line,status); list.append(li);
  }
  if (!items.length) row(list,'保存した案件はまだありません。',true);
  const held=await heldProjects(local);
  if(view!==revision) return;
  const panel=byId('held-cases'); panel.replaceChildren();
  const captured=local;
  for (const p of held) {
    const note=document.createElement('p'); note.textContent=p.name + '：別端末で削除されました。この端末の記録を会社PCに保管できます。';
    const button=document.createElement('button'); button.className='secondary'; button.textContent='PC保管後に端末を整理';
    button.onclick=async()=>{try{await confirmLocalCasePurge({api:captured.owner ? await apiFor(captured.owner):null,store:captured,project:p}); if(local===captured) await showHome();}catch(e){message(explain(e),true);}};
    note.append(document.createElement('br'),button); panel.append(note);
  }
  byId('cleanup-retry').hidden=!local.owner;
}
async function fetchOriginal(store, item) {
  const cached = await store.fileFor(item.hash);
  if (cached) return cached;
  if (!navigator.onLine) throw new Error('原本はクラウドにあります。オンラインで取り込んでください。');
  return obtainFile(store.owner ? await apiFor(store.owner) : null, store, item);
}
async function saveCopy(store, item) {
  const file = await fetchOriginal(store,item);
  if (store !== local) return;
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url; link.download = item.name;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url),60000);
}
async function showProject(project) {
  const view = ++revision;
  byId('original-actions').replaceChildren();
  selected = project; home.hidden = true; detail.hidden = false;
  byId('keep-files').hidden = !user; byId('title').textContent = project.name;
  const store = local;
  const items = await store.attachments(project.id);
  if (view !== revision || store !== local) return;
  const drawings = await preferredDrawings(store,project.id);
  if (view !== revision || store !== local) return;
  const plans = byId('pdf-list'); plans.replaceChildren();
  drawings.forEach((item,i) => drawRow(plans,store,project,item,i,drawings));
  if (drawings.length) prepareDrawingFrame();
  else {
    if (preparedFrame) dismissEditor();
    row(plans,'図面はまだありません。',true);
  }
  const photos = byId('photo-list'); photos.replaceChildren();
  const images = items.filter(a => a.kind === 'preview' || a.kind === 'photo').sort((a,b) => a.created-b.created);
  for (const item of images) {
    const button = document.createElement('button'); button.textContent = item.name;
    button.onclick = () => saveCopy(store,item).catch(e => message(explain(e),true)); row(photos,button);
  }
  if (!images.length) row(photos,'写真はまだありません。',true);
  showOriginalActions(store,project,items);
  const conflictPanel=byId('edit-conflicts');conflictPanel.replaceChildren();
  if (store.owner && drawings.length) {
    const check=document.createElement('button'); check.type='button'; check.className='secondary'; check.textContent='同時編集の候補を確認';
    check.onclick=async()=>{try{await conflictOptions(store,project,drawings,view);if(view===revision && !conflictPanel.childElementCount)message('採用する値を選ぶ項目はありません。');}catch(e){message(explain(e),true);}};
    conflictPanel.append(check);
  }

}
function schedule() {
  clearTimeout(timer);
  if (user) timer = setTimeout(runSync,250);
}
async function runSync() {
  if (!user) return;
  if (syncing) { requested = true; return; }
  if (!navigator.onLine) { setSyncState('オフライン・接続が戻ると同期します。',true); return; }
  syncing = true;
  const store = local, id = selected?.id;
  setSyncState('同期中…');
  try {
    const previous = id && await store.meta('cursor/' + id);
    const deferred = await syncData(await apiFor(store.owner),store,id,editingProject);
    if (local === store && deferred.has(id) && editingProject() === id) {
      setSyncState('この案件はクラウドで削除済みです。作図を終えて図面を閉じると、端末の追加記録をPCに保管できます。',true);
      return;
    }
    if (local !== store) return;
    if (id && await isRetired(store,id) && selected?.id===id) {
      const frame=byId('drawing-frame').querySelector('iframe');
      await frame?.contentWindow?.ArkField?.settled?.();
      dismissEditor(); await showHome(); message('この案件は削除されました。未送信の記録は会社PCへの保管で確認できます。'); return;
    }
    if (activeEditor && previous !== await store.meta('cursor/' + id)) await activeEditor.refresh();
    if (!activeEditor && !busy && selected?.id === id) {
      if (selected) await showProject(selected); else await showHome();
    }
    const n = (await store.pending()).length;
    if (local === store) setSyncState(n ? '送信待ち ' + n + '件' :
      '同期済み ' + new Date().toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'}),Boolean(n));
  } catch (e) {
    if (store === local) setSyncState('同期を完了できませんでした。' + explain(e),true);
  } finally {
    syncing = false;
    if (requested) { requested = false; schedule(); }
  }
}
async function chooseAccount(next) {
  if (next?.id === user?.id) { if (next) { if (!channel) subscribe(next.id); schedule(); } return; }
  if (activeEditor) {
    const frame = byId('drawing-frame').querySelector('iframe');
    await frame?.contentWindow?.ArkField?.settled?.();
    dismissEditor();
  }
  const requestedId = !user && next ? guestImportId : undefined;
  guestImportId = undefined; caseNotice = undefined;
  for (const id of ['account-dialog','add-dialog']) if (byId(id).open) byId(id).close();
  ++revision; selected = undefined;
  user = next ? {id:next.id,email:next.email} : null;
  if (user) localStorage.setItem(rememberedKey,JSON.stringify(user)); else localStorage.removeItem(rememberedKey);
  local = new DeviceStore(user?.id);
  byId('pdf-list').replaceChildren(); byId('photo-list').replaceChildren();
  byId('password').value = '';
  message(); message('',false,'auth-message'); accountView();
  if (byId('original-review').open) byId('original-review').close('keep');
  archiveView(); subscribe(user?.id); await Promise.all([showHome(),importOptions(requestedId)]); schedule();
}
auth.onAuthStateChange((event,session) => {
  const epoch = ++authEpoch;
  setTimeout(() => {
    if (epoch !== authEpoch) return;
    if (session?.user) chooseAccount(session.user).catch(e => message(explain(e),true));
    else if (event === 'SIGNED_OUT' || (event === 'INITIAL_SESSION' && navigator.onLine)) {
      chooseAccount(null).catch(e => message(explain(e),true));
    }
  },0);
});
byId('account-toggle').onclick = () => openAccount();
byId('account-close').onclick = () => byId('account-dialog').close();
byId('account-dialog').onclose = () => { guestImportId = undefined; };
byId('add-open').onclick = () => {
  if (busy) return;
  byId('project-form').reset(); message('',false,'add-message');
  byId('add-dialog').showModal(); byId('name').focus();
};
byId('add-cancel').onclick = () => byId('add-dialog').close();
byId('add-dialog').oncancel = event => { if (busy) event.preventDefault(); };
byId('auth-form').onsubmit = async event => {
  event.preventDefault();
  const registering = event.submitter?.value === 'signup';
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  const credentials = {email:byId('email').value.trim(),password:byId('password').value};
  for (const b of buttons) b.disabled = true;
  message('通信中…',false,'auth-message');
  try {
    const res = registering ? await auth.signUp({...credentials,options:{emailRedirectTo:location.origin + '/'}}) :
      await auth.signInWithPassword(credentials);
    if (res.error) throw res.error;
    if (res.data.session) await chooseAccount(res.data.session.user);
    byId('password').value = '';
    message(res.data.session ? 'ログインしました。' : '確認メールを開き、この画面からログインしてください。',false,'auth-message');
  } catch (e) { message(explain(e),true,'auth-message'); }
  finally { for (const b of buttons) b.disabled = false; }
};
byId('sign-out').onclick = async () => {
  try {
    const pending = await local.pending();
    if (pending.length && !confirm('送信待ちが ' + pending.length + '件あります。同じアカウントで再ログインすると送信できます。ログアウトしますか？')) return;
    const {error} = await auth.signOut({scope:'local'});
    if (error) throw error;
    await chooseAccount(null);
  } catch (e) { message(explain(e),true,'auth-message'); }
};
byId('project-form').onsubmit = async event => {
  event.preventDefault();
  const name = byId('name').value.trim(), store = local;
  if (busy) return;
  if (!name) { message('案件名を入力してください。',true,'add-message'); byId('name').focus(); return; }
  lock(true);
  try {
    const project = await store.createProject(name);
    if (store !== local) return;
    byId('add-dialog').close(); byId('name').value = ''; await showProject(project);
    message('この端末に案件を保存しました。'); schedule();
  } catch (e) { message(explain(e),true,'add-message'); }
  finally { lock(false); }
};
byId('back').onclick = () => { message(); showHome().catch(e => message(explain(e),true)); schedule(); };
for (const [id,kind] of [['drawings','pdf'],['photos','photo']]) {
  byId(id).onchange = async event => {
    if (busy || !selected) return;
    const files = Array.from(event.target.files); event.target.value = '';
    if (!files.length) return;
    lock(true);
    const project = selected, store = local;
    let added = 0, skipped = 0, failed = '';
    try {
      for (const file of files) {
        if (store !== local) break;
        message('保存中… ' + file.name);
        if (kind === 'photo') {
          await storePhoto(store,project.id,'@case',crypto.randomUUID(),file,{name:file.name});
          added++;
        } else {
          const type = /\.dxf$/i.test(file.name) ? 'dxf' : 'pdf';
          if (await store.attach(project.id,type,file)) added++; else skipped++;
        }
      }
    } catch (e) { failed = explain(e); }
    try {
      if (local !== store) return;
      await showProject(project);
      message('端末に保存 ' + added + '件 ／ 登録済み ' + skipped + '件' + (failed ? ' ／ 残り ' + (files.length-added-skipped) + '件。' + failed : ''),Boolean(failed));
      schedule();
    } catch (e) { message(explain(e),true); }
    finally { lock(false); }
  };
}
byId('keep-files').onclick = async () => {
  if (busy || !selected) return;
  const store = local, project = selected;
  lock(true);
  try {
    if (navigator.onLine) await syncData(await apiFor(store.owner),store,project.id,editingProject);
    const items = (await store.attachments(project.id)).filter(a => ['pdf','dxf','raster','preview'].includes(a.kind));
    let done = 0;
    for (const item of items) {
      if (local !== store) return;
      await fetchOriginal(store,item);
      message('取り込み ' + (++done) + ' / ' + items.length + '件');
    }
    if (local !== store) return;
    await showProject(project);
    message(items.length + '件の図面・軽量写真をこの端末で使用できます。');
  } catch (e) { message(explain(e),true); }
  finally { lock(false); }
};
byId('cleanup-retry').onclick=async()=>{
  const store=local;
  try { const count=await resumeCloudCleanup(await apiFor(store.owner),store);
    message(count ? '中断していた原本の整理を再開しました。' : '再開する原本の整理はありません。');
  } catch(e){message(explain(e),true);}
};
byId('sync-now').onclick = runSync;
window.addEventListener('online',schedule);
window.addEventListener('offline',() => { if (user) setSyncState('オフライン・端末に保存します。',true); });
document.addEventListener('visibilitychange',() => { if (!document.hidden) schedule(); });
archiveView(); accountView(); importOptions().catch(e => message(explain(e),true)); showHome().catch(e => message(explain(e),true));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js',{updateViaCache:'none'}).catch(() => message('オフライン起動の準備に失敗しました。',true));
