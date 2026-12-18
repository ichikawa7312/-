"""Publish the precise damage-name hit test without changing stored records.

Runs after the existing guarded production build chain. The event handler
lives in label-settings.js; only its URL version and the offline cache key
change here, so devices fetch the new selection logic.
"""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / 'sentlog/label-settings.js').read_text(encoding='utf-8')
if 'nearestVisibleDamageLabel' not in source or 'stopImmediatePropagation()' not in source:
    raise RuntimeError('The proximity-based label selection fix is missing')

index = ROOT / 'sentlog/index.html'
html = index.read_text(encoding='utf-8')
old = re.findall(r'label-settings\.js\?v=([0-9A-Za-z._-]+)', html)
if len(old) != 2 or len(set(old)) != 1:
    raise RuntimeError('Unexpected label-settings.js loader and script URLs: ' + repr(old))
new = '20261214-precise-label-hit-padding'
if old[0] == new:
    raise RuntimeError('The precise-label patch was already integrated')
html = html.replace('label-settings.js?v=' + old[0], 'label-settings.js?v=' + new)
if html.count('label-settings.js?v=' + new) != 2:
    raise RuntimeError('Precise-label client module not loaded in both app paths')

sw_path = ROOT / 'sentlog/sw.js'
sw = sw_path.read_text(encoding='utf-8')
if "'label-settings.js'" not in sw:
    raise RuntimeError('Label settings must remain in offline precache')
versions = re.findall(r'sentlog-pwa-v(\d+)', sw)
if len(versions) != 1:
    raise RuntimeError('Expected one PWA cache version')
old_cache = 'sentlog-pwa-v' + versions[0]
new_cache = 'sentlog-pwa-v' + str(int(versions[0]) + 2)
sw = sw.replace(old_cache, new_cache)

index.write_text(html, encoding='utf-8')
sw_path.write_text(sw, encoding='utf-8')
print('PASS precise label hit publish integration:', new, new_cache)
