"""Isolated release-assembly test; never touches production sources or user data."""
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="sentrace-label-hit-") as temp:
    root = Path(temp)
    (root / "scripts").mkdir()
    (root / "sentlog").mkdir()
    (root / "scripts/build_precise_label_hit_release.py").write_bytes(
        (ROOT / "scripts/build_precise_label_hit_release.py").read_bytes()
    )
    original_html = ("<script>const modules=["
                     "['label-settings.js?v=207','label-size']];</script>\n"
                     '<script src="./label-settings.js?v=207"></script>\n')
    (root / "sentlog/index.html").write_text(original_html, encoding="utf-8")
    (root / "sentlog/sw.js").write_text(
        "const CACHE='sentlog-pwa-v287';const FILES=['label-settings.js','index.html'];\n",
        encoding="utf-8",
    )
    (root / "sentlog/label-settings.js").write_text(
        "function nearestVisibleDamageLabel(){}; event.stopImmediatePropagation();\n",
        encoding="utf-8",
    )
    path = root / "scripts/build_precise_label_hit_release.py"
    result = subprocess.run(["python3", str(path)], cwd=root, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    html = (root / "sentlog/index.html").read_text(encoding="utf-8")
    worker = (root / "sentlog/sw.js").read_text(encoding="utf-8")
    assert html.count("label-settings.js?v=20261214-precise-label-hit-padding") == 2, html
    assert "label-settings.js?v=207" not in html
    assert "sentlog-pwa-v289" in worker and "sentlog-pwa-v287" not in worker
    # Applying twice must fail before any write. Repeated builds must start clean.
    repeat = subprocess.run(["python3", str(path)], cwd=root, capture_output=True, text=True)
    assert repeat.returncode != 0
    assert (root / "sentlog/index.html").read_text(encoding="utf-8") == html
    assert (root / "sentlog/sw.js").read_text(encoding="utf-8") == worker
print("PASS precise label release: two resource URLs, offline refresh, unchanged app data, repeat-build rejection")
