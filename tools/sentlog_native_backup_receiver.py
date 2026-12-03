"""Experimental standalone PC receiver for the existing Sentlog LAN ZIP protocol.

Not a production release. No source-device access, STUN/TURN, HTTP server or
account credentials. Run on a trusted LAN, exchange only the intended peer's
code directly, and select a NEW output filename. Do not reset the source.
The sender's end-ack means bytes durably received, NOT full content verification.
Only a successfully independently verified archive is published as .zip.
"""
from __future__ import annotations
import argparse
import asyncio
import base64
import errno
import json
import os
from pathlib import Path
import re
import sys
import time

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from verify_device_backup import verify

BLOCK=16*1024
MAX_CODE=192*1024
MAX_BYTES=2**53-1

class ReceiveFailure(RuntimeError):
    """A fixed, non-sensitive reason for an incomplete transfer."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code=code

def failure_code(exc):
    if isinstance(exc,ReceiveFailure):return exc.code
    # TimeoutError is also an OSError; classify pairing timeout first.
    if isinstance(exc,TimeoutError) and exc.errno is None:return 'TimeoutError'
    if isinstance(exc,OSError):
        # Windows errors can retain winerror even when errno is generic.
        if exc.errno in (errno.ENOSPC,getattr(errno,'EDQUOT',-1)) or getattr(exc,'winerror',None) in (39,112):
            return 'destination-full'
        if exc.errno==errno.EFBIG or getattr(exc,'winerror',None)==223:
            return 'destination-file-limit'
        if isinstance(exc,FileExistsError):return 'FileExistsError'
        return 'destination-io'
    return type(exc).__name__

def validate_description(value,kind):
    if not isinstance(value,dict) or value.get('type')!=kind:
        raise ValueError('Unexpected connection code direction')
    sdp=value.get('sdp')
    if not isinstance(sdp,str) or len(sdp)>128*1024 or not sdp.startswith('v=0'):
        raise ValueError('Invalid SDP')
    lines=sdp.splitlines()
    media=[line for line in lines if line.startswith('m=')]
    candidates=[line for line in lines if line.startswith('a=candidate:')]
    if len(media)!=1 or not media[0].startswith('m=application '):
        raise ValueError('Only a single data channel is permitted')
    if not any(line.lower().startswith('a=fingerprint:sha-256 ') for line in lines):
        raise ValueError('Missing SHA-256 peer fingerprint')
    if not candidates or any(not re.search(r' typ host(?: |$)',line) for line in candidates):
        raise ValueError('Only direct host candidates are permitted')
    return RTCSessionDescription(type=kind,sdp=sdp)

def decode_code(value,kind='offer'):
    if len(value)>MAX_CODE: raise ValueError('Connection code too long')
    value=value.strip()
    marker=re.match(r'^slzip1\s*:',value,re.I)
    if marker:
        token=re.sub(r'[\s\u200b\u200c\u200d\ufeff]','',value[marker.end():])
        if not re.fullmatch(r'[A-Za-z0-9_-]+',token): raise ValueError('Invalid connection code')
        data=base64.b64decode(token+'='*(-len(token)%4),altchars=b'-_',validate=True)
        if len(data)>128*1024: raise ValueError('Connection code too long')
        value=data.decode('utf-8')
    return validate_description(json.loads(value),kind)

def encode_code(description):
    value=json.dumps({'type':description.type,'sdp':description.sdp},separators=(',',':'))
    token=base64.urlsafe_b64encode(value.encode()).decode().rstrip('=')
    return 'SLZIP1:\n'+'\n'.join(token[i:i+64] for i in range(0,len(token),64))

class ZipDestination:
    """Never truncate an existing path. Preserve failed output as .partial."""
    def __init__(self,path):
        self.path=Path(path)
        if self.path.suffix.lower()!='.zip': raise ValueError('A .zip destination is required')
        self.partial=self.path.with_name(self.path.name+'.partial')
        if os.path.lexists(self.path): raise FileExistsError('Final ZIP exists')
        self.output=self.partial.open('xb')
        self.position=0
        self.sealed=False
        self.published=False

    def write(self,data):
        if self.sealed or self.output.closed or not isinstance(data,bytes) or not 0<len(data)<=BLOCK:
            raise ValueError('Invalid ZIP block')
        if self.position+len(data)>MAX_BYTES: raise ValueError('ZIP position overflow')
        if self.output.write(data)!=len(data): raise OSError('Short write')
        self.position+=len(data)
        return self.position

    def seal(self,length):
        if self.sealed or type(length) is not int or length!=self.position or length<=0:
            raise ValueError('Invalid ZIP length')
        self.output.flush()
        os.fsync(self.output.fileno())
        self.output.close()
        if self.partial.stat().st_size!=length: raise OSError('Saved size differs')
        self.sealed=True

    def verify_and_publish(self):
        if not self.sealed or self.published: raise ValueError('ZIP not ready')
        report=verify(self.partial)
        if report.get('valid_internal_checksums') is not True or report.get('sizeBytes')!=self.position:
            raise ValueError('ZIP verification failed')
        # Windows rename refuses an existing destination, including a
        # destination created during transfer. POSIX rename would overwrite;
        # use exclusive hard-link publication instead. Fail closed on
        # unsupported filesystems, keeping the original partial.
        if os.name=='nt':
            os.rename(self.partial,self.path)
        else:
            os.link(self.partial,self.path)
            self.partial.unlink()
        self.published=True
        return report

    def close(self):
        if not self.output.closed: self.output.close()

class Receiver:
    def __init__(self,dest):
        self.dest=dest
        self.pc=RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.state='waiting'
        self.done=asyncio.Event()
        self.connected=asyncio.Event()
        self.channel=None
        self.error=None
        self.error_code=None
        self.last_activity=time.monotonic()
        self.pc.on('datachannel',self.on_channel)
        self.pc.on('connectionstatechange',self.on_connection)
        self.pc.on('iceconnectionstatechange',self.on_connection)

    def fail(self,message,code='transfer-failed'):
        if self.done.is_set(): return
        self.error=message
        self.error_code=code
        self.state='failed'
        if self.channel is not None:
            try:self.send({'type':'abort'})
            except Exception:pass
        self.done.set()

    def on_connection(self):
        if (self.pc.connectionState in ('failed','closed') or
                self.pc.iceConnectionState in ('failed','closed')):
            self.fail('Connection ended before all bytes were received','connection-ended')

    def send(self,value):
        self.channel.send(json.dumps(value,separators=(',',':')))

    def on_channel(self,ch):
        if self.channel is not None or ch.label!='sentlog-device-zip-v1' or not ch.ordered or ch.maxRetransmits is not None or ch.maxPacketLifeTime is not None:
            ch.close()
            self.fail('Unexpected data channel')
            return
        self.channel=ch
        self.state='hello'
        self.last_activity=time.monotonic()
        self.connected.set()
        ch.on('message',self.on_message)
        ch.on('close',lambda:self.fail('Channel closed before all bytes were received','connection-ended'))

    def on_message(self,message):
        if self.done.is_set():return
        self.last_activity=time.monotonic()
        try:
            if isinstance(message,str):
                if len(message)>4096: raise ValueError('Oversized control frame')
                msg=json.loads(message)
                if self.state=='hello' and msg=={'type':'hello'}:
                    self.state='data';self.send({'type':'ready'});return
                if self.state=='data' and isinstance(msg,dict) and set(msg)=={'type','bytes'} and msg.get('type')=='end':
                    self.dest.seal(msg.get('bytes'))
                    # Published sender's final timeout is 15s. A 100GB hash
                    # pass can take much longer. ACK durable byte count only;
                    # independent verification and publication happen later.
                    self.send({'type':'end-ack','bytes':self.dest.position})
                    self.state='sealed';self.done.set();return
                raise ValueError('Unexpected control frame or sender abort')
            if self.state!='data':raise ValueError('Unexpected ZIP data')
            self.send({'type':'ack','bytes':self.dest.write(message)})
        except Exception as exc:
            self.fail(type(exc).__name__,failure_code(exc))

    async def answer(self,offer):
        await asyncio.wait_for(self.pc.setRemoteDescription(offer),30)
        await asyncio.wait_for(self.pc.setLocalDescription(await self.pc.createAnswer()),30)
        return validate_description({'type':self.pc.localDescription.type,'sdp':self.pc.localDescription.sdp},'answer')

    async def receive(self,connect_timeout=180,initial_timeout=600,idle_timeout=90,progress=None,cancelled=None):
        deadline=time.monotonic()+connect_timeout
        last_report=0
        while not self.done.is_set():
            now=time.monotonic()
            if cancelled and cancelled():
                self.fail('Cancelled by PC operator','cancelled')
                break
            if self.state=='waiting' and now>deadline:
                self.fail('Pairing timeout','pairing-timeout')
            if self.state=='hello' and now-self.last_activity>initial_timeout:
                self.fail('ZIP start timeout','start-timeout')
            if self.state=='data' and now-self.last_activity>idle_timeout:
                self.fail('Transfer stalled','transfer-timeout')
            if progress and now-last_report>5:
                progress(self.state,self.dest.position);last_report=now
            try:await asyncio.wait_for(self.done.wait(),1)
            except asyncio.TimeoutError:pass
        if self.error or self.state!='sealed':
            raise ReceiveFailure(self.error_code or 'transfer-failed',self.error or 'Incomplete transfer')
        # Do not delay verification or label the incomplete archive complete.
        if progress:progress('sealed',self.dest.position)
        report=await asyncio.to_thread(self.dest.verify_and_publish)
        self.state='verified'
        return report

    async def close(self):
        # Release the destination even if the RTC shutdown fails. The
        # original device is never accessed by this process.
        try:
            await asyncio.wait_for(self.pc.close(),10)
        finally:
            self.dest.close()

async def run(path):
    print('試験用・未公開。信頼する送信端末のコードを貼り付け、最後に空行を入力してください。')
    lines=[];length=0
    while True:
        line=input()
        if not line.strip():break
        length+=len(line)+1
        if length>MAX_CODE:raise ValueError('Connection code too long')
        lines.append(line)
    offer=decode_code('\n'.join(lines))
    dest=ZipDestination(path)
    receiver=Receiver(dest)
    try:
        answer=await receiver.answer(offer)
        print('次の応答コードを送信端末に貼り付けて適用してください。')
        print(encode_code(answer),flush=True)
        report=await receiver.receive(progress=lambda state,pos:print(f'状態: {state} / 受信: {pos:,} bytes',flush=True))
        print('ZIP内部照合に合格しました。',flush=True)
        print(json.dumps({k:v for k,v in report.items() if k!='file'},ensure_ascii=False),flush=True)
        print('注意：端末全件回収・復元・初期化の安全性は未確認です。')
    finally:
        await receiver.close()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output',type=Path,help='New ZIP path on a trusted PC or external drive')
    args=parser.parse_args()
    # Standalone receiver has no subprocess-based browser automation.
    # Windows Proactor UDP shutdown hung in CI even after a valid ZIP;
    # Selector completed both host-candidate and loopback checks.
    # Keep this policy local to the executable, never set it on import.
    if sys.platform=='win32':
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    try:asyncio.run(run(args.output))
    except (Exception,KeyboardInterrupt) as exc:
        # Do not echo SDP, paths in records, addresses or confidential data.
        print('保存未確認：'+type(exc).__name__+'。途中ファイルは完了ZIPではありません。元端末を初期化しないでください。',file=sys.stderr)
        return 1
    return 0

if __name__=='__main__':
    raise SystemExit(main())
