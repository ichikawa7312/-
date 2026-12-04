// Keep the original command nodes and drawing handlers when arranging the phone workspace.
(() => {
  if (!document.documentElement.classList.contains('sentlog-phone')) return;
  const byId=id=>document.getElementById(id);
  const bar=byId('sentlogDrawingToolbar'), header=document.querySelector('header');
  const modeSwitch=bar?.querySelector('.sl-memo-switch');
  if (!modeSwitch || !header || !byId('memoPdfBtn') || !byId('slDisplayFilterBtn')) return;
  const back=byId('navBackBtn'), sidebar=byId('sidebar'), settings=byId('mobileSidebarBtn');
  const button=(id,label)=>{
    const node=document.createElement('button');
    node.type='button'; node.id=id; node.textContent=label;
    return node;
  };

  const more=button('phoneMore','その他');
  more.setAttribute('aria-haspopup','dialog');
  more.setAttribute('aria-controls','phoneCommands');
  more.setAttribute('aria-expanded','false');
  back.textContent='‹';
  back.setAttribute('aria-label','図面一覧に戻る');
  back.title='図面一覧に戻る';
  byId('damageModeBtn').textContent='変状';
  byId('memoModeBtn').textContent='メモ';
  header.append(modeSwitch,more);

  const menu=document.createElement('dialog');
  menu.id='phoneCommands';
  menu.setAttribute('aria-labelledby','phoneCommandsTitle');
  const top=document.createElement('div'), caption=document.createElement('strong'), context=document.createElement('p');
  top.className='phone-commands-heading'; caption.id='phoneCommandsTitle'; caption.textContent='図面の操作';
  const close=button('phoneCommandsClose','閉じる');
  top.append(caption,close);
  const commands=document.createElement('div'); commands.className='phone-commands-grid';
  menu.append(top,context,commands);
  const undo=byId('undoBtn'), history=bar.querySelector('.sl-tool-history');
  history.before(undo);
  settings.textContent='図面・倍率';
  byId('memoPdfBtn').textContent='このページのPDF';
  commands.append(settings,byId('memoVisibilityBtn'),byId('memoEditBtn'),byId('memoPdfBtn'),
    byId('slDisplayFilterBtn'),byId('redoBtn'));
  const narrow=matchMedia('(max-width:319px)');
  const placeUndo=()=>{
    if (narrow.matches) commands.insertBefore(undo,byId('redoBtn'));
    else history.before(undo);
  };
  placeUndo();
  narrow.addEventListener('change',placeUndo);
  menu.append(byId('slDisplayFilterStatus'),byId('sentlogToolStatus'));
  bar.append(menu);
  // The camera tool mounts when the current drawing has finished opening.
  const moveTrace=()=>{
    const trace=byId('slAutoTraceButton');
    if (trace && !commands.contains(trace)) commands.append(trace);
  };
  moveTrace();
  Promise.resolve(window.sentlogAppReady).then(moveTrace);
  const sidebarClose=button('phoneSidebarClose','図面設定を閉じる');
  sidebar.prepend(sidebarClose);
  sidebarClose.onclick=()=>{sidebar.classList.remove('open');more.focus();};
  more.onclick=()=>{
    context.textContent=byId('headerTitle').textContent;
    menu.showModal(); more.setAttribute('aria-expanded','true'); close.focus();
  };
  menu.addEventListener('close',()=>more.setAttribute('aria-expanded','false'));
  close.onclick=()=>menu.close();
  menu.addEventListener('click',event=>{
    const target=event.target.closest('button');
    // Close first so the selected command can focus its own dialog or camera.
    if (target && commands.contains(target) && !target.disabled) menu.close();
    else if (event.target===menu) {
      const r=menu.getBoundingClientRect();
      if (event.clientX<r.left || event.clientX>=r.right || event.clientY<r.top || event.clientY>=r.bottom) menu.close();
    }
  },true);
  settings.addEventListener('click',()=>{if(sidebar.classList.contains('open')) sidebarClose.focus();});
  document.documentElement.classList.add('ark-phone-tools');
})();
