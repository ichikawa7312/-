'use strict';
const assert=require('node:assert/strict');
const D=require('../sentlog/delta-sync-core.js');
const C=require('../sentlog/record-collaboration.js');
const {inspectPending}=require('../tools/iphone-scope-recovery-plan.cjs');
const old={ownerId:'owner',projectId:'project',deviceId:'previous'},current={...old,deviceId:'current'},baselineId='base';
const event=(id,deviceId=old.deviceId)=>D.diffRecord(null,C.upgrade({id:'record-'+id,memo:id,point:{x:1,y:2},photos:[]}),
  {eventId:id,projectId:old.projectId,drawingId:'drawing',deviceId});
const group=(id,events)=>({schema:1,kind:'atomic-group',groupId:id,projectId:old.projectId,deviceId:old.deviceId,events});
const solo=e=>({event:e});
const grouped=g=>({group:g});
const clone=x=>JSON.parse(JSON.stringify(x));
const local=(outbox,blockedOutbox=[])=>({version:2,scope:{...old},cursor:0,records:{},outbox,blockedOutbox});
function fixture(entries,state){
  let head=0,reads=0,scope={...current},beforeInspect=null,beforeList=null;
  const rows=entries.map(row=>{const seq=head+1;head+=row.group?row.group.events.length:1;
    return row.group?{...row,seq,endSeq:head}:{...row,seq};});
  const transport={getScope:()=>scope,inspect:async()=>{reads++;beforeInspect?.(reads);return {...scope,enabled:true,headSeq:head,
    baseline:{baselineId,state:'active',ownerId:scope.ownerId,projectId:scope.projectId}};},
    list:async(project,after,limit)=>{assert.equal(project,current.projectId);assert.equal(limit,100);
      beforeList?.();const page=rows.filter(row=>row.seq>after).slice(0,1).map(clone);
      Object.defineProperties(page,{headSeq:{value:head},hasMore:{value:page.length>0&&(page[0].endSeq||page[0].seq)<head}});return page;},
    push(){throw Error('inspection must never push')},pushGroup(){throw Error('inspection must never push groups')}};
  return {state,transport,inspect:options=>inspectPending({oldState:state,scope:current,baselineId,transport,currentScope:()=>scope,...options}),
    changeHead:()=>head++,changeScope:()=>{scope={...scope,deviceId:'third'}},
    onInspect:fn=>{beforeInspect=fn},onList:fn=>{beforeList=fn}};
}
(async()=>{
  const a=event('a'),b=event('b'),c=event('c'),d=event('d'),e=event('e'),f=event('f'),g=event('g');
  const acceptedGroup=group('accepted-group',[b,c]),partialGroup=group('partial-group',[d,e]);
  const absentGroup=group('absent-group',[event('x'),event('y')]);
  const original=local([a,acceptedGroup,partialGroup,absentGroup,f],[{event:g,reason:{message:'review'}}]);
  const before=JSON.stringify(original);
  const h=fixture([solo(a),grouped(acceptedGroup),solo(d),solo(event('f','another')),solo(event('remote','another'))],original);
  const result=await h.inspect();
  assert.deepEqual(result.units.map(x=>x.state),['accepted-exact','accepted-exact','collision-or-partial','not-in-project-head','collision-or-partial','not-in-project-head']);
  assert.deepEqual(result.counts,{acceptedExact:2,absentFromProjectHead:2,collisionOrPartial:2,previouslyBlocked:1});
  assert.equal(result.units[1].startSeq,2);assert.equal(result.units[1].endSeq,3);
  assert.equal(result.units[5].previouslyBlocked,true);
  for(const key of ['walVerified','originalFilesVerified','deviceOwnershipVerified','readyForReplay'])assert.equal(result[key],false);
  assert.match(result.queueSha256,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(original),before);
  assert.equal((await h.inspect()).queueSha256,result.queueSha256);
  console.log('PASS exact solo/group receipts, partial group, other-device collision, absent and blocked units; old queue untouched');

  const wrongGroup=group('accepted-group',[event('z')]);
  const changed=fixture([grouped(wrongGroup)],local([acceptedGroup]));
  assert.equal((await changed.inspect()).units[0].state,'collision-or-partial');
  const inGroup=fixture([grouped(group('other-group',[a]))],local([a]));
  assert.equal((await inGroup.inspect()).units[0].state,'collision-or-partial');
  console.log('PASS reused group ID and solo-to-group mismatch cannot be acknowledged');

  const moved=fixture([solo(a)],local([a]));
  moved.onList(()=>moved.changeHead());
  await assert.rejects(moved.inspect(),{code:'RECOVERY_HEAD_CHANGED'});
  const switched=fixture([solo(a)],local([a]));
  switched.onList(()=>switched.changeScope());
  await assert.rejects(switched.inspect(),{code:'RECOVERY_SCOPE_CHANGED'});
  const late=fixture([solo(a)],local([a]));
  late.onInspect(n=>{if(n===2)late.changeHead()});
  await assert.rejects(late.inspect(),{code:'RECOVERY_HEAD_CHANGED'});
  const edited=fixture([solo(a)],local([a]));
  edited.onList(()=>edited.state.outbox.push(b));
  await assert.rejects(edited.inspect(),{code:'RECOVERY_LOCAL_CHANGED'});
  assert.deepEqual(edited.state.outbox,[a,b]);
  const noBaseline=fixture([],local([a]));
  await assert.rejects(noBaseline.inspect({baselineId:'wrong'}),{code:'RECOVERY_BASELINE'});
  const cancelled=new AbortController();cancelled.abort();
  await assert.rejects(noBaseline.inspect({signal:cancelled.signal}),{code:'RECOVERY_SCOPE_CHANGED'});
  const foreign=fixture([solo({...a,projectId:'foreign'})],local([a]));
  await assert.rejects(foreign.inspect(),{code:'RECOVERY_SCOPE'});
  const gap=fixture([solo(a)],local([a]));
  const list=gap.transport.list;
  gap.transport.list=async(...args)=>{const page=await list(...args);page[0].seq=2;return page;};
  await assert.rejects(gap.inspect(),{code:'RECOVERY_SEQUENCE'});
  console.log('PASS changed head, scope, pending queue, bad baseline, abort, foreign project and sequence gap fail closed');
  console.log('RELEASE BLOCKER: no device migration, replay authorization, WAL or original-file verification is supplied by this development-only planner.');
})().catch(error=>{console.error(error);process.exitCode=1;});
