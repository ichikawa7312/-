"""Local synthetic WebRTC handshake diagnostic, not a production transfer test.

No app page, source records, camera/microphone, STUN/TURN, external signaling,
or browser security overrides. Compare offer directions and Chromium modes.
Report only state/count/category; never emit SDP, addresses or credentials.
The separate mandatory 1GiB transfer test remains the release gate.
"""
import json
import socket
import tempfile
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type','text/html; charset=utf-8')
        self.end_headers()
        self.wfile.write(b'<!doctype html><title>Isolated peer diagnostic</title>')
    def log_message(self,*args):
        pass

INIT = r"""offerer => {
 const pc=new RTCPeerConnection({iceServers:[]});
 window.testPeer=pc; window.testEvents=[]; window.pong=false;
 const record=()=>testEvents.push({connection:pc.connectionState,
  ice:pc.iceConnectionState,gathering:pc.iceGatheringState,signaling:pc.signalingState});
 for(const name of ['connectionstatechange','iceconnectionstatechange',
  'icegatheringstatechange','signalingstatechange'])pc.addEventListener(name,record);
 function attach(ch){
  window.testChannel=ch;
  ch.addEventListener('message',e=>{
   if(!offerer&&e.data==='ping')ch.send('pong');
   if(offerer&&e.data==='pong')window.pong=true;
  });
  ch.addEventListener('open',()=>{if(offerer)ch.send('ping');});
 }
 pc.addEventListener('datachannel',e=>attach(e.channel));
 if(offerer)attach(pc.createDataChannel('diagnostic',{ordered:true}));
 record();
}"""
GATHER = r"""async type=>{
 const pc=testPeer;
 await pc.setLocalDescription(await (type==='offer'?pc.createOffer():pc.createAnswer()));
 if(pc.iceGatheringState!=='complete'){
  await new Promise((resolve,reject)=>{
   const finish=()=>{clearTimeout(timer);pc.removeEventListener('icegatheringstatechange',check);resolve();};
   const check=()=>{if(pc.iceGatheringState==='complete')finish();};
   const timer=setTimeout(()=>{pc.removeEventListener('icegatheringstatechange',check);reject(Error('gather timeout'));},12000);
   pc.addEventListener('icegatheringstatechange',check);check();
  });
 }
 return {type:pc.localDescription.type,sdp:pc.localDescription.sdp};
}"""
STATS = r"""async()=>{
 const pc=testPeer, counts={};let error=null;
 try{
  const stats=await pc.getStats();
  for(const item of stats.values()){
   const key=item.type==='candidate-pair'?'pair:'+String(item.state):
    ['local-candidate','remote-candidate'].includes(item.type)?
    item.type+':'+String(item.candidateType)+':'+String(item.protocol):null;
   if(key)counts[key]=(counts[key]||0)+1;
  }
 }catch(e){error=e.name;}
 return {connection:pc.connectionState,ice:pc.iceConnectionState,
  signaling:pc.signalingState,channel:window.testChannel?.readyState||'absent',
  counts,error,events:window.testEvents};
}"""
def candidate_categories(desc):
    result=Counter()
    mdns=[]
    for line in desc['sdp'].splitlines():
        if not line.startswith('a=candidate:'):
            continue
        parts=line.split()
        if len(parts)<8:
            result['malformed']+=1
            continue
        address=parts[4]
        kind='mdns' if address.endswith('.local') else 'ipv6' if ':' in address else 'ipv4'
        result[kind+':'+parts[2].lower()+':'+parts[7]]+=1
        if kind=='mdns':
            mdns.append(address)
    # Test only the names gathered by these isolated browsers. No scanning.
    # Resolution is diagnostic, not a prerequisite or proof of WebRTC success.
    resolution={}
    def resolve(name):
        try:
            resolution[name]=bool(socket.getaddrinfo(name,None,type=socket.SOCK_DGRAM))
        except OSError:
            resolution[name]=False
    threads=[threading.Thread(target=resolve,args=(name,),daemon=True) for name in set(mdns)]
    for thread in threads: thread.start()
    for thread in threads: thread.join(timeout=2)
    return {'categories':dict(result),'mdnsNames':len(set(mdns)),
            'systemResolved':sum(resolution.values()),
            'systemUnresolved':sum(not value for value in resolution.values()),
            'systemPending':len(set(mdns))-len(resolution)}

def launch(p,engine,profile,full=False):
    opts={'user_data_dir':str(profile),'headless':True}
    if engine=='chromium' and full:
        opts['channel']='chromium'
    return getattr(p,engine).launch_persistent_context(**opts)

def probe(p,url,first,second,full,profile):
    report={'offerer':first,'answerer':second,'chromiumFullHeadless':full,
            'pingPong':False}
    contexts=[]
    pages=[]
    try:
        for index,engine in enumerate((first,second)):
            ctx=launch(p,engine,profile/str(index),full)
            contexts.append(ctx)
            page=ctx.pages[0] if ctx.pages else ctx.new_page()
            page.goto(url)
            page.evaluate(INIT,index==0)
            pages.append(page)
        a,b=pages
        offer=a.evaluate(GATHER,'offer')
        b.evaluate("(d)=>testPeer.setRemoteDescription(d)",offer)
        answer=b.evaluate(GATHER,'answer')
        a.evaluate("(d)=>testPeer.setRemoteDescription(d)",answer)
        # Actual data-channel traffic, not simply accepted SDP.
        try:
            a.wait_for_function("()=>window.pong===true",timeout=15000)
            report['pingPong']=True
        except Exception as error:
            report['waitError']=type(error).__name__
        report['offerCandidates']=candidate_categories(offer)
        report['answerCandidates']=candidate_categories(answer)
    except Exception as error:
        # Avoid printing exception text, which might include SDP.
        report['setupError']=type(error).__name__
    finally:
        for index,page in enumerate(pages):
            try: report['side'+str(index)]=page.evaluate(STATS)
            except Exception as error: report['side'+str(index)]={'error':type(error).__name__}
        for ctx in reversed(contexts):
            try: ctx.close()
            except Exception: pass
    print(json.dumps(report),flush=True)
    return report

def main():
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url='http://127.0.0.1:'+str(server.server_port)+'/'
    try:
        with tempfile.TemporaryDirectory() as tmp,sync_playwright() as p:
            matrix=[('chromium','chromium',False),('webkit','webkit',False),
                    ('webkit','chromium',False),('chromium','webkit',False),
                    ('webkit','chromium',True),('chromium','webkit',True)]
            results=[probe(p,url,*case,Path(tmp)/str(i)) for i,case in enumerate(matrix)]
            print(json.dumps({'diagnosticOnly':True,'cases':len(results),
                              'pingPongSucceeded':sum(r['pingPong'] for r in results)}),flush=True)
    finally:
        server.shutdown();server.server_close()
if __name__=='__main__':
    main()
