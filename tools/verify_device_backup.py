#!/usr/bin/env python3
"""Independently check the *contents* of a Sentlog raw-device archive.

This is a READ-ONLY inspection; it does not perform restoration, merging,
device reset, or prove that the source device had no other unsaved records.
Usage: python3 tools/verify_device_backup.py backup.zip
"""
from __future__ import annotations
import argparse
import hashlib
import json
import sys
import zipfile
from pathlib import Path, PurePosixPath

FORMAT = 'sentlog-device-raw-backup'

class InvalidBackup(ValueError):
    pass

def fail(message):
    raise InvalidBackup(message)

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def check_safe_name(name):
    if not isinstance(name, str) or not name or '\\' in name or name.startswith('/'):
        fail('Unsafe ZIP filename')
    path = PurePosixPath(name)
    if any(part in ('.', '..') for part in path.parts):
        fail('ZIP path traversal')
    return True

def check_binary_refs(obj, zf, names, used):
    if isinstance(obj, list):
        for item in obj:
            check_binary_refs(item, zf, names, used)
    elif isinstance(obj, dict):
        tag = obj.get('tag')
        if tag in ('blob','file','binary'):
            data = obj.get('data')
            if not isinstance(data, dict):
                fail('Binary entry missing data')
            path = data.get('path')
            if not isinstance(path,str) or path not in names or path in used:
                fail('Binary path missing or reused: '+str(path))
            # Stream each binary; a multi-gigabyte original must not be loaded
            # into RAM on the receiving PC. ZipExtFile checks CRC at EOF.
            info = zf.getinfo(path)
            if info.is_dir() or info.file_size != data.get('size'):
                fail('Binary content size mismatch: '+path)
            digest = hashlib.sha256()
            length = 0
            with zf.open(info, 'r') as stream:
                while chunk := stream.read(1024 * 1024):
                    digest.update(chunk)
                    length += len(chunk)
            if length != data.get('size') or digest.hexdigest() != data.get('sha256'):
                fail('Binary content checksum mismatch: '+path)
            used.add(path)
        for value in obj.values():
            check_binary_refs(value, zf, names, used)

def verify(path):
    path = Path(path)
    with zipfile.ZipFile(path, 'r', allowZip64=True) as zf:
        infos = zf.infolist()
        if len(infos) != len({i.filename for i in infos}):
            fail('Duplicate ZIP entry paths')
        names = set()
        for info in infos:
            check_safe_name(info.filename)
            names.add(info.filename)
            if info.flag_bits & 0x1: fail('Encrypted ZIP entry cannot be verified')
            if info.is_dir(): continue
            if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                fail('Unsupported ZIP compression')
        if 'manifest.json' not in names:
            fail('Manifest missing')
        manifest = json.loads(zf.read('manifest.json'))
        if manifest.get('format') != FORMAT or manifest.get('version') != 1:
            fail('Unknown archive format')
        if manifest.get('resetAllowed') is not False:
            fail('Unsafe resetAllowed flag in manifest')
        if manifest.get('restorationVerified') is not False:
            fail('Restoration cannot be claimed by a raw archive')
        if manifest.get('crossDatabaseAtomic') is not False:
            fail('Raw snapshot is not atomic across databases')
        expected = {'manifest.json','必ず読んでください.txt'}
        binary_used = set()
        total_records = 0
        count_stores = 0
        databases = manifest.get('databases')
        if not isinstance(databases,list) or not databases:
            fail('Database inventory missing')
        for db in databases:
            if not db.get('present'):continue
            for store in db.get('stores',[]):
                count_stores+=1
                entries = store.get('recordSha256')
                if not isinstance(entries,list):
                    fail('Missing record inventory')
                if len(entries) != store.get('records'):
                    fail('Record inventory count mismatch')
                if store.get('keysStable') is not True:
                    fail('Source key inventory was not stable')
                store_binaries_before = len(binary_used)
                for entry in entries:
                    record_path = entry.get('path')
                    if not isinstance(record_path,str) or record_path not in names or record_path in expected:
                        fail('Missing or duplicate record: '+str(record_path))
                    data = zf.read(record_path)
                    if sha256(data) != entry.get('sha256'):
                        fail('Record hash mismatch: '+record_path)
                    value = json.loads(data)
                    if 'key' not in value or 'value' not in value:
                        fail('Record is missing its key or value')
                    check_binary_refs(value, zf, names, binary_used)
                    expected.add(record_path)
                    total_records+=1
                if len(binary_used) - store_binaries_before != store.get('files'):
                    fail('Binary inventory count mismatch')
        if 'local-storage.json' in names:
            local=zf.read('local-storage.json')
            meta=manifest.get('localStorage',{})
            if sha256(local)!=meta.get('sha256') or meta.get('path')!='local-storage.json':
                fail('Local metadata hash mismatch')
            parsed=json.loads(local)
            if not isinstance(parsed,list) or [x.get('key') for x in parsed]!=meta.get('includedKeys'):
                fail('Local metadata keys mismatch')
            if any('Session' in x.get('key','') or 'Token' in x.get('key','') for x in parsed):
                fail('Potential authentication token in localStorage metadata')
            expected.add('local-storage.json')
        elif manifest.get('localStorage',{}).get('includedKeys'):
            fail('Local metadata is missing')
        if '必ず読んでください.txt' not in names:
            fail('Safety notice missing')
        # Verify the notice CRC as well.
        zf.read('必ず読んでください.txt')
        comments = manifest.get('commentsCSV')
        if comments:
            name = comments.get('path')
            if name != 'コメント・損傷一覧.csv' or name not in names:
                fail('Missing comment CSV')
            csvbytes = zf.read(name)
            if sha256(csvbytes) != comments.get('sha256') or not csvbytes.startswith(b'\\xef\\xbb\\xbf'):
                fail('Comment CSV SHA or UTF-8 BOM mismatch')
            expected.add(name)
        expected |= binary_used
        # Every exported file must be represented in inventory (no hidden payload).
        unexpected=names-expected
        if unexpected:
            fail('Unlisted files in ZIP: '+repr(sorted(unexpected)[:4]))
        if total_records==0:
            fail('No records were included')
        # zipfile.read() checks CRC for each referenced entry.
        return {
            'valid_internal_checksums':True,
            'source_snapshot_complete':False,
            'safe_to_reset_device':False,
            'file':path.name,
            'sizeBytes':path.stat().st_size,
            'databases':len(databases),
            'stores':count_stores,
            'records':total_records,
            'binaryFiles':len(binary_used),
            'databaseDiscoveryComplete':manifest.get('databaseDiscoveryComplete'),
        }

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive',type=Path)
    args=parser.parse_args()
    try:
        report=verify(args.archive)
    except (InvalidBackup,zipfile.BadZipFile,json.JSONDecodeError,KeyError,TypeError,ValueError) as e:
        print('不合格：'+str(e),file=sys.stderr)
        return 1
    print(json.dumps(report,ensure_ascii=False,indent=2))
    print('注意：ZIP内部の照合合格は、全端末の完全回収や復元成功を意味しません。')
    return 0

if __name__=='__main__':
    raise SystemExit(main())
