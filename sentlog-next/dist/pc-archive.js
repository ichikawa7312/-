import { digestFile } from './storage.js';
import { safeSegment } from './pc-archive-zip.js';
import { createArchiveWorkbook } from './pc-archive-report.js';

const TWO_HOURS = 2 * 60 * 60 * 1000;
const hex = /^[a-f0-9]{64}$/;
const bytes = new TextEncoder();
const nowText = () => new Date().toLocaleString('ja-JP');
const description = e => e?.message || String(e);
const assertActive = signal => signal?.throwIfAborted();
const jsonFile = object => new Blob([JSON.stringify(object,null,2)],{type:'application/json'});
const hashText = text => digestFile(new Blob([text]));
const identity = key => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)
  ? key.toLowerCase().replaceAll('-','') : hashText(key);

function shortSegment(value) {
  let result='', used=0;
  for (const ch of safeSegment(value)) {
    const len=bytes.encode(ch).length;
    if (used+len>72) break;
    result+=ch;
    used+=len;
  }
  return safeSegment(result);
}

function nameFor(name,hash,copy=0) {
  const clean=safeSegment(name);
  const extension=clean.match(/\.[\p{L}0-9]{1,12}$/u)?.[0] || '';
  const stem=shortSegment(extension ? clean.slice(0,-extension.length) : clean);
  return stem+'--'+hash+(copy?'_'+copy:'')+extension;
}

async function scanDirectory(directory) {
  const files=new Map();
  for await (const [name,handle] of directory.entries()) {
    if (handle.kind!=='file') continue;
    const hash=name.match(/--([0-9a-f]{64})(?:_\d+)?(?:\.[^.]+)?$/)?.[1];
    if (hash) {
      if (!files.has(hash)) files.set(hash,[]);
      files.get(hash).push(name);
    }
  }
  return files;
}

async function getExisting(directory,name) {
  try { return await directory.getFileHandle(name); }
  catch (e) { if (e.name==='NotFoundError') return null; throw e; }
}

// A failed or externally altered file is preserved. Choose a new content-addressed
// sibling and do not issue a receipt until the bytes have been read from disk.
export async function saveVerified(directory, index, source, {cache,scope='',force=false,signal}={}) {
  const {hash,name,size,blob}=source;
  if (!hex.test(hash) || !Number.isSafeInteger(size) || size<0) throw Error('ファイルの照合に必要なサイズまたはSHA-256がありません。');
  assertActive(signal);
  const cacheKey=filename=>JSON.stringify([scope,filename]);
  const verify=async(handle,filename,fresh=false)=>{
    const file=await handle.getFile();
    if (file.size!==size) return null;
    const stamp={hash,size:file.size,modified:file.lastModified};
    if (!fresh && !force && cache && Number.isFinite(file.lastModified)) {
      const saved=await cache.get(cacheKey(filename));
      if (saved?.hash===hash && saved.size===size && saved.modified===file.lastModified) {
        return {filename,hash,size,diskRead:false,reused:true};
      }
    }
    if (await digestFile(file)!==hash) return null;
    assertActive(signal);
    await cache?.set(cacheKey(filename),stamp);
    return {filename,hash,size,diskRead:true,reused:!fresh};
  };
  const examined = new Set();
  for (const candidate of index.get(hash) || []) {
    assertActive(signal);
    const existing=await getExisting(directory,candidate);
    if (!existing) continue;
    const match=await verify(existing,candidate);
    if (match) return match;
    examined.add(candidate);
  }
  let data;
  for (let copy=0; ; copy++) {
    const filename=nameFor(name,hash,copy);
    if (examined.has(filename)) continue;
    assertActive(signal);
    let existing;
    try { existing=await getExisting(directory,filename); }
    catch (e) { if (e.name==='TypeMismatchError') continue; throw e; }
    if (existing) {
      const match=await verify(existing,filename);
      if (match) return match;
      continue;
    }
    data ??= await blob();
    if (!(data instanceof Blob) || data.size!==size || await digestFile(data)!==hash) throw Error('保存元の原本のサイズまたはSHA-256が一致しません。');
    assertActive(signal);
    const handle=await directory.getFileHandle(filename,{create:true});
    // Recheck in case a different process populated the name after lookup.
    if ((await handle.getFile()).size) {
      const match=await verify(handle,filename);
      if (match) return match;
      continue;
    }
    const sink=await handle.createWritable({keepExistingData:false,mode:'exclusive'});
    try {
      assertActive(signal);
      await sink.write(data);
      assertActive(signal);
      await sink.close();
    } catch (e) { try { await sink.abort(); } catch {} throw e; }
    const checked=await verify(handle,filename,true);
    if (!checked) throw Error('PC保存後に読み戻したファイルが元のデータと一致しません。');
    if (!index.has(hash)) index.set(hash,[]);
    index.get(hash).push(filename);
    return checked;
  }
}

function classify(item) {
  if (item.kind==='preview' || item.kind==='thumbnail' || item.kind==='photo-preview') return ['軽量写真','軽量写真'];
  if (/pdf|dxf|raster|drawing|background/i.test(item.kind)) return ['図面','図面'];
  if (/photo|original|image/i.test(item.kind)) return ['写真','写真'];
  return ['添付','添付'];
}

function makeCache(owner,folderId) {
  // Cache indexes store only disk metadata; permission and bytes stay in the chosen directory.
  const prefix=[owner,folderId];
  return {
    async get(key) { try {return await dbRead('checks',[...prefix,key]);} catch {return null;} },
    async set(key,value) { try {await dbWrite('checks',[...prefix,key],value);} catch {} }
  };
}

let opening;
function db() {
  if (!opening) opening=new Promise((resolve,reject)=>{
    const req=indexedDB.open('arukulog-pc-archive-v1',1);
    req.onupgradeneeded=()=>{req.result.createObjectStore('bindings');req.result.createObjectStore('checks');};
    req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>{db.close();opening=undefined;};resolve(db);};
    req.onerror=()=>{opening=undefined;reject(req.error);};
  });
  return opening;
}
async function dbRead(store,key) {
  const database=await db();
  return new Promise((resolve,reject)=>{
    const req=database.transaction(store).objectStore(store).get(key);
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function dbWrite(store,key,value) {
  const database=await db();
  return new Promise((resolve,reject)=>{
    const tx=database.transaction(store,'readwrite');
    tx.oncomplete=resolve;
    tx.onabort=()=>reject(tx.error || Error('PC保存先をこの端末に記憶できませんでした。'));
    tx.objectStore(store).put(value,key);
  });
}

async function projectDirectory(root,project) {
  const suffix='--'+await identity(String(project.id));
  // A case keeps its directory when the display name changes.
  let name;
  for await (const [old,handle] of root.entries()) {
    if (handle.kind==='directory' && old.endsWith(suffix) && (!name || old<name)) name=old;
  }
  name ??= shortSegment(project.name || '案件')+suffix;
  return {name,dir:await root.getDirectoryHandle(name,{create:true})};
}

function timestamp() {
  const d=new Date(), pad=n=>String(n).padStart(2,'0');
  return [d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-')+'_'+[pad(d.getHours()),pad(d.getMinutes()),pad(d.getSeconds())].join('-');
}

async function readDiskCopy(directory,filename,hash,size) {
  const file=await (await directory.getFileHandle(filename)).getFile();
  if ((size!==undefined && file.size!==size) || await digestFile(file)!==hash) {
    throw new Error('PCに保管したファイルの内容が変わりました。もう一度保存・照合してください。');
  }
}

async function archiveProject(root,project,api,settings) {
  const {signal,errors}=settings;
  assertActive(signal);
  const {dir,name:caseDir}=await projectDirectory(root,project);
  const cache=settings.cache;
  const subdirs=new Map();
  async function area(name) {
    if (!subdirs.has(name)) {
      const directory=await dir.getDirectoryHandle(name,{create:true});
      subdirs.set(name,{directory,index:await scanDirectory(directory)});
    }
    return subdirs.get(name);
  }
  async function write(folder,source,force=settings.force) {
    const {directory,index}=await area(folder);
    return saveVerified(directory,index,source,{cache,scope:caseDir+'/'+folder,force,signal});
  }
  const listed=await api.list(project.id);
  const records=await api.records(project.id);
  if (!Array.isArray(listed) || !Array.isArray(records)) throw Error('ファイル一覧または調査記録を読み込めません。');
  const inventory=[];
  const receiptFiles=[];
  const seenFiles=new Set();
  const reviewCandidates=[], cached=[];
  const decisionKey=item=>JSON.stringify([caseDir,'kept-in-cloud',item.kind,item.hash]);
  let succeeded=0, failed=0;
  const sortKey=i=>[i.kind,i.hash,i.name,i.id||''].join('\u0000');
  const sorted=[...listed].sort((a,b)=>sortKey(a).localeCompare(sortKey(b),'en'));
  for (const item of sorted) {
    assertActive(signal);
    const [folder,label]=classify(item);
    const size=item.bytes ?? item.size;
    const row={name:item.name,kind:item.kind,label,folder,hash:item.hash,bytes:size,filename:'',status:'保存済み'};
    inventory.push(row);
    try {
      const saved=await write(folder,{name:item.name,hash:item.hash,size,blob:()=>api.blob(item)});
      row.filename=saved.filename;
      if (!saved.diskRead) cached.push(row);
      if (['original','photo'].includes(item.kind) && api.cloudCandidates &&
          (settings.force || !await cache?.get(decisionKey(item)))) reviewCandidates.push(item);
      assertActive(signal);
      const key=JSON.stringify([item.kind,item.hash]);
      if (!seenFiles.has(key)) { seenFiles.add(key);receiptFiles.push({kind:item.kind,hash:item.hash}); }
      if (saved.diskRead && api.receipt) await api.receipt(project.id,item,{hash:item.hash,path:[caseDir,folder,saved.filename],verifiedAt:Date.now()});
      succeeded++;
    } catch (e) {
      assertActive(signal);
      failed++; row.status='要確認';errors.push(project.name+' / '+item.name+'：'+description(e));
    }
    settings.progress?.(project.name+'　ファイル '+(succeeded+failed)+' / '+sorted.length+'件');
  }
  const recordDir='記録';
  const date=timestamp();
  async function saveReport(stem,extension,blob) {
    const hash=await digestFile(blob);
    return write(recordDir,{name:date+'_'+stem+extension,hash,size:blob.size,blob:()=>blob},true);
  }
  const recordsBlob=jsonFile({format:'arukulog-records-v1',project:{id:project.id,name:project.name},records});
  const recordFile=await saveReport('調査記録','.json',recordsBlob);
  const reportRows=api.reportRows ? await api.reportRows(project.id,records) : records;
  const workbook=await createArchiveWorkbook(project,reportRows,inventory,signal);
  const excel=await saveReport('調査記録','.xlsx',workbook);
  const manifestData={
    format:'arukulog-pc-manifest-v1',owner:api.owner || '',project:{id:project.id,name:project.name},
    complete:failed===0,records:{name:recordFile.filename,hash:recordFile.hash},
    workbook:{name:excel.filename,hash:excel.hash},files:inventory
  };
  const manifest=await saveReport(failed?'保存目録_一部未保存':'保存目録','.json',jsonFile(manifestData));
  assertActive(signal);
  let review;
  const originals=!failed && reviewCandidates.length
    ? await api.cloudCandidates(project,reviewCandidates) : [];
  if (!failed && originals.length && cached.length) {
    for (const row of cached) {
      assertActive(signal);
      await readDiskCopy((await area(row.folder)).directory,row.filename,row.hash,row.bytes);
    }
  }
  if (!failed && (!cached.length || originals.length) && api.caseReceipt) {
    await api.caseReceipt(project.id,{
      owner:api.owner || '',project:project.id,manifestHash:manifest.hash,
      files:receiptFiles,recordIds:records.map(r=>r?.id).filter(id=>typeof id==='string').sort(),
      verifiedAt:Date.now(),path:[caseDir,recordDir,manifest.filename]
    });
    if (originals.length) {
      const verifyDisk=async items=>{
        const current=await root.getDirectoryHandle(caseDir);
        await readDiskCopy(await current.getDirectoryHandle(recordDir),manifest.filename,manifest.hash);
        const rows=new Map(inventory.map(row=>[row.kind+'/'+row.hash,row]));
        for (const item of items) {
          assertActive(signal);
          const row=rows.get(item.kind+'/'+item.hash);
          if (!row || item.project!==project.id) throw new Error('保存目録と対象の原本が一致しません。');
          await readDiskCopy(await current.getDirectoryHandle(row.folder),row.filename,row.hash,row.bytes);
        }
      };
      const keep=async()=>{
        for (const item of originals) await cache?.set(decisionKey(item),true);
      };
      review={project,originals,manifestHash:manifest.hash,verifyDisk,keep};
    }
  }
  return {failed,succeeded,caseDir,manifest:manifest.filename,review};
}

export async function archiveAll(directory,api,options={}) {
  const owner=api.owner || '';
  const accountKey=await identity(owner || '端末専用');
  const parent=await directory.getDirectoryHandle('アルクログ保管',{create:true});
  const root=await parent.getDirectoryHandle((owner?'アカウント':'端末専用')+'--'+accountKey,{create:true});
  const projects=await api.projects();
  if (!Array.isArray(projects)) throw Error('案件一覧を読み込めません。');
  const errors=[],summary={total:projects.length,complete:0,files:0,errors,reviews:[]};
  for (const project of projects) {
    assertActive(options.signal);
    try {
      const result=await archiveProject(root,project,api,{...options,errors});
      summary.files+=result.succeeded;
      if (!result.failed) summary.complete++;
      if (result.review) summary.reviews.push(result.review);
    } catch (e) {
      assertActive(options.signal);
      errors.push((project.name || project.id)+'：'+description(e));
    }
  }
  if (errors.length) summary.reviews=[];
  return summary;
}

async function permission(handle,interactive) {
  const opts={mode:'readwrite'};
  if (await handle.queryPermission(opts)==='granted') return true;
  return interactive && await handle.requestPermission(opts)==='granted';
}

export function mountArchive(container,api) {
  const ac=new AbortController(), signal=ac.signal, owner=api.owner || '';
  let binding, running=false, choosing=false, timer, loaded=false;
  const panel=document.createElement('details'), header=document.createElement('summary');
  header.textContent='会社PCに保管';
  const help=document.createElement('p');
  help.textContent='PCの保存先を選ぶと、この画面を開いている間は2時間ごとに保存します。今すぐ保存すると、原本を読み戻して照合します。';
  const select=document.createElement('button'), run=document.createElement('button'), note=document.createElement('p');
  select.type=run.type='button';
  select.className=run.className='secondary'; select.textContent='保存先を選ぶ';run.textContent='今すぐ保存・照合';
  note.setAttribute('role','status');
  note.style.whiteSpace='pre-wrap';
  panel.append(header,help,select,document.createTextNode(' '),run,note);
  const reviews=document.createElement('div');
  container.append(panel,reviews);
  const supported=typeof window.showDirectoryPicker==='function';
  const say=text=>{ if (!signal.aborted) note.textContent=text; };
  const controls=()=>{ select.disabled=!supported || !loaded || running || choosing; run.disabled=!supported || !loaded || !binding || running || choosing; };
  function offerReviews(groups,selected) {
    reviews.replaceChildren();
    const names=new Map();
    for (const {project} of groups) names.set(project.name,1+(names.get(project.name)||0));
    for (const group of groups) {
      const box=document.createElement('section'), heading=document.createElement('strong'), detail=document.createElement('p');
      const keep=document.createElement('button'), discard=document.createElement('button');
      box.className='archive-review';
      const label=group.project.name+(names.get(group.project.name)>1?' · '+group.project.id.slice(0,6):'');
      heading.textContent='「'+label+'」の原本を会社PCで照合しました';
      detail.textContent=group.originals.length+'件の原本をクラウドに残しますか？ 会社PCの原本と同期用の軽い写真は残ります。';
      keep.type=discard.type='button'; keep.textContent='残す'; discard.textContent='クラウドの原本を消す'; discard.className='secondary';
      keep.onclick=()=>{box.remove();group.keep().catch(()=>{});say('「'+label+'」の原本をクラウドに残しました。');};
      discard.onclick=async()=>{
        if (running || choosing || signal.aborted || binding!==selected || !box.isConnected) return;
        running=true;controls();
        keep.disabled=discard.disabled=true;
        const checkFolder=()=>{
          assertActive(signal);
          if (binding!==selected || !box.isConnected) throw new Error('保存先が変更されました。');
        };
        try {
          const verifyDisk=async items=>{
            checkFolder();
            const current=await dbRead('bindings',owner);
            if (!current || current.id!==selected.id) throw new Error('PCの保存先が変更されました。');
            await group.verifyDisk(items);
          };
          detail.textContent='会社PCの原本とクラウドの軽い写真を再確認しています…';
          const result=await api.releaseArchived(group.project,group.originals,group.manifestHash,verifyDisk,checkFolder);
          checkFolder();
          detail.textContent='クラウドの原本を'+result.completed+'件整理しました。会社PCの原本と軽い写真は残っています。';
        } catch(e) { if (!signal.aborted) detail.textContent='整理を停止しました。'+description(e); }
        finally { keep.remove();discard.remove();running=false;controls(); }
      };
      box.append(heading,detail,keep,document.createTextNode(' '),discard);
      reviews.append(box);
    }
  }
  async function backup(manual) {
    if (!binding || running || choosing || signal.aborted) return;
    const selected=binding;
    running=true;
    controls();
    const action=async(lock)=>{
      if (lock===null) { if (manual) say('別タブでPCに保存しています。'); return; }
      const latest=await dbRead('bindings',owner).catch(()=>null);
      if (latest && latest.id!==selected.id) {
        binding=latest;
        say('別タブで保存先が変更されました。現在の保存先は「'+latest.handle.name+'」です。');
        return;
      }
      if (!manual && Date.now() < (latest?.lastAttempt ?? selected.lastAttempt ?? 0)+TWO_HOURS) return;
      assertActive(signal);
      if (!await permission(selected.handle,manual)) {
        say('PCの保存先にアクセスするには「今すぐ保存・照合」を押してください。');
        return;
      }
      reviews.replaceChildren();
      const started=Date.now();
      selected.lastAttempt=started;
      await dbWrite('bindings',owner,selected).catch(()=>{});
      say('案件を確認しています…');
      const summary=await archiveAll(selected.handle,api,{signal,cache:makeCache(owner,selected.id),force:manual,progress:say});
      assertActive(signal);
      if (api.releaseArchived) offerReviews(summary.reviews,selected);
      const head=nowText()+'　'+summary.total+'案件中 '+summary.complete+'案件を保管、ファイル '+summary.files+'件';
      say(summary.errors.length ? head+'\n'+summary.errors.join('\n') : head+'。');
      api.status?.(summary.errors.length ? 'PC保管に未完了の項目があります。' : 'PC保管が完了しました。');
    };
    try {
      // Request permission directly in the user activation so Edge can display its prompt.
      if (manual && !await permission(selected.handle,true)) { say('保存先への書き込み許可が必要です。'); return; }
      if (navigator.locks) await navigator.locks.request('arukulog-pc-archive:'+owner,{ifAvailable:true},action);
      else await action(undefined);
    } catch (e) { if (!signal.aborted) say('PC保管を完了できませんでした。'+description(e)); }
    finally { running=false;controls(); }
  }
  select.onclick=async()=>{
    if (running || choosing) return;
    choosing=true;controls();
    try {
      const handle=await window.showDirectoryPicker({mode:'readwrite',id:'arukulog-archive'});
      assertActive(signal);
      const same=binding && await binding.handle.isSameEntry(handle);
      const selected={id:same ? binding.id : crypto.randomUUID(),handle,lastAttempt:same?binding.lastAttempt:0};
      await dbWrite('bindings',owner,selected);
      assertActive(signal);
      binding=selected;
      say('保存先「'+handle.name+'」を設定しました。');
      choosing=false;controls();
      await backup(true);
    } catch (e) { if (!signal.aborted && e.name!=='AbortError') say('保存先を設定できませんでした。'+description(e)); }
    finally { choosing=false;controls(); }
  };
  run.onclick=()=>backup(true);
  controls();
  if (supported) {
    dbRead('bindings',owner).then(value=>{
      if (signal.aborted) return;
      binding=value;
      say(value?'保存先は「'+value.handle.name+'」です。':'保存先を選んでください。');
      loaded=true;controls();
      backup(false);
    }).catch(e=>{ if (!signal.aborted) {loaded=true;controls();say('保存先の読み込みに失敗しました。'+description(e));} });
    timer=setInterval(()=>backup(false),60000);
    document.addEventListener('visibilitychange',()=>{ if (!document.hidden && loaded) backup(false); },{signal});
  } else say('会社PCのMicrosoft EdgeまたはGoogle Chromeで保存先を選べます。');
  return ()=>{
    ac.abort(); clearInterval(timer); panel.remove(); reviews.remove(); binding=null;
  };
}
