"""Synthetic GUI session lifecycle checks; never use real device data."""
import asyncio
import errno
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'))
from sentlog_native_backup_gui import session, FAILURE_TEXT
from sentlog_native_backup_receiver import ReceiveFailure
from test_native_backup_receiver import fixture

class GuiSessionTest(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_before_start_creates_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            cancel=threading.Event();cancel.set()
            events=[]
            await session(Path(tmp)/'new.zip',None,lambda *event:events.append(event),cancel)
            self.assertEqual(list(Path(tmp).iterdir()),[])
            self.assertEqual(events,[])

    async def test_verified_only_after_receiver_publication(self):
        events=[]
        data=fixture()
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'new.zip'
            class FakeReceiver:
                def __init__(self,dest):self.dest=dest;self.state='waiting'
                async def answer(self,offer):return offer
                async def receive(self,progress,cancelled):
                    self.dest.write(data);self.dest.seal(len(data))
                    progress('sealed',len(data))
                    assert not path.exists()
                    report=self.dest.verify_and_publish()
                    self.state='verified'
                    return report
                async def close(self):self.dest.close()
            with patch('sentlog_native_backup_gui.Receiver',FakeReceiver),patch('sentlog_native_backup_gui.encode_code',return_value='synthetic'):
                await session(path,None,lambda *event:events.append(event),threading.Event())
            self.assertEqual([e[0] for e in events],['answer','progress','verified'])
            self.assertEqual(path.read_bytes(),data)

    async def test_failure_reason_and_no_false_verified_event(self):
        for exc,code in (
            (OSError(errno.ENOSPC,'secret path must not be shown'),'destination-full'),
            (OSError(errno.EFBIG,'secret path must not be shown'),'destination-file-limit'),
            (ReceiveFailure('pairing-timeout','secret network must not be shown'),'pairing-timeout'),
            (TimeoutError('secret network must not be shown'),'TimeoutError'),
        ):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as tmp:
                path=Path(tmp)/'new.zip'
                events=[]
                class FailedReceiver:
                    def __init__(self,dest):self.dest=dest;self.state='waiting'
                    async def answer(self,offer):return offer
                    async def receive(self,progress,cancelled):raise exc
                    async def close(self):self.dest.close()
                with patch('sentlog_native_backup_gui.Receiver',FailedReceiver),patch('sentlog_native_backup_gui.encode_code',return_value='synthetic'):
                    await session(path,None,lambda *event:events.append(event),threading.Event())
                self.assertEqual(events,[('answer','synthetic'),('failed',code)])
                self.assertIn(code,FAILURE_TEXT)
                self.assertFalse(path.exists())
                self.assertTrue(path.with_name(path.name+'.partial').exists())

    async def test_existing_zip_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'existing.zip';path.write_bytes(b'keep')
            events=[]
            await session(path,None,lambda *event:events.append(event),threading.Event())
            self.assertEqual(path.read_bytes(),b'keep')
            self.assertEqual(events,[('failed','FileExistsError')])

if __name__=='__main__':unittest.main()
