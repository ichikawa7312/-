/* Dedicated, narrowly scoped download bridge for ONE streamed ZIP.
 * Scope must be ./device-backup-download/ only.
 * Never fetches, caches, reads, or modifies local application data.
 */
'use strict';
const sessions=new Map();
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
self.addEventListener('message',event=>{
 const msg=event.data||{};
 if(msg.type!=='sentlog-zip-open'||!self.isSecureContext)return;
 const control=event.ports?.[0],streamPort=event.ports?.[1];
 if(!control||!streamPort||typeof msg.token!=='string'||!/^[0-9a-f-]{36}$/i.test(msg.token))return;
 const filename=String(msg.filename||'sentlog-backup.zip').replace(/[^\w.\-]/g,'_').slice(0,100);
 if(sessions.has(msg.token)){control.postMessage({type:'error'});return;}
 sessions.set(msg.token,{port:streamPort,filename,used:false});
 control.postMessage({type:'ready'});
 control.close();
});
self.addEventListener('fetch',event=>{
 const url=new URL(event.request.url);
 if(event.request.method!=='GET'||!url.pathname.endsWith('/device-backup-download/receive.html'))return;
 const token=url.searchParams.get('token')||'';
 const session=sessions.get(token);
 if(!session||session.used)return;
 session.used=true;sessions.delete(token);
 const port=session.port;
 let awaiting=false,closed=false,received=0;
 const stream=new ReadableStream({
  start(controller){
   port.onmessage=event=>{
    if(closed)return;
    const msg=event.data||{};
    if(msg.type==='chunk'){
     awaiting=false;
     const data=msg.buffer;
     if(!(data instanceof ArrayBuffer)){closed=true;controller.error(new Error('Invalid ZIP block'));port.postMessage({type:'abort'});port.close();return;}
     received+=data.byteLength;
     if(!Number.isSafeInteger(received)){closed=true;controller.error(new Error('Invalid ZIP size'));port.postMessage({type:'abort'});port.close();return;}
     controller.enqueue(new Uint8Array(data));
    }else if(msg.type==='end'){
     // Older producers have no byte count; keep their protocol compatible.
     // New producers require a matching completion ACK.
     if(msg.bytes!==undefined&&msg.bytes!==received){closed=true;controller.error(new Error('ZIP length mismatch'));port.postMessage({type:'abort'});port.close();return;}
     closed=true;controller.close();
     port.postMessage({type:'end-ack',bytes:received});port.close();
    }else if(msg.type==='abort'){
     closed=true;controller.error(new Error('ZIP download aborted'));port.close();
    }
   };
   port.start();
  },
  pull(controller){
   if(!awaiting&&!closed){awaiting=true;port.postMessage({type:'next'});}
  },
  cancel(){
   if(!closed){closed=true;port.postMessage({type:'abort'});port.close();}
  }
 },{highWaterMark:1});
 event.respondWith(new Response(stream,{headers:{
  'Content-Type':'application/zip',
  'Content-Disposition':'attachment; filename="'+session.filename+'"',
  'Cache-Control':'no-store, no-transform',
  'X-Content-Type-Options':'nosniff'
 }}));
});
