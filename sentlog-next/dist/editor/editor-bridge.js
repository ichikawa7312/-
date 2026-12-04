/* The classic drawing screen reads synchronously. The parent owns all durable
 * data, the account, and cloud access. Only the document in this iframe may
 * address the bound case. */
(() => {
  'use strict';

  const workspaceKey = 'surveyFieldNoteWorkspaceV1';
  const drawingPrefix = 'surveyFieldNoteDrawingV1:';
  const records = new Map();
  const subscribers = new Set();
  const queued = new Map();
  let host, session, initializing, activeKey, observed, shown, saving;
  let failed = null, remoteWaiting = false, generation = 0, watch = null;
  let refreshRunning = false, remoteCandidate, remoteHandler, interactive, signalReady;
  const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const changed = () => {
    for (const fn of subscribers) {
      try { fn(); } catch (err) { console.warn('Drawing notification',err); }
    }
  };
  const report = error => {
    const el = document.getElementById('errorBanner');
    if (el) {
      el.textContent = '端末への記録を確認できません。図面を開いたまま再試行してください。' +
        (error?.message || '');
      el.style.display = 'block';
    }
    const status = document.getElementById('saveStatus');
    if (status) status.textContent = '未保存';
  };
  const updateStatus = () => {
    const status = document.getElementById('saveStatus');
    if (status) status.textContent = failed ? '端末への保存待ち' : saving || queued.size ? '保存中…' : '端末に保存済み';
  };

  function drawingMeta(asset,order) {
    const snapshot = asset.state || {};
    return {
      ...asset,
      id:asset.hash, name:asset.label || asset.displayName || asset.name, fileName:asset.fileName || asset.name,
      groupId:asset.groupId || (asset.group ? 'ark-group:'+asset.group : asset.hash),
      groupName:asset.groupName || asset.group || asset.label || asset.displayName || asset.name,
      sheetName:asset.sheetName || asset.label || asset.displayName || asset.name,
      sheetOrder:order + 1, createdAt:asset.createdAt ?? asset.created,
      sourceType: snapshot.sourceType || (/\.dxf$/i.test(asset.name) ? 'dxf' : 'pdf'),
      pageCount: snapshot.pageCount || 1, shapeCount: snapshot.shapes?.length || 0,
      photoCount: (snapshot.shapes || []).reduce((sum,s) => sum + (s.photos?.length || 0),0)
    };
  }

  async function init() {
    if (initializing) return initializing;
    initializing = (async () => {
      if (location.hash === '#prepare' && window.parent !== window && !window.parent.arkEditor) {
        await new Promise(resolve => window.addEventListener('ark-open-drawing',resolve,{once:true}));
      }
      host = window.parent !== window && window.parent.arkEditor;
      if (!host) throw Error('案件の図面一覧から開いてください。');
      session = await (host.initialLoad || host.load());
      if (!session?.item?.hash || !session?.project?.id) throw Error('図面を特定できません。');
      const {project,item} = session;
      activeKey = drawingPrefix + item.hash;
      const assets = new Map((session.drawings || []).filter(a => a.hash).map(a => [a.hash,a]));
      assets.set(item.hash,{...assets.get(item.hash),...item,state:session.state});
      const sheets = [];
      for (const a of assets.values()) {
        const meta = drawingMeta(a,sheets.length);
        delete meta.state;
        sheets.push(meta);
        if (a.state) records.set(drawingPrefix+a.hash,JSON.stringify(a.state));
      }
      records.set(workspaceKey,JSON.stringify({projects:[{...project,drawings:sheets}]}));
      observed = copy(session.state) || {};
      shown = copy(observed);
      return session;
    })();
    return initializing;
  }

  function startDrain() {
    if (saving) return saving;
    if (!queued.size) return Promise.resolve();
    failed = null;
    saving = Promise.resolve().then(async () => {
      // Coalesce edits made while the previous commit was in flight. A failed
      // write keeps its original observed heads so retry cannot erase a peer.
      while (queued.size) {
        const [key,request] = queued.entries().next().value;
        queued.delete(key);
        try {
          if (key === activeKey) {
            const base = {...request.before};
            if (observed?._ark) base._ark = observed._ark;
            const saved = await host.save(base,request.after);
            observed = copy(saved?.observed || request.after);
            if (!queued.has(key)) {
              shown = {...shown};
              if (observed?._ark) shown._ark = observed._ark;
              records.set(key,JSON.stringify(shown));
            }
          } else if (key === workspaceKey) {
            await host.saveProjectPreferences(request.before,request.after);
          }
        } catch (err) {
          const following = queued.get(key);
          queued.set(key,{before:request.before,after:following?.after || request.after});
          failed = err;
          report(err);
          throw err;
        }
      }
    }).finally(() => {
      saving = null;
      updateStatus();
      if (!failed) {
        changed();
        void refresh();
      }
    });
    // The legacy record setter is synchronous. It cannot observe rejected
    // promises; export and close explicitly await settled() to surface a failure.
    saving.catch(() => {});
    updateStatus();
    return saving;
  }

  function enqueue(key,before,after) {
    const previous = queued.get(key);
    queued.set(key,{before:previous?.before || before,after});
    generation++;
    void startDrain();
  }

  function setItem(key,value) {
    if (!session) throw Error('図面の準備中です。');
    if (key !== workspaceKey && key !== activeKey)
      throw Error('この図面以外の記録は編集できません。');
    if (key === workspaceKey) {
      const oldProject = JSON.parse(records.get(key) || '{"projects":[]}').projects[0];
      const newProject = JSON.parse(value).projects.find(p => p.id === session.project.id);
      if (!newProject) throw Error('案件を特定できません。');
      records.set(key,value);
      if (!same(oldProject?.damageNamesV1,newProject.damageNamesV1)) {
        if (host.saveProjectPreferences) {
          enqueue(key,{damageNamesV1:oldProject?.damageNamesV1 || []},{damageNamesV1:newProject.damageNamesV1 || []});
        } else {
          // Compatibility for a host without project-wide preferences. Preserve
          // the custom catalogue in this drawing together with its annotations.
          if (typeof state !== 'undefined') {
            state.arkDamageNames = copy(newProject.damageNamesV1 || []);
            setItem(activeKey,JSON.stringify(state));
          }
        }
      }
      return;
    }
    const next = JSON.parse(value);
    if (shown?._ark) next._ark = shown._ark;
    if (same(shown,next)) return;
    const before = shown;
    shown = next;
    records.set(key,JSON.stringify(next));
    enqueue(key,before,next);
  }

  async function settled() {
    if (saving) await saving;
    if (failed) throw failed;
    if (queued.size) await startDrain();
  }

  function assertSafe() {
    if (failed) throw failed;
    if (saving || queued.size) throw Error('端末への保存が完了していません。');
  }

  function queueRemote(value) {
    remoteWaiting = true;
    generation++;
    remoteCandidate = value && !saving && !failed && !queued.size ? {value,generation} : null;
    return refresh();
  }

  async function refresh() {
    if (!remoteWaiting || !remoteHandler || refreshRunning || saving || failed || queued.size || interactive?.()) return;
    refreshRunning = true;
    const revision = generation;
    remoteWaiting = false;
    try {
      const canonical = remoteCandidate?.generation === revision ? remoteCandidate.value :
        (host.readState ? await host.readState(session.item.hash) : (await host.load()).state);
      if (revision !== generation || saving || queued.size || interactive?.()) {
        remoteWaiting = true;
        return;
      }
      if (canonical && !same(shown,canonical)) {
        const actual = remoteHandler(copy(canonical));
        shown = copy(actual || canonical);
        observed = copy(canonical);
        records.set(activeKey,JSON.stringify(shown));
        changed();
      }
    } catch (err) {
      remoteWaiting = true;
      console.warn('Drawing refresh',err);
    } finally {
      refreshRunning = false;
      if (generation !== revision && !interactive?.() && !saving && !queued.size && !failed)
        queueMicrotask(refresh);
    }
  }

  async function prepareExport(drawingIds) {
    await settled();
    for (const id of new Set(drawingIds)) {
      if (id === session.item.hash) continue;
      if (!session.drawings?.some(d => d.hash === id)) throw Error('案件の図面を特定できません。');
      if (host.readState) {
        const saved = copy(await host.readState(id)) || {shapes:[]};
        if (window.arkNumberDrawingForOutput) window.arkNumberDrawingForOutput(saved);
        records.set(drawingPrefix+id,JSON.stringify(saved));
      } else if (!records.has(drawingPrefix+id)) {
        throw Error('台帳に必要な図面記録を取得できません。');
      }
    }
  }

  function fileInFrame(blob,name) {
    if (!blob) return null;
    return new File([blob],name || blob.name || '図面',{type:blob.type,lastModified:blob.lastModified || 0});
  }

  function isProjectDrawing(id) {
    return id === session?.item.hash || !!session?.drawings?.some(sheet => sheet.hash === id);
  }

  async function readFile(key) {
    const {item} = await init();
    if (key.startsWith('background:')) {
      const id = key.slice('background:'.length);
      if (id === item.hash) return fileInFrame(session.background,item.name);
      const sheet = session.drawings?.find(x => x.hash === id);
      if (!sheet || !host.readBackground) return null;
      return fileInFrame(await host.readBackground(id),sheet.name);
    }
    const raster = /^dxf-raster:([^:]+):([^:]+)$/.exec(key);
    if (raster) {
      const [,drawingId,handle] = raster;
      if (!isProjectDrawing(drawingId)) return null;
      const stored = await host.readRaster(drawingId,handle);
      if (!stored) return null;
      // Hosts may return a File or a Blob + the drawing reference filename.
      return fileInFrame(stored.blob || stored,stored.name || stored.fileName);
    }
    const match = /^photo:([^:]+):(.+)$/.exec(key);
    if (!match || !isProjectDrawing(match[1])) return null;
    return fileInFrame(await host.readPhoto(match[2],{drawingId:match[1]}),'写真');
  }

  async function writeFile(key,blob) {
    const raster = /^dxf-raster:([^:]+):([^:]+)$/.exec(key);
    if (raster) {
      if (raster[1] !== session?.item.hash) throw Error('開いている図面の参照画像のみ保存できます。');
      await host.writeRaster(raster[1],raster[2],blob,blob.name || '参照画像');
      return;
    }
    const match = /^photo:([^:]+):(.+)$/.exec(key);
    if (!match || match[1] !== session?.item.hash)
      throw Error('開いている図面の写真のみ追加できます。');
    await host.writePhoto(match[2],blob,{drawingId:match[1],name:blob.name,original:false});
  }

  window.sentlogAppReady = new Promise(resolve => { signalReady = resolve; });
  window.SentlogRecords = {
    init, readFile, writeFile, getItem:key => records.get(key) ?? null, setItem,
    get ready() { return !!session; }, get pending() { return !!(saving || queued.size); },
    lazyStartup:false, settled, flush:() => failed ? startDrain() : settled(), assertSafe,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }
  };
  window.ArkField = {
    init, get host() { return host; }, get session() { return session; },
    get pending() { return !!(saving || queued.size); },
    watch(fn,isInteracting) {
      remoteHandler = fn;
      interactive = isInteracting;
      watch = host.onChanges?.(queueRemote);
      return queueRemote();
    },
    release() { watch?.(); watch = null; },
    refresh,
    ready() { signalReady(); },
    report, settled, prepareExport,
    retry: async () => { await startDrain(); await settled(); },
    async original(drawingId,photoId) {
      if (!isProjectDrawing(drawingId)) return null;
      return fileInFrame(await host.readPhoto(photoId,{drawingId,original:true}),'写真');
    }
  };
})();
