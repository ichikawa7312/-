"""Build an isolated synthetic receipt trial, never into the application tree."""
import argparse, hashlib, json, re, shutil
from pathlib import Path
p=argparse.ArgumentParser()
p.add_argument('--head',required=True)
p.add_argument('--output',type=Path,required=True)
a=p.parse_args()
root=Path(__file__).resolve().parents[1]
out=a.output.resolve()
assert re.fullmatch(r'[0-9a-f]{40}',a.head)
assert out!=root and root not in out.parents and not out.exists(), 'Fresh output outside repository required'
out.mkdir(parents=True)
for name in ('index.html','trial.webmanifest','trial.css','trial.js','sw.js'):
    (out/name).write_text((root/'tests/iphone-scope-trial'/name).read_text().replace('__BUILD_SHA__',a.head))
for name in ('record-collaboration.js','delta-sync-core.js','delta-sync-transport.js','delta-sync-recovery-session.js'):
    shutil.copyfile(root/'sentlog'/name,out/name)
manifest={f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in sorted(out.iterdir())}
(out/'manifest.json').write_text(json.dumps({'head':a.head,'syntheticOnly':True,'files':manifest},indent=2)+'\n')
