/* Integrate a single version into the existing drawing without replacing another sheet or an unsaved editor. */
(function(root){
 'use strict';
 const WS='surveyFieldNoteWorkspaceV1',prefix='surveyFieldNoteDrawingV1:';
 const C=root.SentlogRecordCollaboration;
 const insist=(test,message)=>{if(!test)throw Error(message);};
 const clone=value=>JSON.parse(JSON.stringify(value));
 const records=state=>[...(state.shapes||[]),...(state.collabDeletedRecords||[])];
 const cleanRecord=r=>{
   const x=clone(r);
   for(const p of x.photos||[])for(const k of ['data','localBlob'])delete p[k];
   if(x.collab)insist(C.matchesProjection(x,{allowLegacyOrder:true}),'端末の記録と変更履歴が異なります。元の記録を保持しています。');
   return x;
 };
 function frame(state){
   insist(state&&['pdf','image','dxf',null,''].includes(state.sourceType),'図面形式を確認できません。');
   return {pageCount:Number(state.pageCount)||1,pageRotations:clone(state.pageRotations||{}),
    pageSettings:clone(state.pageSettings||{}),width:Number(state.width)||1200,height:Number(state.height)||800};
 }
 function checkFrame(state,sheet){
   const current=frame(state);
   insist(current.pageCount===sheet.frame.pageCount&&C.equal(current.pageRotations,sheet.frame.pageRotations)&&
     C.equal(current.pageSettings,sheet.frame.pageSettings),'原図のページ・回転・縮尺が会社PCの図面と異なります。');
 }
 function combine(state,record,prior){
   const id=record.id,all=records(state),matches=all.filter(x=>x.id===id);
   insist(matches.length<=1,'同じ図面内に重複した記録IDがあります。');
   const result=C.mergeRecords(matches[0]&&cleanRecord(matches[0]),cleanRecord(record),{base:prior&&cleanRecord(prior)});
   insist(result.ok,result.reason||'書き込みの履歴を照合できません。');
   insist(!result.conflicts?.length,'同じ記録に異なる変更があります。会社PCと送信元の内容を保持しています。');
   const deleted=C.isDeleted(result.record);
   const previous=matches[0];
   if(previous&&C.equal(previous,result.record)&&deleted===(state.collabDeletedRecords||[]).some(x=>x.id===id))return false;
   /* Keep the editor's ordering of existing damage numbers. */
   for(const [name,include] of [['shapes',!deleted],['collabDeletedRecords',deleted]]){
     const items=state[name]||[],index=items.findIndex(x=>x.id===id);
     if(include&&index>=0)items[index]=result.record;
     else if(include)items.push(result.record);
     else if(index>=0)items.splice(index,1);
     state[name]=items;
   }
   return true;
 }
 function renumber(state,meta){
   let total=0;const counts=Object.create(null);
   for(const s of state.shapes){
     if(s.recordKind==='drawing-memo'||s.recordKind==='dimension-line'||s.kind==='dimension')continue;
     const type=s.type||'腐食';s.globalNo=++total;s.typeNo=counts[type]=(counts[type]||0)+1;
     s.autoLabel=type+'-'+s.typeNo;if(s.recordKind==='field-record')s.recordNo=s.typeNo;
   }
   state.nextGlobalNo=total+1;state.typeCounters={...counts};meta.shapeCount=total;
   meta.photoCount=state.shapes.reduce((n,s)=>n+(s.photos?.length||0),0);
 }
 async function binding(target,owner,device){
   const b=await root.SentlogRecords.deltaJournal.readBindingState(target.projectKey);
   insist(!b||b.scope?.ownerId===owner&&b.scope?.projectId===target.projectId&&b.scope?.deviceId===device,
    'この案件には別のログイン先・案件・端末登録の変更履歴があります。元の保存先に保持しています。');
 }
 // A field export reads the saved drawing. The original journal keeps its writer and ACK position.
 function fieldExportScope(saved,target,ctx){
   ctx.validate();
   insist(ctx.pc===false,'現場端末から会社PCへ送信してください。');
   if(!saved)return null;
   insist(saved.scope.ownerId===ctx.owner,'保存時のログイン先が違うため、会社PCへの送信を保留しました。');
   insist(saved.localProjectId===target.projectKey&&saved.scope.projectId===target.projectId,
     '保存時の案件と現在の案件登録が一致しないため、送信を保留しました。');
   return saved.id;
 }
 function workspace(){return JSON.parse(root.SentlogRecords.getItem(WS)||'{"projects":[]}');}
 async function commit(target,edit,ctx,options={}){
   const validate=ctx.validate;
   const store=root.SentlogRecords;
   await store.settled();store.assertSafe();
   if(store.keys().includes(prefix+target.drawingId))await store.ensureDrawingLoaded(target.drawingId);
   validate();
   const ws=workspace(),prior=ws.projects.find(p=>p.id===target.projectKey);
   insist(!ws.projects.some(p=>p.id!==target.projectKey&&p.drawings?.some(d=>d.id===target.drawingId)),
     '同じ図面IDが別の案件にもあります。保存先を確認してください。');
   insist(!prior?.deletedAt,'削除済みの案件です。');
   const project=prior?clone(prior):{id:target.projectKey,name:target.projectName,createdAt:Date.now(),drawings:[]};
   const expected=[[WS,store.getItem(WS)??null]],drawings=project.drawings.map(meta=>{
     // Keeping the metadata ID in the payload preserves an untouched sheet in mergeCommit.
     if(meta.id!==target.drawingId)return {meta,state:null};
     const key=prefix+meta.id,raw=store.getItem(key)??null;expected.push([key,raw]);
     insist(raw||meta.deletedAt,'読み込めていない図面があります。変更を保留しました。');
     return {meta,state:raw?JSON.parse(raw):null};
   });
   let item=drawings.find(d=>d.meta.id===target.drawingId);
   if(!item){
     insist(!options.requireExisting,'この図面はPCにありません。確認一覧から追加してください。');
     const raw=store.getItem(prefix+target.drawingId)??null;
     insist(raw===null,'同じ図面IDの記録が既に端末にあります。');
     expected.push([prefix+target.drawingId,null]);
     const s=target.sheet;
     const meta={id:target.drawingId,name:s.name,sourceType:'pdf',fileName:s.fileName,pageCount:s.frame.pageCount,shapeCount:0,createdAt:Date.now()};
     item={meta,state:{project:project.name,sourceType:'pdf',fileName:s.fileName,...clone(s.frame),currentPage:1,
       shapes:[],nextGlobalNo:1,typeCounters:{},pdfPageInfo:{},leaderMarker:'open-circle'}};
     if(options.seed){item.meta=clone(options.seed.meta);item.state=clone(options.seed.state);}
     drawings.push(item);project.drawings.push(item.meta);
   }
   insist(!item.meta.deletedAt&&item.state,'削除済みの図面です。');
   insist(item.state.sourceType===(options.seed?options.seed.state.sourceType:'pdf'),'図面形式が異なります。');
   checkFrame(item.state,target.sheet);
   const changed=edit(item.state,item.meta);
   if(!changed&&prior?.drawings?.some(d=>d.id===target.drawingId))return;
   const timestamp=Date.now();project.updatedAt=timestamp;item.meta.updatedAt=timestamp;
   validate();
   const result=await root.sentlogSyncView.mergeCommit({id:target.projectId,client_key:target.projectKey},
     {payload:{project,drawings}},JSON.stringify(prior||null),{expectedRecords:expected,extraWrites:[],deltaProjection:{
       companyIntake:true,localProjectId:target.projectKey,drawingId:target.drawingId,expectedRecords:expected,
       scope:{ownerId:ctx.owner,projectId:target.projectId,deviceId:ctx.editorDevice},validate
     }});
   insist(result.applied,'編集または保存が進行中です。次回に反映します。');
   await store.settled();store.assertSafe();validate();
 }
 async function addEmpty(target,ctx){
   const store=root.SentlogRecords;await store.settled();store.assertSafe();ctx.validate();
   const raw=store.getItem(WS)??null,ws=workspace();
   const previous=ws.projects.find(p=>p.id===target.projectKey);
   if(previous){insist(!previous.deletedAt,'削除済みの案件です。');return;}
   const expected=[[WS,raw]],project={id:target.projectKey,name:target.projectName,createdAt:Date.now(),drawings:[]};
   const result=await root.sentlogSyncView.mergeCommit({id:target.projectId,client_key:target.projectKey},
     {payload:{project,drawings:[]}},'null',{expectedRecords:expected,extraWrites:[],deltaProjection:{
       companyIntake:true,localProjectId:target.projectKey,drawingId:null,expectedRecords:expected,
       scope:{ownerId:ctx.owner,projectId:target.projectId,deviceId:ctx.editorDevice},validate:ctx.validate}});
   insist(result.applied,'編集中のため、案件の追加を保留しました。');await store.settled();store.assertSafe();ctx.validate();
 }
 const api={records,cleanRecord,frame,checkFrame,combine,renumber,binding,fieldExportScope,workspace,commit,addEmpty,prefix};
 if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogPcIntakeRecords=api;
})(typeof window==='undefined'?globalThis:window);
