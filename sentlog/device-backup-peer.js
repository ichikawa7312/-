/* Experimental LAN peer transport, not loaded by the backup UI.
 * Pairing and user authorization are deliberately outside this module.
 * Use an authenticated, reliable, ordered RTCDataChannel; no network discovery,
 * STUN/TURN, app storage, or cloud access is performed here.
 * One ZIP byte stream; protocol blocks are NOT separate ZIP files.
 */
(function(root){
'use strict';
const BLOCK=16*1024;
function checkChannel(ch){
 if(ch.ordered!==true||ch.maxRetransmits!=null||ch.maxPacketLifeTime!=null)
  throw Error('A reliable ordered data channel is required');
 ch.binaryType='arraybuffer';
}
function send(ch,message){ch.send(JSON.stringify(message));}
function parse(value){if(typeof value!=='string')throw Error('Invalid control frame');return JSON.parse(value);}
function add(ch,type,fn){ch.addEventListener(type,fn);}
function attachSender(ch,port){
 checkChannel(ch);
 let state='hello',position=0,pending=null,offset=0,expected=0,endBytes=null,ended=false;
 function fail(){
  if(ended)return;ended=true;
  try{send(ch,{type:'abort'});}catch{}
  try{port.postMessage({type:'abort'});}catch{}
  port.close();try{ch.close();}catch{}
 }
 function next(){
  if(endBytes!==null){
   if(endBytes!==position)throw Error('ZIP length mismatch');
   state='end';send(ch,{type:'end',bytes:position});return;
  }
  state='credit';port.postMessage({type:'next'});
 }
 function fragment(){
  const part=pending.subarray(offset,Math.min(offset+BLOCK,pending.length));
  expected=position+part.length;
  if(!Number.isSafeInteger(expected)||ch.bufferedAmount>BLOCK)throw Error('Invalid or congested peer');
  state='ack';ch.send(part);
 }
 add(ch,'message',event=>{
  if(ended)return;
  try{
   const msg=parse(event.data);
   if(msg.type==='abort')throw Error('Receiver stopped');
   if(state==='hello'&&msg.type==='ready'){next();return;}
   if(state==='ack'&&msg.type==='ack'&&msg.bytes===expected){
    offset+=expected-position;position=expected;
    if(offset<pending.length){fragment();return;}
    pending=null;offset=0;next();return;
   }
   if(state==='end'&&msg.type==='end-ack'&&msg.bytes===position){
    ended=true;port.postMessage({type:'end-ack',bytes:position});port.close();return;
   }
   throw Error('Unexpected peer response');
  }catch{fail();}
 });
 port.onmessage=event=>{
  if(ended)return;
  try{
   const msg=event.data||{};
   if(msg.type==='abort'){fail();return;}
   if(msg.type==='chunk'&&state==='credit'&&msg.buffer instanceof ArrayBuffer&&msg.buffer.byteLength>0){
    pending=new Uint8Array(msg.buffer);offset=0;fragment();return;
   }
   if(msg.type==='end'&&endBytes===null&&(state==='credit'||state==='ack')&&Number.isSafeInteger(msg.bytes)){
    endBytes=msg.bytes;if(state==='credit')next();return;
   }
   throw Error('Unexpected ZIP producer frame');
  }catch{fail();}
 };
 port.start();
 add(ch,'close',fail);add(ch,'error',fail);
 function hello(){try{send(ch,{type:'hello'});}catch{fail();}}
 if(ch.readyState==='open')hello();else add(ch,'open',hello);
 return {abort:fail};
}
function attachReceiver(ch,destination){
 checkChannel(ch);
 let state='hello',position=0,writing=false,ended=false,committed=false;
 // destination is a NEW, explicitly selected output; write/close/abort may
 // wrap a PC FileSystemWritableFileStream. size() must independently read it.
 async function fail(){
  if(ended)return;ended=true;
  try{send(ch,{type:'abort'});}catch{}
  if(!committed)try{await destination.abort();}catch{}
  try{ch.close();}catch{}
 }
 add(ch,'close',()=>{void fail();});add(ch,'error',()=>{void fail();});
 add(ch,'message',async event=>{
  if(ended)return;
  try{
   if(writing)throw Error('Peer sent data without acknowledgment');
   if(typeof event.data==='string'){
    const msg=parse(event.data);
    if(msg.type==='abort'){await fail();return;}
    if(state==='hello'&&msg.type==='hello'){state='data';send(ch,{type:'ready'});return;}
    if(state!=='data'||msg.type!=='end'||msg.bytes!==position||position<=0)
     throw Error('Invalid end frame');
    writing=true;await destination.close();committed=true;
    if(ended)return;
    if(await destination.size()!==position)throw Error('Saved ZIP length mismatch');
    if(ended)return;
    send(ch,{type:'end-ack',bytes:position});ended=true;return;
   }
   if(state!=='data'||!(event.data instanceof ArrayBuffer)||event.data.byteLength<1||event.data.byteLength>BLOCK)
    throw Error('Invalid data frame');
   const bytes=new Uint8Array(event.data);
   if(!Number.isSafeInteger(position+bytes.length))throw Error('ZIP too large');
   writing=true;await destination.write(bytes);
   if(ended)return;
   position+=bytes.length;writing=false;send(ch,{type:'ack',bytes:position});
  }catch{await fail();}
 });
 return {abort:fail};
}
// Receiver-side destination. Only call after explicit authorization of a NEW
// empty output file. Never open a source file, or replace a nonempty file.
// OPFS handles are used only by isolated synthetic tests; a PC UI may supply
// a user-selected FileSystemFileHandle. No picker or pairing is done here.
async function openEmptyZipDestination(handle){
 if(handle?.kind!=='file'||!String(handle.name).toLowerCase().endsWith('.zip')||
    typeof handle.createWritable!=='function')throw Error('A new ZIP file is required');
 if((await handle.getFile()).size!==0)throw Error('Refusing to replace a nonempty file');
 const stream=await handle.createWritable({keepExistingData:false,mode:'exclusive'});
 let phase='open';
 return {
  async write(bytes){
   if(phase!=='open')throw Error('Destination not writable');
   await stream.write(bytes);
  },
  async close(){
   if(phase!=='open')throw Error('Destination not writable');
   // Detect a nonempty destination changed by another writer before commit.
   // This check is not an atomic filesystem compare-and-swap.
   if((await handle.getFile()).size!==0)throw Error('Destination changed before commit');
   if(phase!=='open')throw Error('Destination was cancelled');
   phase='closing';
   try{await stream.close();phase='closed';}
   catch(error){phase='failed';throw error;}
  },
  async size(){
   if(phase!=='closed')throw Error('Destination not committed');
   return (await handle.getFile()).size;
  },
  async abort(){
   if(phase==='closed'||phase==='aborted')return;
   phase='aborted';await stream.abort();
  }
 };
}
const api={attachSender,attachReceiver,openEmptyZipDestination,BLOCK};
if(typeof module==='object'&&module.exports)module.exports=api;else root.SentlogBackupPeer=api;
})(typeof globalThis!=='undefined'?globalThis:self);
