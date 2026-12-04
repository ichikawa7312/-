"""Synthetic Windows PowerShell verifier tests; no customer data."""
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import warnings
import zipfile

SCRIPT=Path(__file__).resolve().parents[1]/"tools"/"verify_device_backup_windows.ps1"
NOTICE="必ず読んでください.txt"
CSV="コメント・損傷一覧.csv"
BIN="databases/db/files/binary/0001.bin"
REC="databases/db/files/0001.json"

def sha(b): return hashlib.sha256(b).hexdigest()
def dump(obj): return json.dumps(obj,ensure_ascii=False).encode()
def fixture():
    binary=b"\x00\xfforiginal"*3000000
    row=dump({"key":{"tag":"string","value":"photo:D1:1"},
              "value":{"tag":"array","items":[{"tag":"blob","data":{
                  "path":BIN,"size":len(binary),"sha256":sha(binary)}}]}})
    local=dump([{"key":"sentlogArchiveLocalV1","value":"記録"}])
    csv="\ufeff案件,コメント\r\nA,ひび割れ\r\n".encode()
    manifest=dump({"format":"sentlog-device-raw-backup","version":1,
      "resetAllowed":False,"restorationVerified":False,"crossDatabaseAtomic":False,
      "databaseDiscoveryComplete":False,
      "databases":[{"present":True,"stores":[
        {"records":1,"files":1,"keysStable":True,
         "recordSha256":[{"path":REC,"sha256":sha(row)}]},
        {"records":0,"files":0,"keysStable":True,"recordSha256":[]}]}],
      "localStorage":{"path":"local-storage.json","sha256":sha(local),
          "includedKeys":["sentlogArchiveLocalV1"]},
      "commentsCSV":{"path":CSV,"sha256":sha(csv)}})
    return {"manifest.json":manifest,NOTICE:b"Do not reset",CSV:csv,
            REC:row,BIN:binary,"local-storage.json":local}

def write_zip(path,items,duplicate=False):
    with zipfile.ZipFile(path,"w",allowZip64=True) as z:
        for name,data in items.items():
            # Force ZIP64 local header even for this manageable synthetic file.
            with z.open(name,"w",force_zip64=True) as f: f.write(data)
        if duplicate:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                z.writestr(REC,items[REC])

def invoke(path):
    before=sha(path.read_bytes())
    proc=subprocess.run(["powershell.exe","-NoLogo","-NoProfile","-NonInteractive",
                         "-File",str(SCRIPT),"-Archive",str(path)],
                        capture_output=True,text=True,encoding="utf-8",errors="replace",timeout=120)
    assert sha(path.read_bytes())==before,"Verifier modified archive"
    return proc

def main():
    original=fixture()
    with tempfile.TemporaryDirectory() as d:
        path=Path(d)/"端末 backup.zip"
        write_zip(path,original)
        p=invoke(path)
        assert p.returncode==0,(p.stdout,p.stderr)
        report=json.loads(p.stdout)
        assert report["listed_payload_sha256_valid"] is True
        assert report["binary_files"]==1 and report["records"]==1 and report["stores"]==2
        assert report["comments_csv_present"] is True
        for field in ("crc_audit_complete","source_snapshot_complete","restoration_verified","safe_to_reset_device"):
            assert report[field] is False
        print("Windows PowerShell 5.1: ZIP64 entry, Unicode path, 30 MB payload, read-only PASS",flush=True)
        def reject(items,label,duplicate=False):
            write_zip(path,items,duplicate)
            p=invoke(path)
            assert p.returncode!=0 and "NOT VERIFIED" in p.stderr,(label,p.stdout,p.stderr)
            print(label,"rejected",flush=True)
        reject(dict(original,**{BIN:b"X"+original[BIN][1:]}),"same-size binary corruption")
        reject(dict(original,**{REC:original[REC]+b" "}),"raw JSON corruption")
        reject(dict(original,**{CSV:original[CSV]+b" "}),"CSV corruption")
        reject(dict(original,**{"local-storage.json":b"[]"}),"local history corruption")
        reject({k:v for k,v in original.items() if k!=BIN},"missing original")
        reject(dict(original,**{"extra.txt":b"unexpected"}),"unlisted entry")
        reject(original,"duplicate path",True)
        reject(dict(original,**{"../escape":b"unexpected"}),"unsafe path")
        bad=json.loads(original["manifest.json"])
        bad["resetAllowed"]=True
        reject(dict(original,**{"manifest.json":dump(bad)}),"unsafe reset flag")
if __name__=="__main__": main()
