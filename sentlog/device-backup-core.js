/* Read-only device archive value encoder. No storage or network access. */
(function(root,factory){
  const api=factory(root);
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.SentlogDeviceBackupCore=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(root){
'use strict';
const typed=new Set(['Int8Array','Uint8Array','Uint8ClampedArray','Int16Array','Uint16Array','Int32Array','Uint32Array','Float32Array','Float64Array','BigInt64Array','BigUint64Array']);
function error(code,message){return Object.assign(Error(message),{code});}
function assertBinary(result){
 if(!result||typeof result.path!=='string'||!result.path||!Number.isSafeInteger(result.size)||result.size<0||!/^[0-9a-f]{64}$/.test(result.sha256))
  throw error('BACKUP_BINARY','バイナリデータの照合情報が不正です');
 return {path:result.path,size:result.size,sha256:result.sha256,crc32:result.crc32};
}
async function encode(value,addBinary,options={}){
 if(typeof addBinary!=='function')throw error('BACKUP_CONFIG','書き出し先がありません');
 const seen=new Set(),limit=options.maxDepth??60;
 async function inner(v,depth){
  if(depth>limit)throw error('BACKUP_DEPTH','記録が深すぎて安全に書き出せません');
  if(v===null)return {tag:'null'};
  const type=typeof v;
  if(type==='undefined')return {tag:'undefined'};
  if(type==='string')return {tag:'string',value:v};
  if(type==='boolean')return {tag:'boolean',value:v};
  if(type==='bigint')return {tag:'bigint',value:String(v)};
  if(type==='number')return {tag:'number',value:Number.isNaN(v)?'NaN':v===Infinity?'Infinity':v===-Infinity?'-Infinity':Object.is(v,-0)?'-0':v};
  if(type!=='object')throw error('BACKUP_TYPE','保存されている値の種類に対応できません');
  if(v instanceof Date)return {tag:'date',value:Number.isNaN(v.getTime())?null:v.toISOString()};
  const BlobCtor=root.Blob;
  if(typeof BlobCtor==='function'&&v instanceof BlobCtor){
   const kind=typeof root.File==='function'&&v instanceof root.File?'file':'blob';
   const data=assertBinary(await addBinary(v));
   if(data.size!==v.size)throw error('BACKUP_SOURCE_CHANGED','ファイルサイズが変わりました');
   return {tag:kind,data,mime:v.type||'',...(kind==='file'?{name:v.name,lastModified:v.lastModified}:{})};
  }
  if(v instanceof ArrayBuffer||ArrayBuffer.isView(v)){
   const className=v instanceof ArrayBuffer?'ArrayBuffer':v.constructor?.name;
   if(className!=='ArrayBuffer'&&className!=='DataView'&&!typed.has(className))
    throw error('BACKUP_BINARY_TYPE','保存されている配列の形式に対応できません');
   const data=v instanceof ArrayBuffer?new Uint8Array(v):new Uint8Array(v.buffer,v.byteOffset,v.byteLength);
   return {tag:'binary',className,length:v.length??null,data:assertBinary(await addBinary(new BlobCtor([data])))};
  }
  if(seen.has(v))throw error('BACKUP_CYCLE','循環参照のある記録を安全に書き出せません');
  seen.add(v);
  try{
   if(Array.isArray(v)){
    const items=[];for(const item of v)items.push(await inner(item,depth+1));
    return {tag:'array',items};
   }
   if(v instanceof Map){
    const entries=[];for(const [key,val] of v)entries.push([await inner(key,depth+1),await inner(val,depth+1)]);
    return {tag:'map',entries};
   }
   if(v instanceof Set){
    const values=[];for(const item of v)values.push(await inner(item,depth+1));
    return {tag:'set',values};
   }
   const proto=Object.getPrototypeOf(v);
   if(proto!==Object.prototype&&proto!==null)throw error('BACKUP_OBJECT','未対応の保存オブジェクトが見つかりました');
   const entries=[];
   for(const k of Object.keys(v).sort())entries.push([k,await inner(v[k],depth+1)]);
   return {tag:'object',entries};
  }finally{seen.delete(v);}
 }
 return inner(value,0);
}
async function decode(pack,loadBinary,options={}){
 if(typeof loadBinary!=='function')throw error('BACKUP_CONFIG','復元データの参照先がありません');
 const BlobCtor=options.Blob||root.Blob,FileCtor=options.File||root.File;
 async function inner(node){
  if(!node||typeof node.tag!=='string')throw error('BACKUP_INVALID','データ形式が不正です');
  switch(node.tag){
   case 'null':return null;
   case 'undefined':return undefined;
   case 'string':return node.value;
   case 'boolean':return node.value;
   case 'bigint':return BigInt(node.value);
   case 'number':return node.value==='NaN'?NaN:node.value==='Infinity'?Infinity:node.value==='-Infinity'?-Infinity:node.value==='-0'?-0:node.value;
   case 'date':return node.value===null?new Date(NaN):new Date(node.value);
   case 'array':{const a=[];for(const item of node.items)a.push(await inner(item));return a;}
   case 'map':{const m=new Map();for(const [k,v] of node.entries)m.set(await inner(k),await inner(v));return m;}
   case 'set':{const s=new Set();for(const item of node.values)s.add(await inner(item));return s;}
   case 'object':{const o=Object.create(null);for(const [k,v] of node.entries){Object.defineProperty(o,k,{value:await inner(v),configurable:true,enumerable:true,writable:true});}return o;}
   case 'file':case 'blob':case 'binary':{
    const value=await loadBinary(node.data);if(!(value instanceof BlobCtor)||value.size!==node.data.size)throw error('BACKUP_BINARY','保存ファイルが不足しています');
    if(node.tag==='blob')return new BlobCtor([value],{type:node.mime||''});
    if(node.tag==='file'){if(typeof FileCtor!=='function')throw error('BACKUP_FILE','Fileの復元機能がありません');return new FileCtor([value],node.name,{type:node.mime,lastModified:node.lastModified});}
    const bytes=await value.arrayBuffer();
    if(node.className==='ArrayBuffer')return bytes;
    if(node.className==='DataView')return new DataView(bytes);
    if(!typed.has(node.className)||typeof root[node.className]!=='function')throw error('BACKUP_BINARY_TYPE','配列形式が不正です');
    return new root[node.className](bytes);
   }
   default:throw error('BACKUP_INVALID','未知のデータ形式です');
  }
 }
 return inner(pack);
}
// Keep legacy record/history keys recognized by startup-backup-recovery.js.
// Their IndexedDB copies are already exported; localStorage-only copies must
// not disappear from the raw archive. Do not widen to all sentlog keys.
const allowedLocalKey=key=>typeof key==='string'&&(
 key==='surveyFieldNoteWorkspaceV1'||key==='surveyFieldNoteV2'||key==='sentlogCloudDeviceV1'||
 key==='sentlogArchiveLocalV1'||
 key.startsWith('surveyFieldNoteDrawingV1:')||key.startsWith('sentlogCloudProjectSyncV2:')||
 key.startsWith('sentlogReplaceBackupV1:')||key.startsWith('sentlogSyncMergeCheckpointV1:'));
return Object.freeze({version:1,encode,decode,allowedLocalKey});
});
