/* SentlogDeviceProjectPurgePage 20261209-device-purge-1
 * A separate local-only maintenance page. No editor, sync or remote request is loaded.
 */
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const select = byId('purge-project');
  const name = byId('purge-name');
  const checked = byId('purge-pc-confirmed');
  const run = byId('purge-run');
  const status = byId('purge-status');
  const progress = byId('purge-progress');
  const back = byId('purge-back');
  let projects = [], busy = false, chosen = null, completed = false;
  const requested = new URL(location.href).searchParams.get('project') || '';
  function bytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GiB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MiB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
    return n.toLocaleString('ja-JP') + ' バイト';
  }
  function message(text, kind = '') { status.textContent = text; status.className = kind; }
  function canRun() { return !busy && !completed && chosen && checked.checked && name.value === chosen.name; }
  function controls() {
    select.disabled = busy || completed || projects.length === 0;
    name.disabled = busy;
    checked.disabled = busy;
    run.disabled = !canRun();
    byId('purge-busy-help').hidden = !busy;
    byId('purge-retry').disabled = busy;
    byId('purge-next').disabled = busy;
    if (busy) { back.setAttribute('aria-disabled', 'true'); back.tabIndex = -1; }
    else { back.removeAttribute('aria-disabled'); back.removeAttribute('tabindex'); }
  }
  function selectProject() {
    chosen = projects.find(p => String(p.localProjectId || p.id) === select.value) || null;
    name.value = ''; checked.checked = false; completed = false;
    byId('purge-confirmation').hidden = !chosen;
    byId('purge-project-name').textContent = chosen ? chosen.name : '';
    byId('purge-project-detail').textContent = chosen
      ? '図面 ' + Number(chosen.drawingCount || 0).toLocaleString('ja-JP') + ' 件 ／ 識別番号 ' + String(chosen.localProjectId || chosen.id)
      : '';
    run.textContent = chosen?.status === 'deleting' ? 'この案件の削除を再開する' : 'この端末から削除する';
    if (chosen?.status === 'deleting') message('この案件の削除は途中です。PCの控えと案件名を確認して、削除を再開してください。', 'pending');
    else if (chosen) message('まだ削除していません。PCの控えと案件名を確認してください。');
    controls();
  }
  async function load(preferred) {
    if (busy) return;
    busy = true; completed = false; controls();
    byId('purge-next').hidden = true;
    byId('purge-retry').hidden = true;
    byId('purge-complete-help').hidden = true;
    progress.textContent = '';
    message('この端末の案件を確認しています。まだ削除していません。');
    try {
      const api = window.SentlogDeviceProjectPurgeStore;
      if (!api || typeof api.inspect !== 'function' || typeof api.purge !== 'function') throw Error('削除機能の読み込みが完了していません。通信できる場所で画面を更新してください。');
      const result = await api.inspect();
      if (!result || !Array.isArray(result.projects)) throw Error('案件一覧の確認結果を読み取れませんでした。');
      projects = result.projects.filter(p => p && (p.localProjectId || p.id) && typeof p.name === 'string' && p.status !== 'deleted');
      select.replaceChildren();
      const first = document.createElement('option'); first.value = ''; first.textContent = projects.length ? '案件を選んでください' : 'この端末に削除できる案件はありません'; select.append(first);
      for (const p of projects) {
        const option = document.createElement('option');
        option.value = String(p.localProjectId || p.id);
        option.textContent = p.name + (p.status === 'deleting' ? '（削除の続き）' : '');
        select.append(option);
      }
      if (projects.some(p => String(p.localProjectId || p.id) === preferred)) select.value = preferred;
      busy = false; selectProject();
      if (!projects.length) message('この端末に削除できる案件はありません。いつも記録を開いているホーム画面アプリから操作しているか確認してください。');
      else if (!chosen) message('削除する案件を選んでください。まだ削除していません。');
    } catch (error) {
      chosen = null; projects = []; select.replaceChildren(); byId('purge-confirmation').hidden = true;
      message('確認を停止しました。\n' + (error?.message || String(error)), 'error');
      byId('purge-retry').hidden = false;
    } finally { busy = false; controls(); }
  }
  async function remove() {
    if (!canRun()) return;
    const target = { localProjectId: String(chosen.localProjectId || chosen.id), name: chosen.name };
    busy = true; controls();
    byId('purge-retry').hidden = true; byId('purge-next').hidden = true;
    message('選んだ案件の端末内データを削除しています。画面を開いたままお待ちください。');
    progress.textContent = '';
    try {
      const result = await window.SentlogDeviceProjectPurgeStore.purge({
        localProjectId: target.localProjectId, expectedName: target.name, confirmed: true,
        onProgress(update) {
          if (!update || typeof update !== 'object') return;
          if (update.message) message(String(update.message));
          const details = [];
          if (Number.isSafeInteger(update.processed) && update.processed >= 0) details.push('確認・処理済み ' + update.processed.toLocaleString('ja-JP') + ' 件');
          if (Number.isFinite(update.removedBytes) && update.removedBytes > 0) details.push('削除済み ' + bytes(update.removedBytes));
          progress.textContent = details.join(' ／ ');
        }
      });
      if (!result || result.completed !== true || result.status !== 'deleted') throw Error('削除完了を確認できませんでした。同じ案件の状態を確認し直してください。');
      completed = true;
      message('「' + target.name + '」のデータを、この端末から削除しました。', 'success');
      const summary = [];
      if (Number.isSafeInteger(result.removedFiles)) summary.push('ファイル ' + result.removedFiles.toLocaleString('ja-JP') + ' 件');
      if (Number.isSafeInteger(result.removedHistoryEntries)) summary.push('保存履歴 ' + result.removedHistoryEntries.toLocaleString('ja-JP') + ' 件');
      const amount = bytes(result.removedBytes); if (amount) summary.push('削除したデータ ' + amount);
      progress.textContent = summary.join(' ／ ');
      byId('purge-confirmation').hidden = true;
      byId('purge-next').hidden = false;
      byId('purge-complete-help').hidden = false;
    } catch (error) {
      message('削除完了を確認できず、処理を停止しました。\n' + (error?.message || String(error)) + '\n「状態を確認し直す」で、途中の削除を再開できます。', 'error');
      byId('purge-retry').hidden = false;
    } finally { busy = false; controls(); }
  }
  select.addEventListener('change', selectProject);
  name.addEventListener('input', controls);
  checked.addEventListener('change', controls);
  run.addEventListener('click', remove);
  byId('purge-retry').addEventListener('click', () => load(chosen ? String(chosen.localProjectId || chosen.id) : requested));
  byId('purge-next').addEventListener('click', () => load(''));
  back.addEventListener('click', event => { if (busy) event.preventDefault(); });
  window.addEventListener('beforeunload', event => { if (busy) { event.preventDefault(); event.returnValue = ''; } });
  void load(requested);
})();
