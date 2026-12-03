'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('sentlog/collaboration-sync-runtime.txt','utf8');
const a=source.indexOf('function createIphoneSyncRestartGuard('),b=source.indexOf('window.SentlogIphoneSyncRestartGuard=createIphoneSyncRestartGuard',a);
assert(a>=0&&b>a);
const box={};vm.runInNewContext(source.slice(a,b)+';this.create=createIphoneSyncRestartGuard;',box);
const map=new Map([['sentlogCloudDeviceV1','unchanged'],['unrelated','untouched']]);
const db={getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
let t=1000000,n=0;
const make=(enabled=true,storage=()=>db)=>box.create({enabled,storage,now:()=>t,nonce:()=>String(++n)});
const scope={owner:'owner',device:'registered',project:'heavy',phase:'metadata'};
const check=(g,s,until)=>assert.throws(()=>g.begin(s),e=>e.code==='COLLAB_IPHONE_RESTART_COOLDOWN'&&e.retryAt===until);
const first=make(),ticket=first.begin(scope);
assert(ticket);
t+=20000;
const restarted=make();check(restarted,scope,t+120000);
const other=restarted.begin({...scope,project:'normal'});assert(other);restarted.finish(other);
const file=restarted.begin({...scope,phase:'files'});assert(file);restarted.finish(file);
const second=restarted.begin({...scope,device:'second-phone'});assert(second);restarted.finish(second);
const otherOwner=restarted.begin({...scope,owner:'other-owner'});assert(otherOwner);restarted.finish(otherOwner);
t+=10000;check(make(),scope,t+110000);
t+=110000;const resumed=make(),next=resumed.begin(scope);assert(next);
first.finish(ticket); // delayed completion cannot clear a newer attempt
t+=20000;const twice=make();check(twice,scope,t+600000);
t+=600000;const healthy=make(),last=healthy.begin(scope);assert(last);healthy.finish(last);
assert.equal(map.size,2);
const clean=make(),again=clean.begin(scope);clean.finish(again);
assert(make().begin(scope)); // a normal completion does not impose cooldown
assert.equal(make(false).begin(scope),null);
assert.equal(make(true,()=>{throw Error('storage unavailable')}).begin(scope),null);
assert.equal(map.get('sentlogCloudDeviceV1'),'unchanged');
assert.equal(map.get('unrelated'),'untouched');
// Separate tabs: if an original page really was alive, it can clear its own
// waiting marker as soon as it finishes, without clearing a later attempt.
const separate={...scope,project:'tab'};
const live=make(),liveTicket=live.begin(separate);check(make(),separate,t+120000);live.finish(liveTicket);assert(make().begin(separate));
assert(source.indexOf("restartTicket=window.SentlogIphoneSyncRestartGuard?.begin({owner:context.owner,device:deviceId")<source.indexOf("if(lp){collaborationNormalizeStored([id],context);"));
assert(source.includes("phase:'files'"));
assert.equal((source.match(/SentlogIphoneSyncRestartGuard\?\.finish\(restartTicket\)/g)||[]).length,2);
console.log('PASS interrupted iPhone sync: persistent project/phase cooldown, bounded retry, independent scopes, no data or device marker writes, stale completion fence');
