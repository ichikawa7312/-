"""Experimental local GUI. Not a distributable release.
Only the explicitly chosen new destination is written. No source access,
external signaling, account credentials, automatic reset, or source deletion.
"""
from __future__ import annotations
import argparse
import asyncio
import queue
import sys
import threading
import tkinter as tk
from tkinter import ttk, filedialog, messagebox
from pathlib import Path
from sentlog_native_backup_receiver import Receiver, ZipDestination, decode_code, encode_code, MAX_CODE, failure_code, ReceiveFailure

FAILURE_TEXT = {
    'destination-full': '保存先の空き容量または割当容量が不足しています',
    'destination-file-limit': '保存先の1ファイル容量上限に達しました（FAT32等を確認）',
    'destination-io': '保存先への書込み・読込み・確定処理で異常が発生しました',
    'FileExistsError': '同名のZIPまたは途中ファイルが存在します',
    'pairing-timeout': '端末との接続が成立しませんでした（同じネットワークと接続コードを確認）',
    'start-timeout': '接続後にZIP作成が開始されませんでした',
    'transfer-timeout': '転送中に通信が停止しました',
    'connection-ended': '全データ受信前に接続が終了しました',
    'cancelled': '中止しました',
    'TimeoutError': '接続情報の処理が時間内に完了しませんでした',
}

async def session(path, offer, emit, cancel):
    dest = None
    receiver = None
    verified = False
    try:
        if cancel.is_set():
            return
        dest = ZipDestination(path)
        receiver = Receiver(dest)
        answer = await receiver.answer(offer)
        if cancel.is_set():
            receiver.fail('Cancelled by PC operator')
            raise ReceiveFailure('cancelled','Cancelled')
        emit('answer', encode_code(answer))
        report = await receiver.receive(
            progress=lambda state, pos: emit('progress', (state, pos)),
            cancelled=cancel.is_set)
        verified = (receiver.state == 'verified' and dest.published
                    and report.get('valid_internal_checksums') is True)
        if not verified:
            raise RuntimeError('Verification not established')
        emit('verified', report['sizeBytes'])
    except Exception as exc:
        emit('failed', failure_code(exc))
    finally:
        try:
            if receiver is not None:
                await receiver.close()
            elif dest is not None:
                dest.close()
        except Exception as exc:
            # One cleanup warning, without masking the primary failure or
            # incorrectly claiming an incomplete ZIP is verified.
            emit('cleanup-warning', (verified, failure_code(exc)))

def worker(path, offer, emit, cancel):
    try:
        # Selector for the standalone Windows receiver only. Do not
        # alter the process-wide event loop policy or browser subprocesses.
        if sys.platform == 'win32':
            with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
                runner.run(session(path, offer, emit, cancel))
        else:
            asyncio.run(session(path, offer, emit, cancel))
    except Exception as exc:
        emit('failed', type(exc).__name__)
    finally:
        emit('finished', None)

class Window:
    def __init__(self, root):
        self.root = root
        self.events = queue.Queue()
        self.cancel = threading.Event()
        self.thread = None
        self.active = False
        self.verifying = False
        self.path = tk.StringVar()
        self.trusted = tk.BooleanVar()
        self.status = tk.StringVar(value='受信準備前')
        root.title('セントログ PC受信（検証専用・未公開）')
        root.minsize(620, 520)
        panel = ttk.Frame(root, padding=14)
        panel.pack(fill='both', expand=True)
        panel.columnconfigure(0, weight=1)
        panel.rowconfigure(3, weight=1)
        panel.rowconfigure(6, weight=1)
        ttk.Label(panel, text='1. 新規ZIPの保存先を選択（既存ファイルは上書きしません）').grid(row=0,column=0,sticky='w')
        row = ttk.Frame(panel)
        row.grid(row=1,column=0,sticky='ew',pady=(4,10))
        row.columnconfigure(0,weight=1)
        self.path_entry=ttk.Entry(row,textvariable=self.path,state='readonly')
        self.path_entry.grid(row=0,column=0,sticky='ew')
        self.choose=ttk.Button(row,text='保存先を選択',command=self.choose_path)
        self.choose.grid(row=0,column=1,padx=(6,0))
        ttk.Label(panel,text='2. 信頼できる送信端末の接続コードを貼り付け').grid(row=2,column=0,sticky='w')
        self.offer=tk.Text(panel,height=5,wrap='char')
        self.offer.grid(row=3,column=0,sticky='nsew',pady=4)
        self.confirm=ttk.Checkbutton(panel,text='自分が管理する信頼できる端末からのコードです',variable=self.trusted)
        self.confirm.grid(row=4,column=0,sticky='w')
        row=ttk.Frame(panel)
        row.grid(row=5,column=0,sticky='ew',pady=6)
        self.start=ttk.Button(row,text='受信準備',command=self.start_session)
        self.start.pack(side='left')
        self.stop=ttk.Button(row,text='中止',command=self.stop_session,state='disabled')
        self.stop.pack(side='left',padx=8)
        ttk.Label(row,text='3. PCの応答コードを端末へ渡す').pack(side='left')
        self.answer=tk.Text(panel,height=5,wrap='char',state='disabled')
        self.answer.grid(row=6,column=0,sticky='nsew')
        self.copy=ttk.Button(panel,text='応答コードをコピー',command=self.copy_answer,state='disabled')
        self.copy.grid(row=7,column=0,sticky='w',pady=4)
        ttk.Label(panel,textvariable=self.status,wraplength=580).grid(row=8,column=0,sticky='ew',pady=8)
        ttk.Label(panel,text='4. 送信端末の適用・バックアップ開始後、PCのZIP内部照合完了を確認。端末の初期化・削除は禁止。',wraplength=580).grid(row=9,column=0,sticky='w')
        root.protocol('WM_DELETE_WINDOW',self.close)
        root.after(100,self.poll)

    def choose_path(self):
        if self.active:return
        value=filedialog.asksaveasfilename(parent=self.root,defaultextension='.zip',filetypes=[('ZIP','*.zip')],confirmoverwrite=False)
        if value:self.path.set(value)

    def set_active(self,active):
        self.active=active
        for w in (self.choose,self.confirm,self.start):
            w.configure(state='disabled' if active else 'normal')
        self.offer.configure(state='disabled' if active else 'normal')
        self.stop.configure(state='normal' if active else 'disabled')

    def start_session(self):
        if self.active:return
        if not self.path.get() or not self.trusted.get():
            messagebox.showwarning('確認','新規保存先を選択し、信頼する送信端末か確認してください。',parent=self.root);return
        try:
            code=self.offer.get('1.0','end-1c')
            if len(code)>MAX_CODE:raise ValueError('Oversized code')
            offer=decode_code(code)
            path=Path(self.path.get())
            if path.suffix.lower()!='.zip' or path.exists() or path.with_name(path.name+'.partial').exists():
                raise ValueError('Destination must be new')
        except Exception:
            messagebox.showerror('入力確認','接続コードまたは保存先を確認してください。既存ZIP・途中ファイルは上書きできません。',parent=self.root);return
        self.cancel=threading.Event()
        self.verifying=False
        self.set_answer('')
        self.status.set('接続応答を作成中')
        self.set_active(True)
        self.thread=threading.Thread(target=worker,args=(path,offer,lambda kind,value:self.events.put((kind,value)),self.cancel),daemon=False)
        self.thread.start()

    def set_answer(self,value):
        self.answer.configure(state='normal')
        self.answer.delete('1.0','end')
        self.answer.insert('1.0',value)
        self.answer.configure(state='disabled')
        self.copy.configure(state='normal' if value else 'disabled')

    def copy_answer(self):
        value=self.answer.get('1.0','end-1c')
        if value:
            self.root.clipboard_clear()
            self.root.clipboard_append(value)

    def stop_session(self):
        if self.active and not self.verifying:
            self.cancel.set()
            self.stop.configure(state='disabled')
            self.status.set('中止要求済み。受信中のファイルは未完成として保持します。')

    def poll(self):
        try:
            while True:
                kind,value=self.events.get_nowait()
                if kind=='answer':
                    if not self.cancel.is_set():
                        self.set_answer(value)
                        self.status.set('応答コードを送信端末に渡し、適用してください。')
                elif kind=='progress':
                    state,pos=value
                    if state=='sealed':
                        self.verifying=True
                        self.stop.configure(state='disabled')
                        self.status.set(f'{pos:,} bytes 受信済み。ZIP内部照合中（保存完了ではありません）。')
                    elif not self.cancel.is_set():
                        if state=='waiting':
                            self.status.set('端末との接続待ち。端末側でPC応答コードを適用してください。')
                        elif state=='hello':
                            self.status.set('接続済み。端末側のZIP作成ボタンを1回押してください。')
                        else:
                            self.status.set(f'受信中：{pos:,} bytes')
                elif kind=='verified':
                    self.status.set(f'ZIP内部照合完了：{value:,} bytes。端末全件回収・復元は未確認。')
                elif kind=='failed':
                    reason=FAILURE_TEXT.get(value,value)
                    self.status.set(f'保存未完了：{reason}。途中ファイルがある場合は未完成です。元端末を削除・初期化しないでください。')
                elif kind=='cleanup-warning':
                    verified,error=value
                    # Keep the primary reason visible if cleanup also fails.
                    self.status.set(self.status.get()+f' 終了処理にも異常：{FAILURE_TEXT.get(error,error)}。')
                elif kind=='finished':
                    self.verifying=False
                    self.set_active(False)
                    self.set_answer('')
                    self.trusted.set(False)
        except queue.Empty:pass
        self.root.after(100,self.poll)

    def close(self):
        if self.active:
            if self.verifying:
                messagebox.showinfo('照合中','ZIP内部照合が終わるまで画面を閉じないでください。',parent=self.root)
            else:
                self.stop_session()
            return
        self.root.destroy()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--smoke-test',action='store_true',help='Synthetic UI launch only; no file or connection')
    args=parser.parse_args()
    root=tk.Tk()
    window=Window(root)
    if args.smoke_test:
        root.withdraw()
        root.update_idletasks()
        assert not window.active and window.stop.instate(['disabled'])
        assert window.copy.instate(['disabled'])
        root.destroy()
        print('GUI launch smoke passed; no connection or file created')
        return
    root.mainloop()

if __name__=='__main__':
    main()
