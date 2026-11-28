"""Advance only the changed checkpoint/cloud module and PWA identity.

Run after the v2.21 offline-editor + PC auto-resume release. Bump the actual
browser-loaded module URL so iPhone/iPad cannot combine an old cloud worker
with the new checkpoint isolation. No data/DB/Storage mutation.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "sentlog/index.html"
SW = ROOT / "sentlog/sw.js"
CLOUD = ROOT / "sentlog/cloud-sync.js"

old_url = "cloud-sync.js?v=20261128-safe-original-recovery-221"
new_url = "cloud-sync.js?v=20261129-checkpoint-delivery-221"
old_cache = "sentlog-pwa-v263"
new_cache = "sentlog-pwa-v264"

index = INDEX.read_text(encoding="utf-8")
worker = SW.read_text(encoding="utf-8")
cloud = CLOUD.read_text(encoding="utf-8")

assert index.count(old_url) == 2 and new_url not in index, "Unexpected cloud module references"
assert worker.count(old_cache) == 1 and new_cache not in worker, "Unexpected service worker release identity"
assert "const sentlogDeltaCheckpointFailures=new Map();" in cloud, "Missing scoped checkpoint warnings"
assert "if(sentlogDeltaCheckpointFailures.has(cp.client_key))result.checkpointDeferred=true;" in cloud, "Missing checkpoint backlog guard"
assert "sentlogDeltaCheckpointFailures.clear();" in cloud, "Missing logout/account-switch cleanup"
assert "if(!ownStatic&&!pdfEngine)return" in worker, "Cloud API traffic must never be cached by PWA worker"

# All prerequisites are validated before writing either release file.
INDEX.write_text(index.replace(old_url, new_url), encoding="utf-8")
SW.write_text(worker.replace(old_cache, new_cache), encoding="utf-8")

print("PASS v2.21 checkpoint delivery: fresh cloud module and PWA cache, no data deletion")
