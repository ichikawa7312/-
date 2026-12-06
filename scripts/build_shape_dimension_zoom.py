"""Publish the drawing interaction fixes without changing stored user data."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
index = ROOT / 'sentlog/index.html'
sw = ROOT / 'sentlog/sw.js'
modules = [
    ('shape-dimensions', 'SentlogShapeDimensions zoom-independent-edit-20261206', '20261206-dimension-fix'),
    ('toolbar-icons', 'SentlogToolbarIcons primary-pointer-recovery-20261206', '20261206-toolbar-fix'),
]
html = index.read_text(encoding='utf-8')
for name, marker, version in modules:
    source = (ROOT / f'sentlog/{name}.js').read_text(encoding='utf-8')
    if marker not in source:
        raise RuntimeError(f'Corrected drawing module missing: {name}')
    if name == 'shape-dimensions' and 'この図面倍率では短すぎ' in source:
        raise RuntimeError('Zoom-independent dimension editor is missing')
    # Update both loader verification and the script tag after previous build stages.
    pattern = re.escape(name + '.js?v=')
    html, count = re.subn(pattern + r"[^'\"]+", f'{name}.js?v={version}', html)
    if count != 2:
        raise RuntimeError(f'Expected two {name} resource references, got {count}')
    html, count = re.subn(r"\['"+pattern+version+r"','[^']+'\]",
                          f"['{name}.js?v={version}','{marker}']", html)
    if count != 1:
        raise RuntimeError(f'Expected one {name} readiness marker, got {count}')
worker = sw.read_text(encoding='utf-8')
if worker.count("'sentlog-pwa-v286'") != 1:
    raise RuntimeError('Unexpected PWA cache version; review before publication')
for name, _, _ in modules:
    if f"'{name}.js'" not in worker:
        raise RuntimeError(f'{name} must remain available offline')
index.write_text(html, encoding='utf-8')
sw.write_text(worker.replace("'sentlog-pwa-v286'", "'sentlog-pwa-v287'"), encoding='utf-8')
print('PASS zoom-independent dimensions and toolbar pointer recovery release integration')
