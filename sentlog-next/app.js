import { projects, createProject, attachments, fileFor, attach } from './storage.js';

const byId = id => document.getElementById(id);
let selected;
let busy = false;
let revision = 0;

function message(text = '', isError = false) {
  byId('message').textContent = text;
  byId('message').classList.toggle('error', isError);
}

function problem(error) {
  const text = error.name === 'QuotaExceededError' ? 'このブラウザーの保存容量が不足しています。' : error.message;
  message(text || '保存先を確認できませんでした。', true);
}

function row(list, content, empty = false) {
  const li = document.createElement('li');
  if (empty) li.className = 'empty';
  li.append(content);
  list.append(li);
}

async function showHome() {
  const view = ++revision;
  selected = undefined;
  byId('detail').hidden = true;
  byId('home').hidden = false;
  const items = await projects();
  if (view !== revision) return;
  const list = byId('projects');
  list.replaceChildren();
  for (const item of items.sort((a, b) => b.created - a.created)) {
    const button = document.createElement('button');
    button.textContent = item.name;
    button.onclick = () => { message(); showProject(item).catch(problem); };
    row(list, button);
  }
  if (!items.length) row(list, '保存した案件はまだありません。', true);
}

async function saveCopy(item) {
  const file = await fileFor(item.hash);
  if (!file) throw new Error('保存したファイルを読み出せませんでした。');
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = item.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function showProject(project) {
  const view = ++revision;
  selected = project;
  byId('home').hidden = true;
  byId('detail').hidden = false;
  byId('title').textContent = project.name;
  const items = await attachments(project.id);
  if (view !== revision) return;
  for (const [kind, id, empty] of [['pdf','pdf-list','図面はまだありません。'], ['photo','photo-list','写真はまだありません。']]) {
    const list = byId(id);
    list.replaceChildren();
    const group = items.filter(item => item.kind === kind).sort((a,b) => a.created-b.created);
    for (const item of group) {
      const button = document.createElement('button');
      button.textContent = item.name;
      button.title = '保存した原本をダウンロード';
      button.onclick = () => saveCopy(item).catch(problem);
      row(list, button);
    }
    if (!group.length) row(list, empty, true);
  }
}

byId('project-form').onsubmit = async event => {
  event.preventDefault();
  const name = byId('name').value.trim();
  if (!name || busy) return;
  busy = true;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const project = await createProject(name);
    byId('name').value = '';
    await showProject(project);
    message('この端末に案件を保存しました。');
  } catch (error) { problem(error); }
  finally { busy = false; button.disabled = false; }
};

byId('back').onclick = () => { message(); showHome().catch(problem); };
for (const [id, kind] of [['drawings','pdf'],['photos','photo']]) {
  byId(id).onchange = async event => {
    if (busy || !selected) return;
    const files = Array.from(event.target.files);
    event.target.value = '';
    if (!files.length) return;
    busy = true;
    const project = selected;
    const controls = ['back','drawings','photos'].map(byId);
    controls.forEach(control => { control.disabled = true; });
    let added = 0;
    let skipped = 0;
    let failed = '';
    try {
      for (const file of files) {
        message('保存中… ' + file.name);
        if (await attach(project.id, kind, file)) added += 1;
        else skipped += 1;
      }
    } catch (error) {
      failed = error.name === 'QuotaExceededError' ? '保存容量が不足しています。' : (error.message || '保存が中断されました。');
    }
    try {
      await showProject(project);
      message('保存 ' + added + '件 ／ 登録済み ' + skipped + '件' + (failed ? '\n残り ' + (files.length-added-skipped) + '件は保存できませんでした。' + failed : ''), Boolean(failed));
    } catch (error) { problem(error); }
    finally { busy = false; controls.forEach(control => { control.disabled = false; }); }
  };
}
showHome().catch(problem);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {
    if (!byId('message').textContent) message('オフラインでの再起動を準備できませんでした。', true);
  });
}
