'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
function client(){
 const g={crypto:webcrypto,Blob,setTimeout,clearTimeout,TextEncoder,structuredClone};g.window=g;vm.createContext(g);
 for(const name of ['record-collaboration','blob-sha256','pc-intake-records','pc-intake-files','pc-intake-round'])
   vm.runInContext(fs.readFileSync('sentlog/'+name+'.js','utf8'),g);
 return g;
}
(async()=>{
 const g=client(),R=g.SentlogPcIntakeRecords,C=g.SentlogRecordCollaboration,F=g.SentlogPcIntakeFiles;
 const targetScope={projectKey:'local',projectId:'cloud'};
 const field={owner:'owner',editorDevice:'new-registration',pc:false,validate(){}};
 const historic={id:'binding',localProjectId:'local',scope:{ownerId:'owner',projectId:'cloud',deviceId:'previous-registration'}};
 g.SentlogRecords={deltaJournal:{readBindingState:async()=>historic}};
 assert.equal(R.fieldExportScope(historic,targetScope,field),'binding');
 assert.throws(()=>R.fieldExportScope(historic,targetScope,{...field,owner:'other'}),/ログイン先/);
 assert.throws(()=>R.fieldExportScope(historic,{...targetScope,projectId:'different'},field),/案件登録/);
 assert.throws(()=>R.fieldExportScope(historic,{...targetScope,projectKey:'different'},field),/案件登録/);
 assert.throws(()=>R.fieldExportScope(historic,targetScope,{...field,pc:true}),/現場端末/);
 await assert.rejects(R.binding(targetScope,field.owner,field.editorDevice),/端末登録/);
 await assert.rejects(g.SentlogPcIntakeRound.openSheet(field,targetScope),/端末登録/);
 const shape=(id,text)=>({id,kind:'polyline',recordKind:'drawing-memo',memoType:'line',page:1,points:[{x:2,y:3},{x:8,y:9}],memo:text,photos:[]});
 const pc={shapes:[shape('old','PC記入済み')],collabDeletedRecords:[]};
 const left=shape('ipad','北側'),right=shape('iphone','南側');
 R.combine(pc,left,null);R.combine(pc,right,null);R.combine(pc,left,null);
 assert.deepEqual(pc.shapes.map(x=>x.id),['old','ipad','iphone']);
 const changed={...left,memo:'北側の追加'};R.combine(pc,changed,left);
 assert.equal(pc.shapes[1].memo,'北側\n\n北側の追加');
 const old=C.upgrade({...shape('conflict',''),type:'腐食'});const one=C.setField(old,'type','ひび割れ',{actor:{deviceId:'one'},expectedHeads:C.view(old).fields?.type?.headIds||[]});
 const two=C.setField(old,'type','漏水',{actor:{deviceId:'two'},expectedHeads:C.view(old).fields?.type?.headIds||[]});
 R.combine(pc,one,null);const saved=JSON.stringify(pc);assert.throws(()=>R.combine(pc,two,old));assert.equal(JSON.stringify(pc),saved);
 const gone=C.markDeleted(C.upgrade(right),{actor:{deviceId:'field'},expectedToken:C.revisionToken(right)});
 R.combine(pc,gone,right);assert.equal(pc.shapes.some(x=>x.id==='iphone'),false);assert.equal(pc.collabDeletedRecords[0].id,'iphone');
 const parts=new Map(),calls=[];
 const ctx={owner:'owner',validate:()=>true,request:async(path,options)=>{
   const k=path.replace('/authenticated/','/');calls.push([k,options?.method||'GET']);
   if(options?.method==='POST'){
     if(parts.has(k))return Response.json({error:'Duplicate'},{status:409});
     parts.set(k,options.body);return new Response(null,{status:200});
   }
   return new Response(parts.get(k)||null,{status:parts.has(k)?200:404});
 }};
 const blob=new Blob([new Uint8Array(4*1024*1024+317)]),sha=await F.digest(blob,()=>true),target={projectId:'p',drawingId:'d'};
 const info={kind:'pdf',mime:'application/pdf',size:blob.size,sha256:sha};
 await F.relay(ctx,target,info,blob);await F.relay(ctx,target,info,blob);
 assert.equal(parts.size,2);assert.equal((await F.relay(ctx,target,info)).size,blob.size);
 parts.set([...parts.keys()][1],new Blob([new Uint8Array(317).fill(1)]));await assert.rejects(F.relay(ctx,target,info));
 const source=fs.readFileSync('sentlog/pc-intake-entry.js','utf8');
 assert(source.includes("await import('./cloud-sync.js"));assert(source.includes("mode.kind==='legacy'"));
 console.log('PASS two device drawings, duplicate and prior revision, PC edits/conflict preservation, explicit delete, multipart retry and corruption');
})().catch(e=>{console.error(e);process.exitCode=1;});
