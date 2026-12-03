'use strict';
// Build an authoritative empty-queue target from independently verified server
// baseline pages. No local source record is used to seed accepted history.
const R=require('../sentlog/delta-sync-reconcile.js');
const M=require('../sentlog/delta-sync-metadata.js');
const D=require('../sentlog/delta-sync-core.js');
const C=require('../sentlog/record-collaboration.js');
const fields=['ownerId','projectId','deviceId'];
const same=(a,b)=>a&&b&&fields.every(k=>a[k]===b[k]);
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
async function readRecoveryBaseline({transport,scope,currentScope,signal,sharedMetadata=true}={}){
  const check=()=>need(!signal?.aborted&&same(scope,currentScope?.())&&same(scope,transport?.getScope?.()),
    'RECOVERY_BASELINE_SCOPE','復旧の基準を読み取る保存先が変わりました');
  check();const mode=await transport.inspect({signal});check();
  need(mode?.enabled===true&&same(mode,scope)&&mode.baseline?.state==='active',
    'RECOVERY_BASELINE_INACTIVE','復旧先の有効な基準がありません');
  const baseline=await R.readBaseline({receipt:mode.baseline,scope,currentScope,signal,
    readPage:(after,limit)=>transport.readBaselinePage(mode.baseline.baselineId,after,limit,{signal}),
    readMetadataPage:(after,limit)=>transport.readBaselineMetadataPage(mode.baseline.baselineId,after,limit,{signal})});check();
  const header=baseline.metadata.find(x=>x.kind==='header'&&x.key==='project').value;
  const drawings=baseline.metadata.filter(x=>x.kind==='drawing').map(row=>({meta:structuredClone(row.value.meta),
    state:{...structuredClone(row.value.state),shapes:baseline.records.filter(x=>x.drawingId===row.key).map(x=>structuredClone(x.record))}}));
  const template={version:1,kind:'sentlog-app-project',localProjectId:baseline.receipt.clientProjectId,
    project:structuredClone(header.project),drawings};
  const records={};
  for(const row of baseline.records)records[D.keyOf(row.drawingId,row.recordId)]=C.upgrade(row.record);
  for(const drawing of header.project.deltaMetadata?.retainedDrawings||[])for(const bucket of ['shapes','collabDeletedRecords']){
    for(const record of drawing.state[bucket]||[]){const key=D.keyOf(drawing.meta.id,record.id),normalized=C.upgrade(record);
      need(!records[key]||C.equal(records[key].collab,normalized.collab),'RECOVERY_BASELINE_COLLISION','保持した基準の記録が一致しません');
      records[key]=normalized;}
  }
  if(sharedMetadata)Object.assign(records,await M.seed(template));check();
  const state={version:2,scope:structuredClone(scope),cursor:0,records,outbox:[],blockedOutbox:[]};D.validateState(state,scope,true);
  return {baseline:structuredClone(baseline.receipt),metadata:template,state};
}
module.exports={readRecoveryBaseline};
