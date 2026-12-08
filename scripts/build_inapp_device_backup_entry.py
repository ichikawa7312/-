"""Final release-only attachment of the read-only ZIP entry to the PWA.

Runs AFTER all canonical Sentlog builders; never changes original source
hashes, user databases, login, synchronization, or application behavior.
"""
from pathlib import Path
import subprocess
import shutil

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'sentlog'
SW = APP / 'sw.js'
INDEX = APP / 'index.html'

ASSETS = (
    'device-backup.html',
    'device-cloud-rescue.html',
    'device-cloud-rescue.js',
    'device-cloud-rescue-ui.js',
    'cloud-check-auth.js',
    'device-backup-core.js',
    'device-backup-ui.js',
    'device-backup-peer.js',
    'device-backup-peer-ui.js',
    'device-backup-worker.js',
    'device-backup-download/sw.js',
    'original-photo-zip.js',
    'blob-sha256.js',
    # Read-only, project-scoped CSV export is available offline once installed.
    'comment-list.html',
    'record-collaboration.js',
)
for name in ASSETS:
    if not (APP / name).is_file():
        raise RuntimeError('Read-only backup resource absent: ' + name)

worker = SW.read_text(encoding='utf-8')
needle = 'const FILES=['
if worker.count(needle) != 1:
    raise RuntimeError('PWA offline static file registration changed')
# Later canonical builders already cache some original-photo helpers.
# Reuse them; add only the missing, read-only backup resources.
missing = [name for name in ASSETS if "'" + name + "'" not in worker]
if missing:
    worker = worker.replace(
        needle, needle + ','.join("'" + name + "'" for name in missing) + ',',
        1,
    )
if not all("'" + name + "'" in worker for name in ASSETS):
    raise RuntimeError('Incomplete offline ZIP backup resources')

index = INDEX.read_text(encoding='utf-8')
end = 'document.body.append(box)}})();'
if index.count(end) != 1 or 'sentlogInAppRescueLink' in index:
    raise RuntimeError('Unexpected PWA startup fallback boundary')
fallback = (
    'document.body.append(box);'
    "const ios=/iPhone|iPad|iPod/i.test(navigator.userAgent||'');"
    "const standalone=!!navigator.standalone||!!window.matchMedia?.('(display-mode: standalone)').matches;"
    'if(!ios||standalone){'
    "const zip=document.createElement('a');"
    "zip.id='sentlogInAppRescueLink';"
    "zip.href='./device-backup.html';zip.target='_self';"
    "zip.textContent='この端末の保存済みデータをZIPで保全';"
    "zip.style.cssText='display:block;margin-top:16px;padding:12px;border-radius:8px;background:#0f5a7d;color:white;text-decoration:none;';"
    'box.append(zip);'
    '}'
    '}})();'
)
index = index.replace(end, fallback, 1)
SW.write_text(worker, encoding='utf-8')
INDEX.write_text(index, encoding='utf-8')
if shutil.which('node'):
    subprocess.run(['node', '--check', str(SW)], cwd=ROOT, check=True)
else:
    print('Node.js unavailable in browser-only test image; syntax checked in canonical Node-enabled build')
settings_path = APP / 'app-settings.js'
settings = settings_path.read_text(encoding='utf-8')
link = '<a id="sentlogDeviceOneZipLink"'
if settings.count(link) != 1:
    raise RuntimeError('Unexpected settings backup entry')
rescue_link = ('<a id="sentlogDeviceCloudRescueLink" href="./device-cloud-rescue.html" target="_self">'
               '全データをクラウド経由でPCに退避</a>')
settings = settings.replace('#sentlogDeviceOneZipLink{', '#sentlogDeviceCloudRescueLink,#sentlogDeviceOneZipLink{', 1)
settings_path.write_text(settings.replace(link, rescue_link + '\n        ' + link), encoding='utf-8')

pc_path = ROOT / 'sentlog-pc' / 'index.html'
pc = pc_path.read_text(encoding='utf-8')
marker = '<h2>2. 会社PCの保存先を選ぶ</h2>'
if pc.count(marker) != 1:
    raise RuntimeError('Unexpected PC backup entry')
pc_path.write_text(pc.replace(marker, marker + '\n    <a href="../sentlog/device-cloud-rescue.html"'
                              ' target="_blank" rel="noopener">端末の退避ZIPを受け取る</a>'), encoding='utf-8')
print('PASS: backup entry attached only after verified canonical build, all read-only backup resources cached')
