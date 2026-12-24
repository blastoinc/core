#!/usr/bin/env python3
"""Vendor the shared Blasto UI kit for both runtimes. Usage: python3 scripts/vendor_blasto_ui.py path/to/branding/ui"""
import json
import sys
from pathlib import Path

source = Path(sys.argv[1])
kit = {**json.loads((source / "version.json").read_text(encoding="utf8")),
       "head": (source / "theme-head-snippet.html").read_text(encoding="utf8").strip(),
       "css": (source / "blasto-ui.css").read_text(encoding="utf8"),
       "js": (source / "blasto-ui.js").read_text(encoding="utf8")}
target = Path(__file__).resolve().parents[1] / "blasto_node/blasto_ui.json"
target.write_text(json.dumps(kit, indent=2, ensure_ascii=False) + "\n", encoding="utf8")
