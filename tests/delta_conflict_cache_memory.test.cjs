'use strict';
// Full delta replica, a synthetic server and a real immutable collaboration model.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const C=require('../sentlog/record-collaboration.js');
const D=require('../sentlog/delta-sync-core.js');
let views=0;
const counted={...C,view(value){views++;return C.view(value);}};
const root={window:null,SentlogRecordCollaboration:counted,JSON,console,TextEncoder,
 setTimeout,clearTimeout};
root.window=root;vm.createContext(root);
vm.runInContext(fs.readFileSync('sentlog/delta-sync-core.js','utf8'),root);
const Real=root.SentlogDeltaSyncCore;
const scope={ownerId:'owner',projectId:'project',deviceId:'phone'};
const first=C.upgrade({id:'first',kind:'point',photos:[],memo:'initial'});
const second=C.upgrade({id:'second',kind:'point',photos:[],memo:'new'});
const key=Real.keyOf('drawing','first'),secondKey=Real.keyOf('drawing','second');
const initial={version:2,scope,records:{[key]:first},cursor:0,outbox:[]};
let stored=structuredClone(initial),writes=0,requestCount=0;
const store={getScope:()=>scope,read:async()=>structuredClone(stored),
 write:async next=>{writes++;stored=structuredClone(next);}};
const nextEvent=Real.diffRecord(null,second,{projectId:'project',drawingId:'drawing',deviceId:'phone',eventId:'fresh'});
let deliver=false;
const transport={
 online:()=>true,
 push:async()=>{throw Error('Unexpected upload');},
 list:async()=>{requestCount++;if(deliver&&stored.cursor===0)return [{seq:1,event:nextEvent}];return [];}
};
const replica=Real.createReplica({...scope,store,transport,reconcileIntervalMs:0,requestTimeoutMs:30000});
(async()=>{
 await replica.start();
 assert.equal(views,1,'first unchanged state needs one conflict count');
 for(let i=0;i<25;i++)await replica.sync();
 assert.equal(views,1,'no-change polling must not materialize the same revision graphs again');
 assert.equal(writes,0,'an empty read must never write or compact the replica');
 deliver=true;
 const result=await replica.sync();
 assert.equal(result.received,1);
 assert.equal(writes,1,'new server event is durably applied exactly once');
 assert.equal(stored.cursor,1);
 assert.equal(stored.records[secondKey]?.id,'second');
 assert.equal(views,3,'new immutable state must invalidate and recount both records exactly once');
 for(let i=0;i<15;i++)await replica.sync();
 assert.equal(views,3,'new stable state must not repeatedly rebuild its conflict graphs');
 replica.close();
 console.log('PASS delta conflict count: 40 no-change cycles with only two actual immutable-state views; new event rechecked and preserved');
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;});
