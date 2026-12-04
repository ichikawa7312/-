import { digestFile } from './storage.js';
import { createPreview } from './photo-media.js';
import { makeChanges, applyChanges } from './drawing-deltas.js';

export function getDeviceName() {
  const key = 'arukulog-device-label';
  let name = localStorage.getItem(key);
  if (!name) {
    const agent = navigator.userAgent;
    const platform = /iPad/.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad' :
      /iPhone/.test(agent) ? 'iPhone' : /Windows/.test(agent) ? 'Windows' : '端末';
    name = platform + '-' + crypto.randomUUID().slice(0,6);
    localStorage.setItem(key,name);
  }
  return name;
}
export function record(project, drawing, payload, id = crypto.randomUUID()) {
  return {id,project,drawing,payload};
}

export function materialize(rows) {
  const edits = rows.filter(r => r.payload.type === 'edit').map(r => r.payload.op);
  if (!edits.length) return null;
  const state = applyChanges(null,edits);
  // A capture is durable as soon as its two files and association commit. A tab
  // may close before the editor has persisted the corresponding visual change.
  const captures = rows.map(row => row.payload).filter(p => p.type === 'media' && p.recordId);
  if (!captures.length) return state;
  const touched = new Map();
  for (const op of edits) for (const {path} of op.changes) {
    if (path[0] !== 'shape' || path[2] !== 'photo') continue;
    if (!touched.has(path[1])) touched.set(path[1],new Set());
    touched.get(path[1]).add(path[3]);
  }
  const shapes = new Map(state.shapes.map(shape => [shape.id,shape]));
  captures.sort((a,b) => a.preview.created - b.preview.created || a.photoId.localeCompare(b.photoId));
  for (const p of captures) {
    const shape = shapes.get(p.recordId);
    if (!shape || touched.get(p.recordId)?.has(p.photoId)) continue;
    shape.photos.push({id:p.photoId,name:p.preview.name,type:p.preview.mime,
      size:p.preview.bytes,createdAt:p.preview.created});
  }
  return state;
}
export async function saveState(store, project, drawing, before, after) {
  // The editor lives in another JS realm. Normalize its plain JSON before schema validation.
  const base = structuredClone(before ?? null), next = structuredClone(after);
  const first = !base?._ark && !(await store.records(project,drawing)).some(r => r.payload.type === 'edit');
  const ops = makeChanges(first ? null : base,next,getDeviceName());
  const edits = ops.map(op => record(project,drawing,{type:'edit',op},op.id));
  await store.storeAssets([],edits);
  return {observed:applyChanges(first ? null : base,ops)};
}
function attachment(project,kind,file,name,hash,created) {
  return {project,kind,name,hash,bytes:file.size,mime:file.type,created};
}
export async function storePhoto(store, project, drawing, id, file, options = {}) {
  const sourceFile = file instanceof Blob ? file : new Blob([file],{type:file.type});
  const [hash, preview] = await Promise.all([digestFile(sourceFile),createPreview(sourceFile)]);
  const smallHash = await digestFile(preview);
  const created = Number.isFinite(options.createdAt) ? options.createdAt : Date.now(), name = options.name || file.name || '現場写真.jpg';
  const original = attachment(project,'original',file,name,hash,created);
  const light = attachment(project,'preview',preview,name.replace(/\.[^.]+$/,'') + '.jpg',smallHash,created);
  const refs = await store.records(project,drawing);
  const existing = refs.find(r => r.payload.type === 'media' && r.payload.photoId === id);
  if (existing && existing.payload.original.hash !== hash) throw new Error('同じ写真番号の原本が異なります。元の写真を保持しています。');
  const edits = existing ? [] : [record(project,drawing,{type:'media',photoId:id,recordId:options.recordId || '',original,preview:light})];
  await store.storeAssets([{data:original,file:sourceFile,upload:false},{data:light,file:preview,upload:true}],edits);
  return {name:light.name,type:light.mime,size:light.bytes,originalName:name,originalBytes:file.size};
}
export async function projectFiles(store, project) {
  const [assets,rows] = await Promise.all([store.attachments(project),store.records(project)]);
  const files = new Map(assets.map(a => [a.kind + '/' + a.hash,a]));
  for (const {payload} of rows) {
    if (payload.type !== 'media') continue;
    for (const f of [payload.original,payload.preview]) {
      if (f && !files.has(f.kind + '/' + f.hash)) files.set(f.kind + '/' + f.hash,f);
    }
  }
  return [...files.values()];
}
export function drawingFiles(assets) { return assets.filter(a => a.kind === 'pdf' || a.kind === 'dxf'); }

export async function preferredDrawings(store,project) {
  const assets = drawingFiles(await store.attachments(project));
  const settings = (await store.records(project,'@case')).filter(r => r.payload.type === 'label')
    .sort((a,b) => a.payload.time - b.payload.time || a.id.localeCompare(b.id));
  const values = new Map();
  for (const {payload:p} of settings) values.set(p.hash,{...values.get(p.hash),[p.key]:p.value});
  return assets.map(a => ({...a,...values.get(a.hash)})).sort((a,b) =>
    String(a.group||'').localeCompare(String(b.group||''),'ja') ||
    (a.position ?? a.created) - (b.position ?? b.created) || a.hash.localeCompare(b.hash));
}
export async function labelDrawing(store,project,hash,key,value) {
  await store.storeAssets([],[record(project,'@case',{type:'label',hash,key,value,time:Date.now()})]);
}

export function createEditorSession({project,item,store,source,onClose,onSave}) {
  let changeListener = null;
  const observedRasters = new Map();
  async function rasters(drawing,handle) {
    return (await store.records(project.id,drawing)).filter(r => r.payload.type === 'raster' && r.payload.handle===handle);
  }
  function rasterHeads(rows) {
    const superseded = new Set(rows.flatMap(r=>r.payload.parents || []));
    return rows.filter(r=>!superseded.has(r.id)).sort((a,b)=>a.id.localeCompare(b.id));
  }
  const stateFor = async id => materialize(await store.records(project.id,id));
  const backgroundFor = async id => {
    const file = (await store.attachments(project.id)).find(a => (a.kind === 'pdf' || a.kind === 'dxf') && a.hash === id);
    if (!file) throw new Error('対象の図面を確認できません。');
    return source(store,file);
  };
  return {
    async load() {
      const [background,drawings,state,catalogue] = await Promise.all([source(store,item),preferredDrawings(store,project.id),stateFor(item.hash),store.records(project.id,'@catalogue')]);
      const damageNames = new Map();
      for (const r of catalogue.sort((a,b)=> (a.payload.time||0)-(b.payload.time||0) || a.id.localeCompare(b.id)))
        if(r.payload.entry) damageNames.set(r.payload.key,r.payload.entry);
      return {owner:store.owner,project:{...project,damageNamesV1:[...damageNames.values()]},item,background,state,
        drawings:drawings.map(d => ({...d,id:d.hash,displayName:d.label || d.name}))};
    },
    async save(before,after) { const result = await saveState(store,project.id,item.hash,before,after); onSave(); return result; },
    async readPhoto(id,{original=false,drawingId=item.hash}={}) {
      const rows = await store.records(project.id,drawingId);
      const row = rows.find(r => r.payload.type === 'media' && r.payload.photoId === id);
      if (!row) return null;
      const key = original ? row.payload.original : row.payload.preview;
      if (original && !(await store.hasFile(key.hash)) && !(await store.attachments(project.id)).some(a => a.hash === key.hash)) return null;
      return source(store,key);
    },
    async writePhoto(id,blob,opts={}) {
      if (opts.drawingId && opts.drawingId !== item.hash) throw new Error('保存先の図面が変わりました。');
      const data = await storePhoto(store,project.id,item.hash,id,blob,opts); onSave(); return data;
    },
    async saveProjectPreferences(before,after) {
      const key = entry => typeof entry==='string' ? entry : String(entry.name ?? entry.id ?? JSON.stringify(entry));
      const previous = new Map((before.damageNamesV1 || []).map(e => [key(e),JSON.stringify(e)]));
      const rows = (after.damageNamesV1 || []).filter(e=>previous.get(key(e))!==JSON.stringify(e)).map(entry=>
        record(project.id,'@catalogue',{type:'catalogue',key:key(entry),entry:structuredClone(entry),time:Date.now()}));
      await store.storeAssets([],rows); onSave();
    },
    async readRaster(drawing,handle) {
      const heads=rasterHeads(await rasters(drawing,handle));
      const k=drawing+'/'+handle; observedRasters.set(k,heads.map(r=>r.id));
      if(!heads.length) return null;
      if(new Set(heads.map(r=>r.payload.file.hash)).size>1) throw Error('同じCAD参照画像が別端末で変更されました。元画像を確認して再選択してください。');
      const data=heads[0].payload.file;
      return new File([await source(store,data)],data.name,{type:data.mime});
    },
    async writeRaster(drawing,handle,raw,filename) {
      if(drawing!==item.hash || !handle) throw Error('図面を確認してください。');
      const blob=new Blob([raw],{type:raw.type}), hash=await digestFile(blob);
      const data=attachment(project.id,'raster',blob,filename,hash,Date.now());
      const heads=rasterHeads(await rasters(drawing,handle));
      const key=drawing+'/'+handle, expected=observedRasters.get(key) || [];
      if(heads.some(r=>!expected.includes(r.id) && r.payload.file.hash!==hash))
        throw Error('参照画像が更新されました。図面を開き直してから選び直してください。');
      const edit=record(project.id,drawing,{type:'raster',file:data,handle,parents:heads.map(r=>r.id)});
      await store.storeAssets([{file:blob,data,upload:true}],[edit]); observedRasters.set(key,[edit.id]); onSave();
    },
    readState:stateFor, readBackground:backgroundFor, close:onClose,
    onChanges(callback) { changeListener = callback; return () => { if (changeListener === callback) changeListener = null; }; },
    async refresh() { if (changeListener) await changeListener(await stateFor(item.hash)); }
  };
}
