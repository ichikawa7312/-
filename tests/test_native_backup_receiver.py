"""Synthetic receiver checks. No production account or device data."""
import asyncio
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from sentlog_native_backup_receiver import ZipDestination,Receiver,decode_code,encode_code,BLOCK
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

class PeerTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_transport(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest=ZipDestination(Path(tmp)/'native.zip')
            receiver=Receiver(dest);sender=RTCPeerConnection(RTCConfiguration(iceServers=[]))
            ch=sender.createDataChannel('sentlog-device-zip-v1',ordered=True)
            messages=asyncio.Queue();opened=asyncio.Event()
            ch.on('open',opened.set);ch.on('message',messages.put_nowait)
            try:
                await sender.setLocalDescription(await sender.createOffer())
                offer=decode_code(encode_code(sender.localDescription))
                answer=await receiver.answer(offer)
                await sender.setRemoteDescription(decode_code(encode_code(answer),'answer'))
                await asyncio.wait_for(opened.wait(),40)
                task=asyncio.create_task(receiver.receive(connect_timeout=40,idle_timeout=15))
                try:
                    ch.send(json.dumps({'type':'hello'}))
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'ready'})
                    data=fixture();ch.send(data)
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'ack','bytes':len(data)})
                    ch.send(json.dumps({'type':'end','bytes':len(data)}))
                    self.assertEqual(json.loads(await asyncio.wait_for(messages.get(),10)),{'type':'end-ack','bytes':len(data)})
                    self.assertTrue((await asyncio.wait_for(task,15))['valid_internal_checksums'])
                    self.assertEqual(dest.path.read_bytes(),data)
                finally:
                    if not task.done():task.cancel()
            finally:
                await sender.close();await receiver.close()

if __name__=='__main__':unittest.main()
