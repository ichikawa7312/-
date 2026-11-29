/* Development-only old-device recovery receipt inspection.
 * No application integration, writes, ACK, rebinding, or network replay.
 * Compare durable replica outbox units against the exact authenticated,
 * pinned project head using the CURRENT registration only.
 */
'use strict';
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
const {createHash}=require('node:crypto');
const fields=['ownerId','projectId','deviceId'];
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const valid=v=>typeof v==='string'&&v.length>0&&v.length<=512;
const same=(a,b)=>!!a&&!!b&&fields.every(k=>a[k]===b[k]);
const canon=v=>JSON.stringify(C.canonical(v));
const bytes=v=>Buffer.byteLength(v,'utf8');
const hash=v=>createHash('sha256').update(v).digest('hex');
function need(ok,code,message){if(!ok)throw Object.assign(Error(message),{code});}
function queue(state){
  D.validateState(state,state.scope);
  const entries=[...state.outbox.map(event=>({event,blocked:false})),
    ...(state.blockedOutbox||[]).map(({event,reason})=>({event,reason,blocked:true}))];
  need(entries.length<=10000,'RECOVERY_LIMIT','Too many local pending units');
  let total=0;
  for(const entry of entries){
    total+=bytes(canon(entry));
    need(total<=8*1024*1024,'RECOVERY_LIMIT','Pending metadata exceeds inspection budget');
  }
  return canon(entries);
}
async function inspectPending({oldState,scope,baselineId,transport,currentScope,signal}={}){
  need(oldState?.scope&&scope&&fields.every(k=>valid(oldState.scope[k])&&valid(scope[k]))&&
    oldState.scope.ownerId===scope.ownerId&&oldState.scope.projectId===scope.projectId&&
    oldState.scope.deviceId!==scope.deviceId&&valid(baselineId),
    'RECOVERY_SCOPE','Different device registrations for the same owner and project are required');
  const oldScope={...oldState.scope},current={...scope},cursorAtStart=oldState.cursor;
  need(typeof currentScope==='function'&&typeof transport?.getScope==='function'&&
    typeof transport?.inspect==='function'&&typeof transport?.list==='function',
    'RECOVERY_CONFIG','Read-only scoped transport is required');
  const check=()=>need(!signal?.aborted&&same(current,currentScope())&&same(current,transport.getScope()),
    'RECOVERY_SCOPE_CHANGED','Account, current registration or recovery operation changed');
  check();
  const snapshot=queue(oldState),units=JSON.parse(snapshot),byEvent=new Map(),byGroup=new Map();
  const result=units.map(({event,blocked})=>({kind:event.kind==='atomic-group'?'group':'solo',
    id:event.groupId||event.eventId,events:D.eventsOf(event).length,previouslyBlocked:blocked,
    state:'not-in-project-head'}));
  units.forEach(({event},i)=>{
    for(const e of D.eventsOf(event))byEvent.set(e.eventId,i);
    if(event.kind==='atomic-group')byGroup.set(event.groupId,i);
  });
  const inspect=async()=>{
    check();const mode=await transport.inspect({signal});check();
    need(same(mode,current)&&mode.enabled===true&&mode.baseline?.baselineId===baselineId&&
      mode.baseline.state==='active'&&mode.baseline.ownerId===current.ownerId&&
      mode.baseline.projectId===current.projectId&&Number.isSafeInteger(mode.headSeq)&&mode.headSeq>=0,
      'RECOVERY_BASELINE','Authenticated active baseline/head does not match the saved project');
    return mode.headSeq;
  };
  const head=await inspect();
  need(head>=cursorAtStart&&head<=200000,'RECOVERY_LIMIT','Head is outside the verified inspection range');
  let cursor=0,readBytes=0;
  while(cursor<head){
    check();const rows=await transport.list(current.projectId,cursor,100,{signal});check();
    need(Array.isArray(rows)&&rows.length>0&&rows.length<=100&&rows.headSeq===head,
      'RECOVERY_HEAD_CHANGED','Incomplete page or project head changed; start over');
    for(const row of rows){
      need(row&&row.seq===cursor+1,'RECOVERY_SEQUENCE','Missing or reordered receipt');
      const grouped=own(row,'group');
      const entry=grouped?row.group:row.event;
      D.validateOutboxEntry(entry);
      const end=grouped?row.endSeq:row.seq;
      need(grouped?(entry.kind==='atomic-group'&&!own(row,'event')&&end===row.seq+entry.events.length-1):
        (entry.kind!=='atomic-group'&&!own(row,'endSeq')&&!own(row,'groupId')),
        'RECOVERY_SEQUENCE','Partial or invalid atomic receipt');
      need(entry.projectId===current.projectId&&end<=head,'RECOVERY_SCOPE','Foreign or unpinned receipt');
      readBytes+=bytes(canon(row));need(readBytes<=64*1024*1024,'RECOVERY_LIMIT','Receipt scan exceeds inspection budget');
      const affected=new Set(D.eventsOf(entry).map(e=>byEvent.get(e.eventId)).filter(i=>i!==undefined));
      if(grouped&&byGroup.has(entry.groupId))affected.add(byGroup.get(entry.groupId));
      for(const i of affected){
        const local=units[i].event,r=result[i];
        const exact=grouped===(local.kind==='atomic-group')&&C.equal(local,entry);
        if(r.state==='not-in-project-head'&&exact){
          r.state='accepted-exact';r.startSeq=row.seq;r.endSeq=end;
        }else{
          r.state='collision-or-partial';delete r.startSeq;delete r.endSeq;
        }
      }
      cursor=end;
    }
    need(rows.hasMore===(cursor<head),'RECOVERY_SEQUENCE','Receipt end marker does not match pinned head');
  }
  need(await inspect()===head,'RECOVERY_HEAD_CHANGED','Project changed during inspection; start over');
  check();
  need(same(oldState.scope,oldScope)&&oldState.cursor===cursorAtStart&&queue(oldState)===snapshot,
    'RECOVERY_LOCAL_CHANGED','Local pending queue changed; retain it and start over');
  return {version:1,kind:'old-device-receipt-inspection',baselineId,headSeq:head,
    oldScope,currentScope:current,queueSha256:hash(snapshot),units:result,
    counts:{acceptedExact:result.filter(r=>r.state==='accepted-exact').length,
      absentFromProjectHead:result.filter(r=>r.state==='not-in-project-head').length,
      collisionOrPartial:result.filter(r=>r.state==='collision-or-partial').length,
      previouslyBlocked:result.filter(r=>r.previouslyBlocked).length},
    // Even exact receipt matches do not authorize deleting a local entry.
    // Absence in this project's head is not owner-wide nonexistence; a new
    // registration cannot reuse an old envelope. WAL, files and physical
    // ownership must be verified separately before any migration can apply.
    walVerified:false,originalFilesVerified:false,deviceOwnershipVerified:false,readyForReplay:false};
}
module.exports={inspectPending};
