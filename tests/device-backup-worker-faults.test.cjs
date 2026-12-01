// Fault-injected worker tests: no live IndexedDB, no network, no user files.
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../sentlog/device-backup-worker.js'),'utf8');
function setup({failOpen=false,failRemove=false,shortWrite=false,quota=false}={}){
 const calls=[],messages=[];
 const writer={write(b){return shortWrite?b.length+1:b.length;},flush(){},close(){calls.push('close');}};
 const file={async createSyncAccessHandle(){if(failOpen)throw Error('simulated access handle failure');return writer;}};
 const folder={async getFileHandle(name,options){calls.push(['file',name,options.create]);return file;}};
 const dir={async getDirectoryHandle(name,options){calls.push(['temporary',name,options.create]);return folder;},
  async removeEntry(name,options){calls.push(['remove',name,options.recursive]);if(failRemove)throw Error('simulated locked file');}};
 const root={async getDirectoryHandle(name,options){calls.push(['namespace',name,options.create]);return dir;}};
 const context=vm.createContext({self:{postMessage:m=>messages.push(m)},importScripts(){},
  navigator:{storage:{getDirectory:async()=>root,estimate:async()=>({quota:1024**3,usage:quota?1024**3:0})}},
  crypto:{randomUUID:()=> 'synthetic-attempt'},AbortController,Blob,Uint8Array,setTimeout,clearTimeout});
 vm.runInContext(source,context);
 return {context,calls,messages,job:{cancel:new AbortController()},dir};
}
test('OPFS access-handle failure removes only the current staging directory',async()=>{
 const x=setup({failOpen:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),/access handle failure/);
 assert.deepEqual(x.calls,[
  ['namespace','sentlog-device-backup-temp-v1',true],
  ['temporary','backup-synthetic-attempt',true],['file','snapshot.zip',true],
  ['remove','backup-synthetic-attempt',true]]);
});
test('staging cleanup failure is reported rather than pretending capacity was recovered',async()=>{
 const x=setup({failOpen:true,failRemove:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),{code:'BACKUP_STAGING_CLEANUP'});
});
test('quota refusal never creates a temporary archive',async()=>{
 const x=setup({quota:true});
 await assert.rejects(x.context.makeSink(x.job,null,null),{code:'BACKUP_QUOTA'});
 assert.deepEqual(x.calls,[]);
});
test('invalid write count rejects and only the failed temporary ZIP is eligible for cleanup',async()=>{
 const x=setup({shortWrite:true});
 const sink=await x.context.makeSink(x.job,null,null);
 await assert.rejects(sink.write(new Uint8Array(8)),/ZIPを保存できません/);
 await sink.abort();await x.context.removeStaging(sink);
 assert.deepEqual(x.calls.slice(-2),['close',['remove','backup-synthetic-attempt',true]]);
});
test('stream wait responds to cancel without waiting 45 seconds for a browser consumer', {timeout:1000},async()=>{
 const x=setup();
 const port={start(){},close(){},postMessage(){}};
 const sink=await x.context.makeSink(x.job,null,port);
 const pending=sink.write(new Uint8Array(8));
 x.job.cancel.abort();
 await assert.rejects(pending,{code:'BACKUP_CANCELLED'});
 await sink.abort();
 assert.deepEqual(x.calls,[]);
});
test('cleanup confirmation is not acknowledged when a staging directory is locked',async()=>{
 const x=setup({failRemove:true});
 x.context.fixture={kind:'opfs',dir:x.dir,id:'backup-synthetic-attempt'};
 vm.runInContext('completed=fixture',x.context);
 await x.context.self.onmessage({data:{type:'remove'}});
 assert.equal(x.messages[0].type,'cleanup-failed');
 assert.equal(vm.runInContext('completed===fixture',x.context),true);
});
