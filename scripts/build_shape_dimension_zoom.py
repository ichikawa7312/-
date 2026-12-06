"""Publish the zoom-independent shape editor without changing stored user data."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
index = ROOT / 'sentlog/index.html'
sw = ROOT / 'sentlog/sw.js'
module = ROOT / 'sentlog/shape-dimensions.js'
marker = 'SentlogShapeDimensions zoom-independent-edit-20261206'
version = '20261206-dimension-fix'
source = module.read_text(encoding='utf-8')
if marker not in source or 'この図面倍率では短すぎ' in source:
    raise RuntimeError('Zoom-independent dimension editor is missing')
html = index.read_text(encoding='utf-8')
# Update both the loader verification and the actual script tag.
html, count = re.subn(r"shape-dimensions\.js\?v=[^'\"]+", 'shape-dimensions.js?v='+version, html)
if count != 2:
    raise RuntimeError(f'Expected two shape dimension resource references, got {count}')
html, count = re.subn(r"\['shape-dimensions\.js\?v="+version+r"','[^']+'\]",
                      f"['shape-dimensions.js?v={version}','{marker}']", html)
if count != 1:
    raise RuntimeError(f'Expected one module readiness marker, got {count}')
worker = sw.read_text(encoding='utf-8')
if worker.count("'sentlog-pwa-v286'") != 1:
    raise RuntimeError('Unexpected PWA cache version; review before publication')
if "'shape-dimensions.js'" not in worker:
    raise RuntimeError('Shape dimension editor must remain available offline')
index.write_text(html, encoding='utf-8')
sw.write_text(worker.replace("'sentlog-pwa-v286'", "'sentlog-pwa-v287'"), encoding='utf-8')
print('PASS zoom-independent shape dimension release integration')
