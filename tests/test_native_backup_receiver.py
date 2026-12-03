"""Synthetic receiver checks. No production account or device data."""
import asyncio
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch
import zipfile

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from sentlog_native_backup_receiver import ZipDestination,Receiver,ReceiveFailure,decode_code,encode_code,BLOCK
from aiortc import RTCConfiguration,RTCPeerConnection

def fixture():
    data=json.dumps({'key':'synthetic','value':{'comment':'test','width':0.2}}).encode()
    manifest={'format':'sentlog-device-raw-backup','version':1,'resetAllowed':False,
              'restorationVerified':False,'crossDatabaseAtomic':False,
              'databases':[{'present':True,'stores':[{'records':1,'files':0,
              'keysStable':True,'recordSha256':[{'path':'record.json','sha256':hashlib.sha256(data).hexdigest()}]}]}]}
    stream=io.BytesIO()
    with zipfile.ZipFile(stream,'w') as z:
        z.writestr('manifest.json',json.dumps(manifest))
        z.writestr('record.json',data)
        z.writestr('必ず読んでください.txt','synthetic fixture')
    return stream.getvalue()

class DestinationTest(unittest.TestCase):
    def test_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            target=Path(tmp)/'新しい.zip';data=fixture()
            d=ZipDestination(target)
            try:
                d.write(data);d.seal(len(data))
                self.assertFalse(target.exists())
                self.assertTrue(d.verify_and_publish()['valid_internal_checksums'])
                self.assertEqual(target.read_bytes(),data)
                self.assertFalse(d.partial.exists())
            finally:d.close()

    def test_corrupt_and_interrupted(self):
        with tempfile.TemporaryDirectory() as tmp:
            for mode in ('corrupt','interrupted'):
                target=Path(tmp)/(mode+'.zip');d=ZipDestination(target)
                try:
                    d.write(b'not a zip')
                    if mode=='corrupt':
                        d.seal(9)
                        with self.assertRaises(Exception):d.verify_and_publish()
                    else:
                        with self.assertRaises(ValueError):d.seal(20)
                        with self.assertRaises(ValueError):d.verify_and_publish()
                    self.assertFalse(target.exists())
                    self.assertTrue(d.partial.exists())
                finally:d.close()

    def test_collision(self):
        with tempfile.TemporaryDirectory() as tmp:
            target=Path(tmp)/'existing.zip';target.write_bytes(b'original')
            with self.assertRaises(FileExistsError):ZipDestination(target)
            self.assertEqual(target.read_bytes(),b'original')
            other=Path(tmp)/'race.zip';d=ZipDestination(other)
            try:
                with self.assertRaises(FileExistsError):ZipDestination(other)
                data=fixture();d.write(data);d.seal(len(data))
                other.write_bytes(b'concurrent')
                with self.assertRaises(FileExistsError):d.verify_and_publish()
                self.assertEqual(other.read_bytes(),b'concurrent')
                self.assertEqual(d.partial.read_bytes(),data)
            finally:d.close()

def transport_state(pc):
    sctp=pc.sctp
    dtls=sctp.transport if sctp else None
    ice=dtls.transport if dtls else None
    return {'connection':pc.connectionState,'ice':pc.iceConnectionState,
            'gathering':pc.iceGatheringState,'signaling':pc.signalingState,
            'dtls':dtls.state if dtls else None,'sctp':sctp.state if sctp else None,
            'iceRole':ice.role if ice else None}

class PeerTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_transport(self):
        # Mandatory real host-candidate path; do not replace with loopback.
        await self.exercise_native_transport()

    async def test_native_loopback_control(self):
        # Diagnostic only: both synthetic peers are on this runner. Compare
        # against the unmodified host candidate test to isolate network
        # routing from DTLS/SCTP. No production patch or browser override.
        with patch('aioice.ice.get_host_addresses',return_value=['127.0.0.1']):
            await self.exercise_native_transport()

    async def test_interrupted_transport_and_fresh_retry(self):
        # A disconnected transfer must never publish a final ZIP.
        # Retry is a fresh single ZIP, not byte-offset resume.
        await self.exercise_native_transport(interrupted=True)
        await self.exercise_native_transport()

    async def test_disk_write_or_sync_failure_never_acknowledges_completion(self):
        # Inject only an output-device fault; no source database or real disk
        # filling. Test the actual receiver state machine and final ACK gate.
        for stage,number,expected in (
            ('write',errno.ENOSPC,'destination-full'),
            ('write',errno.EFBIG,'destination-file-limit'),
            ('fsync',errno.ENOSPC,'destination-full'),
            ('fsync',errno.EIO,'destination-io'),
        ):
            with self.subTest(stage=stage,number=number), tempfile.TemporaryDirectory() as tmp:
                dest=ZipDestination(Path(tmp)/'failed.zip')
                receiver=Receiver(dest)
                receiver.channel=Mock()
                receiver.state='data'
                data=fixture()
                try:
                    receiver.on_message(b'prefix')
                    self.assertEqual(dest.position,6)
                    # The real write method is not invoked when an OS write
                    # raises. fsync error is injected after the real write.
                    if stage=='write':
                        with patch.object(dest,'write',side_effect=OSError(number,'synthetic disk error')):
                            receiver.on_message(data)
                        self.assertEqual(dest.position,6)
                    else:
                        receiver.on_message(data)
                        with patch('sentlog_native_backup_receiver.os.fsync',side_effect=OSError(number,'synthetic flush error')):
                            receiver.on_message(json.dumps({'type':'end','bytes':dest.position}))
                    with self.assertRaises(ReceiveFailure) as error:
                        await receiver.receive()
                    self.assertEqual(error.exception.code,expected)
                    frames=[json.loads(call.args[0]) for call in receiver.channel.send.call_args_list]
                    self.assertEqual(frames[-1],{'type':'abort'})
                    self.assertNotIn('end-ack',[frame['type'] for frame in frames])
                    self.assertFalse(dest.sealed)
                    self.assertFalse(dest.published)
                    self.assertFalse(dest.path.exists())
                    self.assertTrue(dest.partial.exists())
                finally:
                    await receiver.close()
                self.assertTrue(dest.output.closed)
                self.assertTrue(dest.partial.read_bytes().startswith(b'prefix'))
                # A new attempt must not overwrite the failed partial.
                with self.assertRaises(FileExistsError):ZipDestination(dest.path)

    async def test_destination_closed_if_rtc_close_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest=ZipDestination(Path(tmp)/'failed-close.zip')
            receiver=Receiver(dest)
            try:
                with patch.object(receiver.pc,'close',new=AsyncMock(side_effect=RuntimeError('synthetic failure'))):
                    with self.assertRaises(RuntimeError):await receiver.close()
                self.assertTrue(dest.output.closed)
                self.assertTrue(dest.partial.exists())
                self.assertFalse(dest.path.exists())
            finally:
                await receiver.pc.close()
                dest.close()

    async def exercise_native_transport(self,interrupted=False):
        with tempfile.TemporaryDirectory() as tmp:
            dest=ZipDestination(Path(tmp)/'native.zip')
            receiver=Receiver(dest);sender=RTCPeerConnection(RTCConfiguration(iceServers=[]))
            ch=sender.createDataChannel('sentlog-device-zip-v1',ordered=True)
            messages=asyncio.Queue();opened=asyncio.Event()
            ch.on('open',opened.set);ch.on('message',messages.put_nowait)
            phase='pairing'
            try:
                await sender.setLocalDescription(await sender.createOffer())
                offer=decode_code(encode_code(sender.localDescription))
                answer=await receiver.answer(offer)
                await sender.setRemoteDescription(decode_code(encode_code(answer),'answer'))
                try:
                    await asyncio.wait_for(opened.wait(),40)
                except TimeoutError:
                    print(json.dumps({'sender':transport_state(sender),
                                      'receiver':transport_state(receiver.pc),
                                      'channel':ch.readyState}),flush=True)
                    raise
                phase='channel-open'
                print(json.dumps({'phase':phase,'sender':transport_state(sender),'receiver':transport_state(receiver.pc)}),flush=True)
                task=asyncio.create_task(receiver.receive(connect_timeout=40,idle_timeout=15))
                try:
                    ch.send(json.dumps({'type':'hello'}))
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'ready'})
                    data=fixture();ch.send(data)
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'ack','bytes':len(data)})
                    if interrupted:
                        # Deliberately disconnect after receiving bytes but
                        # before the end frame; the partial remains intact.
                        ch.close()
                        with self.assertRaises(RuntimeError):
                            await asyncio.wait_for(task,15)
                        self.assertFalse(dest.published)
                        self.assertFalse(dest.path.exists())
                        dest.close()
                        self.assertEqual(dest.partial.read_bytes(),data)
                        phase='interrupted-protected'
                        print(json.dumps({'phase':phase,'bytes':len(data),'published':False}),flush=True)
                        return
                    ch.send(json.dumps({'type':'end','bytes':len(data)}))
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'end-ack','bytes':len(data)})
                    self.assertTrue((await asyncio.wait_for(task,15))['valid_internal_checksums'])
                    self.assertEqual(dest.path.read_bytes(),data)
                    phase='verified'
                    print(json.dumps({'phase':phase,'bytes':len(data),'zipVerified':True}),flush=True)
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task,return_exceptions=True)
            finally:
                print(json.dumps({'phase':'cleanup-start','lastPhase':phase}),flush=True)
                try:
                    await asyncio.wait_for(sender.close(),10)
                finally:
                    try:
                        await asyncio.wait_for(receiver.close(),10)
                    finally:
                        dest.close()
                print(json.dumps({'phase':'cleanup-complete','lastPhase':phase}),flush=True)

if __name__=='__main__':
    # Diagnostic only. Playwright on Windows needs its default Proactor
    # subprocess support; this control applies solely to the native tests.
    if sys.platform=='win32' and os.environ.get('SENTLOG_TEST_SELECTOR_LOOP')=='1':
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    print(json.dumps({'phase':'runtime','eventLoopPolicy':type(asyncio.get_event_loop_policy()).__name__}),flush=True)
    unittest.main()
