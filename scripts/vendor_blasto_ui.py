#!/usr/bin/env python3
"""Vendor the shared Blasto UI kit and the brand fonts for both runtimes. Usage: python3 scripts/vendor_blasto_ui.py path/to/branding/ui"""
import base64
import json
import shutil
import sys
from pathlib import Path

source = Path(sys.argv[1])
fonts = source.resolve().parent / "fonts"
kit = {**json.loads((source / "version.json").read_text(encoding="utf8")),
       "head": (source / "theme-head-snippet.html").read_text(encoding="utf8").strip(),
       "css": (fonts / "blasto-fonts.css").read_text(encoding="utf8") + (source / "blasto-ui.css").read_text(encoding="utf8"),
       "js": (source / "blasto-ui.js").read_text(encoding="utf8"),
       "fonts": {path.name: base64.b64encode(path.read_bytes()).decode() for path in sorted(fonts.glob("*.woff2"))}}
target = Path(__file__).resolve().parents[1] / "blasto_node/blasto_ui.json"
(target.parent / "fonts").mkdir(exist_ok=True)
for license in fonts.glob("*-LICENSE.txt"):
    shutil.copy(license, target.parent / "fonts")
target.write_text(json.dumps(kit, indent=2, ensure_ascii=False) + "\n", encoding="utf8")
