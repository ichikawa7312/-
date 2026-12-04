// The PDF and photo bytes live in the file store. This module only merges field records.
// Each commit carries the frontier actually observed by the editor. Device clocks and
// display names do not decide which measurement survives simultaneous changes.
const uuid = () => crypto.randomUUID();
const clone = value => structuredClone(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const plain = value => value !== null && typeof value === 'object' &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const keyOf = path => JSON.stringify(path);
const EMPTY = Symbol('absent field');
const INITIAL = 'initial';
const deniedKeys = new Set(['__proto__', 'prototype', 'constructor']);
const rootFields = new Set(['project', 'sourceType', 'fileName', 'pageCount', 'width', 'height',
  'pageSettings', 'pageStates', 'pageRotations', 'pageReplacements', 'leaderMarker', 'dxf', 'pdfPageInfo']);
const recordDerived = new Set(['globalNo', 'typeNo', 'autoLabel', 'recordNo', 'labelPosEditedAt']);
const ignored = new Set(['collab', '_ark', 'data', 'dataUrl', 'dataURL', 'url', 'objectURL', 'localBlob',
  'blob', 'thumbnail', 'thumbnailUrl', 'previewUrl', 'base64', 'imageData', 'widget']);
const localWriters = new Map();

function id(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || deniedKeys.has(value)) {
    throw new Error('変更を識別するIDが不正です。');
  }
  return value;
}

function equal(a, b) {
  if (a === b) return true;
  if (a === EMPTY || b === EMPTY || !a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => own(b,k) && equal(a[k],b[k]));
}

function clean(value) {
  if (value === undefined) return EMPTY;
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    if (/^(?:data:|blob:)/i.test(value)) throw new Error('ファイル原本を図面の変更に含められません。');
    return value;
  }
  if (Array.isArray(value)) return value.map(v => {
    const result = clean(v);
    if (result === EMPTY) throw new Error('未定義の配列要素があります。');
    return result;
  });
  if (!plain(value)) throw new Error('図面の変更には文字・数値・図形データのみ保存できます。');
  const result = {};
  for (const [k,v] of Object.entries(value)) {
    if (deniedKeys.has(k) || ignored.has(k)) continue;
    const field = clean(v);
    if (field !== EMPTY) result[k] = field;
  }
  return result;
}

function indexed(items) {
  const result = new Map();
  for (const item of items ?? []) {
    const key = id(item?.id);
    if (result.has(key)) throw new Error('図面内に同じIDの記録が重複しています。');
    result.set(key,item);
  }
  return result;
}

// Leaves of the page-settings maps are independent. Other nested objects are
// atomic, e.g. a label position or line geometry should never be half old/half new.
function collect(state) {
  const fields = new Map();
  function field(path,value) {
    const safe = clean(value);
    if (safe !== EMPTY) fields.set(keyOf(path),safe);
  }
  function files(items,prefix) {
    for (const [i,[photoId,p]] of [...indexed(items)].entries()) {
      const base = [...prefix,photoId];
      field([...base,'present'],true);
      field([...base,'rank'],i);
      for (const [k,v] of Object.entries(p)) if (k !== 'id' && !ignored.has(k) && !deniedKeys.has(k)) field([...base,'field',k],v);
    }
  }
  for (const k of rootFields) {
    if (!own(state,k)) continue;
    if (k === 'pageSettings' || k === 'pageStates' || k === 'pdfPageInfo' || k === 'pageRotations' || k === 'pageReplacements') {
      for (const [page,v] of Object.entries(state[k] ?? {})) {
        if (!/^\d+$/.test(page)) continue;
        if (plain(v)) {
          for (const [name,value] of Object.entries(v)) if (!deniedKeys.has(name)) field(['page',k,page,name],value);
        } else field(['page',k,page],v);
      }
    } else field(['doc',k],state[k]);
  }
  for (const [i,[shapeId,s]] of [...indexed(state.shapes)].entries()) {
    const prefix = ['shape',shapeId];
    field([...prefix,'present'],true); field([...prefix,'rank'],i);
    for (const [k,v] of Object.entries(s)) {
      if (k === 'id' || k === 'photos' || k === 'memo' || recordDerived.has(k) || ignored.has(k) || deniedKeys.has(k)) continue;
      field([...prefix,'field',k],v);
    }
    if (s.memo) field([...prefix,'memo'],s.memo);
    files(s.photos,[...prefix,'photo']);
  }
  files(state.autoTracePhotos,['album']);
  return fields;
}

function visible(heads) {
  const active = heads.filter(h => h.value !== EMPTY);
  return active.find(h=>h.value===true) ?? active[0] ?? heads[0];
}

function hydrate(base) {
  const fields = new Map([...collect(base)].map(([k,v])=>[k,[{stamp:INITIAL,value:v}]]));
  const meta = base._ark;
  if (!meta) return {fields,stamps:{},frontier:{}};
  if (meta.version !== 1) throw new Error('図面の共同編集データの版を確認してください。');
  for (const [key,packed] of Object.entries(meta.fields)) {
    if (typeof packed === 'string') {
      const field = fields.get(key);
      if (!field) throw new Error('図面の表示内容と変更履歴が一致しません。');
      field[0].stamp = packed;
    } else if (!packed.length) fields.delete(key);
    else fields.set(key,packed.map(h=>({stamp:h.stamp,value:own(h,'value') ? h.value : EMPTY})));
  }
  return {fields,stamps:{...meta.stamps},frontier:{...meta.frontier}};
}

function seen(frontier,stamp) { return Boolean(stamp && (frontier[stamp.actor] ?? 0) >= stamp.seq); }
function observed(stamp,other) {
  return Boolean(other && (seen(stamp?.seen??{},other) || stamp?.seenSparse?.[other.actor]?.includes(other.seq)));
}
function stampFor(state,device) {
  const frontier = state?._ark?.frontier ?? {};
  // A stale UI in the same tab is a new causal branch; reusing its old counter
  // would acknowledge changes that the editor has not seen.
  let actor=Object.keys(frontier).find(key=>localWriters.get(key)===frontier[key]);
  if (!actor) actor=uuid();
  const sequence=(frontier[actor]??0)+1;
  localWriters.delete(actor);
  localWriters.set(actor,sequence);
  if (localWriters.size>512) localWriters.delete(localWriters.keys().next().value);
  const name = typeof device === 'string' ? device : device?.deviceName ?? device?.name ?? device?.id;
  return {id:uuid(), actor, seq:sequence, seen:{...frontier}, seenSparse:clone(state?._ark?.arrivals??{}), device:String(name || '端末'), at:Date.now()};
}

function orderFields(oldRows,newRows,prefix,book,write) {
  const oldIds=[...oldRows.keys()], newIds=[...newRows.keys()];
  const common=newIds.filter(k=>oldRows.has(k));
  const reorders=!equal(common,oldIds.filter(k=>newRows.has(k)));
  const rankFor=k=>visible(book.fields.get(keyOf([...prefix,k,'rank'])) ?? [{value:oldIds.indexOf(k)}]).value;
  const inserting=newIds.some(k=>!oldRows.has(k));
  const crowded=inserting && common.some((k,i)=>i>0 && rankFor(k)<=rankFor(common[i-1]));
  if (reorders || crowded) {
    newIds.forEach((k,i)=>{if(!oldRows.has(k)||rankFor(k)!==i)write([...prefix,k,'rank'],i);});
    return;
  }
  for(let i=0;i<newIds.length;) {
    if (oldRows.has(newIds[i])) { i++; continue; }
    const start=i;
    while(i<newIds.length && !oldRows.has(newIds[i])) i++;
    const n=i-start;
    const left = start ? rankFor(newIds[start-1]) : i<newIds.length ? rankFor(newIds[i])-n-1 : -1;
    const right = i<newIds.length ? rankFor(newIds[i]) : left+n+1;
    for (let j=0;j<n;j++) write([...prefix,newIds[start+j],'rank'],left+(right-left)*(j+1)/(n+1));
  }
}

function conflict(heads) {return heads.length>1 && heads.some(h=>!equal(h.value,heads[0].value));}

export function makeChanges(beforeState, afterState, device) {
  const before=beforeState ?? {}, after=afterState ?? {};
  const old=collect(before), next=collect(after), book=hydrate(before);
  const changes=new Map();
  function write(path,value) {
    const key=keyOf(path),heads=book.fields.get(key);
    if (heads && conflict(heads)) throw new Error('同じ項目に複数の変更があります。採用する内容を先に選んでください。');
    changes.set(key,value===EMPTY ? {path,unset:true} : {path,value});
  }
  function touch(path) {
    if (!changes.has(keyOf(path))) write(path,true);
  }
  function handleFiles(oldRows,newRows,prefix) {
    orderFields(oldRows,newRows,prefix,book,write);
  }
  const oldShapes=indexed(before.shapes), newShapes=indexed(after.shapes);
  const album=indexed(after.autoTracePhotos), shapePhotos=new Map();
  orderFields(oldShapes,newShapes,['shape'],book,write);
  handleFiles(indexed(before.autoTracePhotos),album,['album']);
  for (const [k,s] of newShapes) {
    const prev=oldShapes.get(k);
    const photos=indexed(s.photos);
    shapePhotos.set(k,photos);
    handleFiles(indexed(prev?.photos),photos,['shape',k,'photo']);
    const a=String(prev?.memo??''), b=String(s.memo??'');
    if(a===b) continue;
    const path=['shape',k,'memo'];
    if (!a || b.startsWith(a+'\n')) {
      const addition=a ? b.slice(a.length).replace(/^\n+/,'') : b;
      if (addition) write(['shape',k,'note',uuid()],addition);
    } else {
      write(path,b || EMPTY);
      // The textarea replaced the complete observed text. Retire the observed
      // append segments only. Any concurrently written segment remains visible.
      for (const [key,heads] of book.fields) {
        const p=JSON.parse(key);
        if (p[0]==='shape'&&p[1]===k&&p[2]==='note'&&visible(heads).value!==EMPTY) write(p,EMPTY);
      }
    }
    touch(['shape',k,'present']);
  }
  for (const key of new Set([...old.keys(),...next.keys()])) {
    const path=JSON.parse(key);
    const attr=path[0]==='shape'&&path[2]==='photo' ? path[4] : path[0]==='shape'||path[0]==='album' ? path[2] : null;
    if(attr==='rank'||attr==='memo') continue;
    if(path[0]==='doc' && (path[1]==='width'||path[1]==='height') &&
      old.has(key) && before.sourceType===after.sourceType && before.fileName===after.fileName) continue;
    const av=old.has(key)?old.get(key):EMPTY,bv=next.has(key)?next.get(key):EMPTY;
    if(equal(av,bv)) continue;
    // Retain hidden data under tombstones so deletion vs modification is recoverable.
    const shape=path[0]==='shape' && newShapes.get(path[1]);
    if (path[0]==='shape'&&!shape&&path.length!==3) continue;
    if (path[0]==='shape'&&!shape&&attr!=='present') continue;
    const file=path[0]==='album' ? album.get(path[1]) :
      shape&&path[2]==='photo' ? shapePhotos.get(path[1]).get(path[3]) : null;
    if ((path[0]==='album'||path[2]==='photo')&&!file&&attr!=='present') continue;
    write(path,attr==='present'&&bv===EMPTY ? false : bv);
    if (shape && path[2]!=='present') touch(['shape',path[1],'present']);
    if (file && attr!=='present') touch([...path.slice(0,path[0]==='album'?2:4),'present']);
  }
  // A reorder is also an edit of the entity, relevant for delete/edit races.
  for (const {path} of [...changes.values()]) if (path.at(-1)==='rank') {
    touch([...path.slice(0,-1),'present']);
    if(path[2]==='photo')touch(['shape',path[1],'present']);
  }
  if (!changes.size) return [];
  return [{...stampFor(before,device),changes:[...changes.values()]}];
}

function validatePath(path) {
  if (!Array.isArray(path)||path.length<2||path.length>6) throw new Error('図面の変更先が不正です。');
  path.forEach(id);
  if (path[0]==='doc' && path.length===2 && rootFields.has(path[1])) return;
  if (path[0]==='page' && ['pageSettings','pageStates','pageRotations','pageReplacements','pdfPageInfo'].includes(path[1])
    && /^\d+$/.test(path[2]) && [3,4].includes(path.length)) return;
  if (!['shape','album'].includes(path[0])) throw new Error('図面の変更先を読み取れません。');
  const nested=path[0]==='shape'&&path[2]==='photo';
  const part=path.slice(nested?4:2);
  if (part.length===1 && ['present','rank'].includes(part[0])) return;
  if (part.length===2 && part[0]==='field' && !ignored.has(part[1]) && part[1]!=='id' && part[1]!=='photos') return;
  if (!nested && path[0]==='shape' && (part.length===1&&part[0]==='memo'||part.length===2&&part[0]==='note')) return;
  throw new Error('図面の変更項目を読み取れません。');
}

function validateOp(op) {
  id(op.id); id(op.actor);
  if(op.id===INITIAL || !Number.isSafeInteger(op.seq) || op.seq<1 || !plain(op.seen) ||
     typeof op.device!=='string' || !Number.isFinite(op.at) || !Array.isArray(op.changes) || !op.changes.length) {
    throw new Error('図面の変更履歴の形式が不正です。');
  }
  for (const [who,n] of Object.entries(op.seen)) {
    id(who); if (!Number.isSafeInteger(n) || n<0) throw new Error('図面の変更順が不正です。');
  }
  for (const [who,seqs] of Object.entries(op.seenSparse??{})) {
    id(who);
    if (!Array.isArray(seqs) || seqs.some(n=>!Number.isSafeInteger(n)||n<1)) throw new Error('端末の変更履歴が不正です。');
  }
  if ((op.seen[op.actor]??0)!==op.seq-1) throw new Error('端末の変更順に矛盾があります。');
  const keys=new Set();
  return op.changes.map(change=>{
    validatePath(change.path);
    const key=keyOf(change.path);
    if(keys.has(key) || (change.unset===true)===own(change,'value')) throw new Error('図面の変更が重複または欠落しています。');
    keys.add(key);
    const value=change.unset===true ? EMPTY : clean(change.value);
    if (change.path.at(-1)==='present' && value!==true && value!==false) throw new Error('図面の削除状態が不正です。');
    if (change.path.at(-1)==='rank' && !Number.isFinite(value)) throw new Error('記録の並び順が不正です。');
    return {key,value};
  });
}

function writeRegister(book,key,value,op) {
  const current=book.fields.get(key) ?? [];
  if (current.some(h=>h.stamp===op.id || observed(book.stamps[h.stamp],op))) return;
  const keep=current.filter(h=>h.stamp!==INITIAL && !observed(op,book.stamps[h.stamp]));
  keep.push({stamp:op.id,value});
  keep.sort((a,b)=>a.stamp<b.stamp?-1:a.stamp>b.stamp?1:0);
  book.fields.set(key,keep);
}

function project(base,book) {
  const state={shapes:[]};
  const shapes=new Map(), album=new Map();
  function item(table,key) {
    if(!table.has(key))table.set(key,{id:key,values:{},photos:new Map(),notes:[],present:false,rank:0});
    return table.get(key);
  }
  function field(entry,attr,val) {
    if(attr[0]==='field')entry.values[attr[1]]=val;
    else if(attr[0]==='present')entry.present=val;
    else if(attr[0]==='rank')entry.rank=val;
  }
  for(const [key,heads] of book.fields) {
    const p=JSON.parse(key), val=visible(heads).value;
    if (val===EMPTY) continue;
    if(p[0]==='doc') {state[p[1]]=val;continue;}
    if(p[0]==='page') {
      const pages=state[p[1]] ??= {};
      if(p.length===3)pages[p[2]]=val;
      else {if(!plain(pages[p[2]]))pages[p[2]]={};pages[p[2]][p[3]]=val;}
      continue;
    }
    if(p[0]==='album') {field(item(album,p[1]),p.slice(2),val);continue;}
    const entity=item(shapes,p[1]);
    if(p[2]==='photo') {field(item(entity.photos,p[3]),p.slice(4),val);continue;}
    if(p[2]==='memo') entity.memo=[...new Set(heads.filter(h=>h.value!==EMPTY).map(h=>h.value))].join('\n\n');
    else if(p[2]==='note') {
      const note=heads.find(h=>h.value!==EMPTY);
      entity.notes.push({id:p[3],stamp:book.stamps[note.stamp],text:[...new Set(heads.filter(h=>h.value!==EMPTY).map(h=>h.value))].join('\n\n')});
    } else field(entity,p.slice(2),val);
  }
  function sorted(table) {
    return [...table.values()].filter(row=>row.present).sort((a,b)=>a.rank-b.rank||(a.id<b.id?-1:a.id>b.id?1:0));
  }
  function photos(table) {return sorted(table).map(row=>({id:row.id,...row.values}));}
  for(const row of sorted(shapes)) {
    // Lamport ranks are stable even if a newly added phone has the wrong clock.
    row.notes.sort((a,b)=>(a.stamp?.order??0)-(b.stamp?.order??0)||(a.id<b.id?-1:a.id>b.id?1:0));
    state.shapes.push({id:row.id,...row.values,photos:photos(row.photos),memo:[row.memo,...row.notes.map(n=>n.text)].filter(Boolean).join('\n\n')});
  }
  if(album.size || own(base,'autoTracePhotos'))state.autoTracePhotos=photos(album);
  // The editor owns the selected page and recomputes displayed numbering after hydration.
  state.currentPage=base.currentPage??1;
  state.pageSettings??={};state.pageRotations??={};state.pdfPageInfo??={};
  return state;
}

function compact(state,book,arrivals) {
  const projection=collect(state);
  const fields={},stamps={};
  for (const [key,heads] of book.fields) {
    const projected=projection.has(key)?projection.get(key):EMPTY;
    const only=heads.length===1?heads[0]:null;
    if(only && equal(only.value,projected) && projected!==EMPTY) {
      if(only.stamp!==INITIAL)fields[key]=only.stamp;
    } else {
      fields[key]=heads.map(h=>h.value===EMPTY?{stamp:h.stamp}:{stamp:h.stamp,value:h.value});
    }
    for(const head of heads)if(head.stamp!==INITIAL)stamps[head.stamp]=book.stamps[head.stamp];
    projection.delete(key);
  }
  // Joined memo text and synthesized visible order need not be raw registers.
  for(const key of projection.keys())fields[key]=[];
  state._ark={version:1,frontier:book.frontier,arrivals,stamps,fields};
  return state;
}

// Replaying the same commit is harmless; causal registers converge even when
// network pages arrive out of order. Sparse arrivals prevent skipping a missing
// commit after seeing a later commit from the same tab.
export function applyChanges(baseState, orderedOperations) {
  const base=baseState??{}, book=hydrate(base);
  const arrivals=clone(base._ark?.arrivals??{});
  for(const op of orderedOperations??[]) {
    const changes=validateOp(op);
    if(seen(book.frontier,op) || arrivals[op.actor]?.includes(op.seq))continue;
    const stamp={id:op.id,actor:op.actor,seq:op.seq,seen:{...op.seen},seenSparse:clone(op.seenSparse??{}),device:op.device,at:op.at,
      order:1+Object.values(op.seen).reduce((s,n)=>s+n,0)};
    book.stamps[op.id]=stamp;
    for(const change of changes)writeRegister(book,change.key,change.value,op);
    const higher=arrivals[op.actor]??[];
    higher.push(op.seq);higher.sort((a,b)=>a-b);
    let frontier=book.frontier[op.actor]??0;
    while(higher[0]===frontier+1){higher.shift();frontier++;}
    if(frontier)book.frontier[op.actor]=frontier;
    if(higher.length)arrivals[op.actor]=higher;else delete arrivals[op.actor];
  }
  return compact(project(base,book),book,arrivals);
}

export function getConflicts(state) {
  const book=hydrate(state??{}), result=[];
  for(const [key,heads] of book.fields)if(conflict(heads)) {
    result.push({key,path:JSON.parse(key),candidates:heads.map(h=>{
      const stamp=book.stamps[h.stamp];
      return {id:h.stamp,device:stamp?.device??'既存記録',at:stamp?.at??0,
        ...(h.value===EMPTY?{unset:true}:{value:clone(h.value)})};
    })});
  }
  return result.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
}

// Re-check that the user is still looking at the same alternatives before
// creating a new commit. Fresh concurrent candidates never disappear silently.
export function resolveConflict(state, displayed, selectedId, device) {
  const current=getConflicts(state).find(c=>c.key===displayed.key);
  if (!current || !equal(current.candidates.map(c=>c.id).sort(),displayed.candidates.map(c=>c.id).sort())) {
    throw new Error('確認中に別の変更が届きました。候補をもう一度確認してください。');
  }
  const chosen=current.candidates.find(c=>c.id===selectedId);
  if (!chosen)throw new Error('採用する変更を選んでください。');
  const change={path:current.path,...(chosen.unset?{unset:true}:{value:chosen.value})};
  return [{...stampFor(state,device),changes:[change]}];
}
