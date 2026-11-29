'use strict';
// Release v2.28 read-only no-change projection proof.
// The actual app controller is executed; all snapshots and bytes are synthetic.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const code=fs.readFileSync('sentlog/delta-sync-app-journal.js','utf8');
const WS='surveyFieldNoteWorkspaceV1',DRAW='surveyFieldNoteDrawingV1:';
async function scenario({mobile,large=false}){
 const scope={ownerId:'owner',projectId:'cloud',deviceId:'phone'};
 const raw=new Map([[WS,JSON.stringify({projects:[{id:'local',drawings:[{id:'drawing'}]}]})],
 [DRAW+'drawing',JSON.stringify({shapes:[{id:'record',memo:large?'x'.repeat(1024*1024):'hello'}],collabDeletedRecords:[]})]]);
 let revision=2,ackedSeq=1,token=Object.freeze({version:1}),pending=false,recordPending=false;
 let captures=0,snapshots=0,projects=0,applies=0,observed=[];
 const journal={version:1,
  claim:async()=>null,
  assertFence(){return true;},
  bindingFor(){return {phase:'active',ackedSeq};}
 };
 const records={deltaJournal:journal,ready:true,get recordRevision(){return revision;},
  get pending(){return pending;},get recordPending(){return recordPending;},
  async settled(){},getItem:key=>raw.get(key)||null};
 const bridge={
  async project(template){projects++;return {project:template.project,drawings:template.drawings,metadataRecords:{}};},
  close(){}
 };
 const B={
  captureProject(){
   captures++;const project=JSON.parse(raw.get(WS)).projects[0];
   return {project,drawings:project.drawings.map(d=>({meta:d,state:JSON.parse(raw.get(DRAW+d.id))}))};
  },
  createBridge:()=>bridge
 };
 const context={window:null,navigator:{userAgent:mobile?'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)':'Mozilla/5.0 (Windows NT 10.0)'},
  structuredClone,JSON,console,SentlogDeltaAppBridge:B,SentlogDeltaSyncCore:{},SentlogRecordCollaboration:{}};
 context.window=context;vm.createContext(context);vm.runInContext(code,context);
 const api=context.SentlogDeltaAppJournal;
 const replica={isSnapshotCurrent:t=>t===token,
  async snapshotWithStatus(){snapshots++;return {snapshot:{scope},snapshotToken:token};}};
 const applyProjection=async(projection,ctx)=>{
  applies++;assert(ctx.validate(),'safe projection must validate exact replica');
  observed.push(projection.drawings[0].state.shapes[0].memo.slice(0,22));
  return {applied:true};
 };
 let allowProject=true;
 const c=api.createController({records,scope,localProjectId:'local',
  replica,replicaStore:{read:async()=>({})},bridge,currentScope:()=>scope,
  canProject:()=>allowProject,applyProjection});
 const first=await c.project();assert.equal(first.applied,true);
 assert.equal(projects,1);assert.equal(snapshots,1);
 const count=large?50:5;
 for(let n=0;n<count;n++)assert.equal((await c.project()).applied,true);
 assert.equal(projects,mobile?1:count+1,'iOS alone should skip unchanged heavy reconstruction');
 assert.equal(snapshots,mobile?1:count+1,'unchanged iOS must not clone whole replica');

 // A durable local edit MUST invalidate the fast path.
 raw.set(DRAW+'drawing',JSON.stringify({shapes:[{id:'record',memo:'edit '+revision}],collabDeletedRecords:[]}));
 revision++;
 const edit=await c.project();
 assert.equal(edit.applied,true);assert.equal(observed.at(-1),'edit 2');
 assert.equal(projects,mobile?2:count+2);
 // Server receive always replaces snapshot token. No old projection proof survives.
 token=Object.freeze({version:2});
 await c.project();assert.equal(projects,mobile?3:count+3);
 // WAL acknowledgement advances without a drawing edit.
 ackedSeq++;
 await c.project();assert.equal(projects,mobile?4:count+4);
 // An active editor blocks projection even when memory proof would otherwise match.
 allowProject=false;const before=projects;
 assert.equal((await c.project()).deferred,true);assert.equal(projects,before);
 allowProject=true;
 // A write still in flight is not a durable unchanged observation.
 pending=true;
 assert.equal((await c.project()).deferred,true);assert.equal(projects,before+1);
 pending=false;recordPending=true;
 await c.project();assert.equal(projects,before+2);
 recordPending=false;
 // When a writer lacks a monotonic revision, disable the optimization safely.
 Object.defineProperty(records,'recordRevision',{get(){return undefined;},configurable:true});
 await c.project();await c.project();assert.equal(projects,before+4);
 c.close();
 console.log('PASS '+(mobile?'iOS':'desktop')+' projection safety: record/replica/WAL edits guarded, no false cache success; '+captures+' snapshots, '+applies+' durable projections');
}
(async()=>{await scenario({mobile:true,large:true});await scenario({mobile:false});})()
.catch(e=>{console.error(e.stack||e);process.exitCode=1;});
