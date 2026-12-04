import { DeviceStore } from './storage.js';
import { auth, apiFor, client } from './account.js';
import { syncData, obtainFile } from './sync.js';

const byId = id => document.getElementById(id);
const rememberedKey = 'arukulog-last-account';
let user = null;
try { user = JSON.parse(localStorage.getItem(rememberedKey)); } catch {}
let local = new DeviceStore(user?.id);
let selected, busy = false, revision = 0;
let syncing = false, requested = false, timer;
let authEpoch = 0;
let channel;
const guest = new DeviceStore();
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
  }).subscribe(status => {
    if (status === 'SUBSCRIBED' && channel === current) schedule();
  });
}
async function importOptions() {
  const active = local, panel = byId('import-panel');
  panel.hidden = true;
  if (!user) return;
  const options = await guest.projects();
  if (local !== active || !options.length) return;
  const select = byId('import-case');
  select.replaceChildren();
  for (const p of options) select.add(new Option(p.name,p.id));
  panel.hidden = false;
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
  for (const id of ['back','drawings','photos','keep-files','sign-out','account-toggle','import-now']) byId(id).disabled = value;
}
function accountView() {
  byId('who').textContent = user?.email || '端末専用';
  byId('account-toggle').hidden = Boolean(user);
  byId('sign-out').hidden = byId('sync-now').hidden = !user;
  byId('keep-files').hidden = !user || !selected;
  if (user) byId('auth-form').hidden = true;
  byId('sync-state').textContent = user ? '端末に保存してから同期します。' : '端末専用の案件はこのブラウザーに保存されます。';
}
async function showHome() {
  const view = ++revision;
  selected = undefined; detail.hidden = true; home.hidden = false;
  byId('projects').replaceChildren();
  const items = await local.projects();
  if (view !== revision) return;
  const list = byId('projects');
  for (const item of items.sort((a,b) => b.created - a.created)) {
    const button = document.createElement('button'); button.textContent = item.name;
    button.onclick = () => {
      if (busy) return;
      message(); showProject(item).catch(e => message(explain(e),true)); schedule();
    };
    row(list, button);
  }
  if (!items.length) row(list,'保存した案件はまだありません。',true);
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
  selected = project; home.hidden = true; detail.hidden = false;
  byId('keep-files').hidden = !user; byId('title').textContent = project.name;
  const store = local;
  const items = await store.attachments(project.id);
  if (view !== revision || store !== local) return;
  for (const [kind,id,empty] of [['pdf','pdf-list','図面はまだありません。'],['photo','photo-list','写真はまだありません。']]) {
    const list = byId(id); list.replaceChildren();
    const group = items.filter(item => item.kind === kind).sort((a,b) => a.created-b.created);
    for (const item of group) {
      const button = document.createElement('button');
      button.textContent = item.name; button.title = '原本をダウンロード';
      button.onclick = () => saveCopy(store,item).catch(e => message(explain(e),true));
      row(list,button);
    }
    if (!group.length) row(list,empty,true);
  }
}
function schedule() {
  clearTimeout(timer);
  if (user) timer = setTimeout(runSync,250);
}
async function runSync() {
  if (!user) return;
  if (syncing) { requested = true; return; }
  if (!navigator.onLine) { byId('sync-state').textContent = 'オフライン・接続が戻ると同期します。'; return; }
  syncing = true;
  const store = local, id = selected?.id;
  byId('sync-state').textContent = '同期中…';
  try {
    await syncData(await apiFor(store.owner),store,id);
    if (local !== store) return;
    if (!busy && selected?.id === id) {
      if (selected) await showProject(selected); else await showHome();
    }
    const n = (await store.pending()).length;
    if (local === store) byId('sync-state').textContent = n ? '送信待ち ' + n + '件' :
      '同期済み ' + new Date().toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit'});
  } catch (e) {
    if (store === local) byId('sync-state').textContent = '同期を完了できませんでした。' + explain(e);
  } finally {
    syncing = false;
    if (requested) { requested = false; schedule(); }
  }
}
async function chooseAccount(next) {
  if (next?.id === user?.id) { if (next) { if (!channel) subscribe(next.id); schedule(); } return; }
  ++revision; selected = undefined;
  user = next ? {id:next.id,email:next.email} : null;
  if (user) localStorage.setItem(rememberedKey,JSON.stringify(user)); else localStorage.removeItem(rememberedKey);
  local = new DeviceStore(user?.id);
  byId('pdf-list').replaceChildren(); byId('photo-list').replaceChildren();
  byId('password').value = '';
  message(); message('',false,'auth-message'); accountView();
  subscribe(user?.id); await Promise.all([showHome(),importOptions()]); schedule();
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
byId('account-toggle').onclick = () => {
  const form = byId('auth-form');
  form.hidden = !form.hidden;
  byId('account-toggle').setAttribute('aria-expanded',String(!form.hidden));
  if (!form.hidden) byId('email').focus();
};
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
  if (!name || busy) return;
  const button = event.currentTarget.querySelector('button'); button.disabled = true;
  lock(true);
  try {
    const project = await store.createProject(name);
    if (store !== local) return;
    byId('name').value = ''; await showProject(project);
    message('この端末に案件を保存しました。'); schedule();
  } catch (e) { message(explain(e),true); }
  finally { lock(false); button.disabled = false; }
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
        if (await store.attach(project.id,kind,file)) added++; else skipped++;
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
    if (navigator.onLine) await syncData(await apiFor(store.owner),store,project.id);
    const items = await store.attachments(project.id);
    let done = 0;
    for (const item of items) {
      if (local !== store) return;
      await fetchOriginal(store,item);
      message('取り込み ' + (++done) + ' / ' + items.length + '件');
    }
    if (local !== store) return;
    await showProject(project);
    message(items.length + '件の原本をこの端末で使用できます。');
  } catch (e) { message(explain(e),true); }
  finally { lock(false); }
};
byId('sync-now').onclick = runSync;
window.addEventListener('online',schedule);
window.addEventListener('offline',() => { if (user) byId('sync-state').textContent = 'オフライン・端末に保存します。'; });
document.addEventListener('visibilitychange',() => { if (!document.hidden) schedule(); });
accountView(); importOptions().catch(e => message(explain(e),true)); showHome().catch(e => message(explain(e),true));
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => message('オフライン起動の準備に失敗しました。',true));
