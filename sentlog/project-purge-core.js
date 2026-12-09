/* Project-specific cloud object scope classifier. READ ONLY, no deletion. */
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  if(root)root.SentlogProjectPurgeCore=api;
})(typeof window==='object'?window:null,function(){
  'use strict';
  const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const BACKUPS=new Set(['sentlog-pc-originals','sentlog-device-rescue-v1']);
  function uuid(value){
    if(typeof value!=='string'||!UUID.test(value))throw Error('案件・所有者の識別番号が不正です');
    return value.toLowerCase();
  }
  function pathOk(value){
    return typeof value==='string'&&value.length>0&&!value.startsWith('/')&&
      !value.includes('\\')&&!value.split('/').some(part=>!part||part==='.'||part==='..');
  }
  function bytesOf(value){
    const size=Number(value?.metadata?.size??value?.size??0);
    if(!Number.isSafeInteger(size)||size<0)throw Error('容量情報が不正です');
    return size;
  }
  function classify({ownerId,projectId,assets=[],objects=[],foreignAssets=[],fullyEnumerated=false}={}){
    const owner=uuid(ownerId),project=uuid(projectId),prefix=owner+'/'+project+'/';
    if(!Array.isArray(assets)||!Array.isArray(objects)||!Array.isArray(foreignAssets))throw Error('一覧の形式が不正です');
    const known=new Set(),unsafe=[],backups=[],files=new Map();
    for(const asset of assets){
      if(!asset||String(asset.owner_id||'').toLowerCase()!==owner||
         String(asset.project_id||'').toLowerCase()!==project)throw Error('別案件または他人の資料が混在しています');
      if(asset.storage_path==null)continue;
      if(!pathOk(asset.storage_path)||!asset.storage_path.startsWith(prefix))
        unsafe.push({kind:'unscoped-asset',path:asset.storage_path});
      else known.add(asset.storage_path);
    }
    const shared=new Set();
    for(const asset of foreignAssets){
      if(asset&&typeof asset.storage_path==='string'&&asset.storage_path.startsWith(prefix)&&
        (String(asset.owner_id||'').toLowerCase()!==owner||String(asset.project_id||'').toLowerCase()!==project))
        shared.add(asset.storage_path);
    }
    for(const obj of objects){
      if(!obj||typeof obj.bucket_id!=='string'||!pathOk(obj.name)){
        unsafe.push({kind:'invalid-object',path:obj?.name??null});continue;
      }
      if(BACKUPS.has(obj.bucket_id)){
        backups.push({bucket:obj.bucket_id,path:obj.name});continue;
      }
      if(obj.bucket_id!=='sentlog-temp'){
        unsafe.push({kind:'unclassified-bucket',path:obj.name});continue;
      }
      if(!obj.name.startsWith(prefix))continue;
      if(shared.has(obj.name)){
        unsafe.push({kind:'shared-reference',path:obj.name});continue;
      }
      if(files.has(obj.name))throw Error('ファイル一覧に重複があります');
      files.set(obj.name,{bucket:'sentlog-temp',path:obj.name,bytes:bytesOf(obj),inAssetCatalog:known.has(obj.name)});
    }
    const selected=[...files.values()].sort((a,b)=>a.path.localeCompare(b.path));
    return Object.freeze({
      ownerId:owner,projectId:project,prefix,temporaryFiles:selected,
      temporaryBytes:selected.reduce((sum,item)=>sum+item.bytes,0),
      retainedBackups:backups,unsafe,notEnumerated:fullyEnumerated!==true,
      readyForTemporaryStorageRemoval:fullyEnumerated===true&&unsafe.length===0,
      // A scope list NEVER certifies permanent deletion. It has not checked
      // app journals, all devices or content-addressed and whole-device backups.
      readyForPermanentDeletion:false
    });
  }
  return Object.freeze({version:1,classify,pathOk});
});
