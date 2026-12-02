"""Feasibility test: published read-only ZIP sender -> native WebRTC receiver.

Only synthetic records in a temporary browser profile and a newly created
test ZIP. No production account, public relay, STUN/TURN, server, source
writes by the exporter, or modification of browser security settings.
This is not a distributable receiver or a physical iOS/LAN verification.
"""
import argparse
from collections import Counter
import asyncio
import hashlib
import json
import os
from pathlib import Path
import tempfile
import threading
import zipfile
from http.server import ThreadingHTTPServer

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from playwright.async_api import async_playwright
from device_backup_ui import Handler, SEED, READONLY, verify

SIZE=27*1024*1024
SEED_LARGE = r"""async ({count,size}) => {
 const db = await new Promise((resolve,reject)=>{
  const req=indexedDB.open('surveyFieldNoteDB');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try {
  for(let i=0;i<count;i++){
   let bytes=new Uint8Array(size);
   bytes[0]=i+1;bytes[size-1]=255-i;
   let blob=new Blob([bytes],{type:'image/jpeg'});bytes=null;
   await new Promise((resolve,reject)=>{
    const tx=db.transaction('files','readwrite');
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    tx.objectStore('files').put(blob,'photo:D1:GB-'+i);
   });blob=null;
  }
 }finally{db.close();}
}"""
FINGERPRINT = r"""async ({count,size}) => {
 const db=await new Promise((resolve,reject)=>{
  const req=indexedDB.open('surveyFieldNoteDB');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try {
  const result=[];
  for(let i=0;i<count;i++){
   const b=await new Promise((resolve,reject)=>{
    const req=db.transaction('files','readonly').objectStore('files').get('photo:D1:GB-'+i);
    req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
   });
   if(!(b instanceof Blob)||b.size!==size)throw Error('Missing synthetic source blob');
   const digest=await crypto.subtle.digest('SHA-256',await b.arrayBuffer());
   result.push(Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join(''));
  }
  return result;
 }finally{db.close();}
}"""
def expected_hashes(count,size):
    result=[]
    payload=bytearray(size)
    for i in range(count):
        payload[0]=i+1
        payload[-1]=255-i
        result.append(hashlib.sha256(payload).hexdigest())
    return result


SEED_PHOTO=r"""async size=>{
 const db=await new Promise((resolve,reject)=>{
  const req=indexedDB.open('surveyFieldNoteDB');
  req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
 });
 try{
  const bytes=new Uint8Array(size);bytes[0]=173;bytes[size-1]=91;
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('files','readwrite');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
   tx.objectStore('files').put(new Blob([bytes],{type:'image/jpeg'}),'photo:D1:NATIVE');
  });
 }finally{db.close();}
}"""
DECODE=r"""value=>{
 const marker=/^slzip1\s*:/i.exec(value.trim());
 if(!marker)throw Error('No pairing code');
 const token=value.trim().slice(marker[0].length).replace(/\s/g,'');
 const bytes=Uint8Array.from(atob(token.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
 return JSON.parse(new TextDecoder().decode(bytes));
}"""
def host_only(sdp):
    lines=sdp.splitlines()
    assert sum(x.startswith('m=') for x in lines)==1
    assert any(x.startswith('m=application ') for x in lines)
    candidates=[x for x in lines if x.startswith('a=candidate:')]
    assert candidates and all(' typ host' in x for x in candidates)
    return len(candidates)

async def run(engine,gib=False):
    count,size=(32,32*1024*1024) if gib else (1,SIZE)
    payload_bytes=count*size
    fixture={'count':count,'size':size}
    expected=expected_hashes(count,size)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url=f'http://127.0.0.1:{server.server_port}/sentlog/device-backup.html'
    try:
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'new-native-test.zip'
            async with async_playwright() as playwright:
                context=await getattr(playwright,engine).launch_persistent_context(
                    user_data_dir=str(Path(folder)/'source'),headless=True)
                page=context.pages[0] if context.pages else await context.new_page()
                pc=RTCPeerConnection(RTCConfiguration(iceServers=[]))
                completed=asyncio.Event()
                channel_open=asyncio.Event()
                state='hello'
                error=None
                received=0
                channel_count=0
                events=[]
                output=path.open('xb')
                def send(ch,data):
                    ch.send(json.dumps(data,separators=(',',':')))
                @pc.on('connectionstatechange')
                def connection_state():
                    events.append(pc.connectionState)
                @pc.on('datachannel')
                def on_channel(ch):
                    nonlocal channel_count,error
                    channel_count+=1
                    if channel_count!=1 or ch.label!='sentlog-device-zip-v1' or not ch.ordered or ch.maxRetransmits is not None or ch.maxPacketLifeTime is not None:
                        error='unexpected channel'
                        ch.close();completed.set();return
                    channel_open.set()
                    @ch.on('message')
                    def receive(message):
                        nonlocal state,received,error
                        try:
                            if isinstance(message,str):
                                msg=json.loads(message)
                                if state=='hello' and msg.get('type')=='hello':
                                    state='data';send(ch,{'type':'ready'});return
                                if state=='data' and msg.get('type')=='end' and msg.get('bytes')==received and received>payload_bytes:
                                    output.flush();os.fsync(output.fileno());output.close()
                                    assert path.stat().st_size==received
                                    state='complete'
                                    send(ch,{'type':'end-ack','bytes':received})
                                    completed.set();return
                                raise ValueError('Unexpected control')
                            assert state=='data' and isinstance(message,bytes)
                            assert 0<len(message)<=16384 and received+len(message)<=payload_bytes+64*1024*1024
                            assert output.write(message)==len(message)
                            received+=len(message)
                            send(ch,{'type':'ack','bytes':received})
                        except Exception as exc:
                            error=type(exc).__name__
                            try:send(ch,{'type':'abort'})
                            except Exception:pass
                            completed.set()
                try:
                    await page.goto(url)
                    await page.evaluate(SEED)
                    estimate=await page.evaluate('async()=>await navigator.storage.estimate()')
                    assert estimate['quota']-estimate['usage']>payload_bytes+128*1024*1024
                    await page.evaluate(SEED_LARGE,fixture)
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    before=await page.evaluate(READONLY)
                    print(json.dumps({'phase':'seeded','engine':engine,'payloadBytes':payload_bytes}),flush=True)
                    await page.locator('#peer-send').click()
                    await page.wait_for_function("()=>document.querySelector('#peer-local').value.length>0",timeout=30000)
                    offer=await page.evaluate(DECODE,await page.locator('#peer-local').input_value())
                    assert offer['type']=='offer'
                    offer_candidates=host_only(offer['sdp'])
                    await asyncio.wait_for(pc.setRemoteDescription(RTCSessionDescription(sdp=offer['sdp'],type='offer')),timeout=25)
                    await asyncio.wait_for(pc.setLocalDescription(await pc.createAnswer()),timeout=25)
                    answer={'type':pc.localDescription.type,'sdp':pc.localDescription.sdp}
                    answer_candidates=host_only(answer['sdp'])
                    # Published UI accepts the legacy JSON format, avoiding mail/clipboard.
                    await page.locator('#peer-remote').fill(json.dumps(answer))
                    await page.locator('#peer-apply').click()
                    await asyncio.wait_for(channel_open.wait(),timeout=40)
                    print(json.dumps({'phase':'paired','engine':engine,'nativeState':pc.connectionState}),flush=True)
                    assert error is None
                    await page.wait_for_function("()=>!document.querySelector('#start').disabled",timeout=15000)
                    await page.evaluate("""()=>{
                      const Native=Worker;
                      window.Worker=new Proxy(Native,{construct(target,args){
                        const w=Reflect.construct(target,args),post=w.postMessage.bind(w);
                        w.postMessage=(m,t)=>{
                          if(m.type==='start'&&(!m.streamPort||m.saveHandle))throw Error('Not stream-only');
                          return post(m,t);
                        };return w;
                      }});
                    }""")
                    await page.locator('#start').click()
                    await asyncio.wait_for(completed.wait(),timeout=40*60 if gib else 120)
                    assert error is None and state=='complete'
                    await page.locator('#status').filter(has_text='PC側の単一ZIP書き込みと受信容量の照合が完了').wait_for(timeout=15000)
                    assert await page.evaluate(READONLY)==before
                    assert await page.evaluate(FINGERPRINT,fixture)==expected
                    assert verify(path)['valid_internal_checksums']
                    hashes=[]
                    with zipfile.ZipFile(path) as z:
                        assert z.testzip() is None
                        for item in z.infolist():
                            if item.file_size!=size:continue
                            h=hashlib.sha256()
                            with z.open(item) as stream:
                                for block in iter(lambda:stream.read(2*1024*1024),b''):
                                    h.update(block)
                            hashes.append(h.hexdigest())
                    assert Counter(hashes)==Counter(expected)
                    return {'engine':engine,'nativeReceiver':True,'status':'passed',
                            'archiveBytes':received,'payloadBytes':payload_bytes,'sourceHashesVerified':count,'sourceUnchanged':True,
                            'streamOnly':True,'offerCandidates':offer_candidates,
                            'answerCandidates':answer_candidates}
                except Exception as exc:
                    # Never log SDP or candidate addresses, including exception text.
                    print(json.dumps({'engine':engine,'status':'failed',
                         'exception':type(exc).__name__,'nativeState':pc.connectionState,
                         'iceState':pc.iceConnectionState,'events':events,
                         'channelCount':channel_count,'received':received}),flush=True)
                    raise SystemExit(1) from None
                finally:
                    if not output.closed:output.close()
                    await pc.close()
                    await context.close()
    finally:
        server.shutdown();server.server_close()

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--engine',required=True,choices=['chromium','webkit'])
    parser.add_argument('--gib',action='store_true')
    args=parser.parse_args()
    print(json.dumps(asyncio.run(run(args.engine,args.gib))),flush=True)
