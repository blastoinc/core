import io
import json
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

from blasto_node import JobRecord
from blasto_node.runner import StateStore
from blasto_node.system_context import BASE, SystemContextStore
from blasto_node.ui import DASHBOARD_TEMPLATE, HTML, server


class SystemContextTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.store = SystemContextStore(self.root)
        self.token = token_hex()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN=self.token, BLASTO_CORE_SAFETY_REQUIRED="false"))
        self.runner = SimpleNamespace(state=StateStore(self.root), license=Mock())
        self.runner.license.status.return_value = {"valid": True}
        with patch("blasto_node.ui.ThreadingHTTPServer") as http:
            server(self.runner)
            self.handler = http.call_args.args[1]

    def api(self, method="GET", path="", body=None, status=200, authorized=True):
        # Exercise BaseHTTPRequestHandler's parser and the actual dashboard routes in memory.
        data = json.dumps(body or {}).encode()
        auth = f"Authorization: Bearer {self.token}\r\n" if authorized else ""
        request = (f"{method} {BASE}{path} HTTP/1.0\r\nHost: localhost\r\n{auth}"
                   f"Content-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n")
        stream = Mock()
        stream.makefile.return_value = io.BytesIO(request.encode() + data)
        out = io.BytesIO()
        stream.sendall.side_effect = out.write
        self.handler(stream, ("127.0.0.1", 0), Mock())
        head, payload = out.getvalue().split(b"\r\n\r\n")
        self.assertEqual(int(head.split()[1]), status, payload)
        result = json.loads(payload)
        self.assertEqual(result["ok"], status == 200)
        self.assertEqual(result["api_version"], "2026-12-22")
        return result

    def test_mobile_sources(self):
        for client in ("bots-mobile", "vibe-mobile", "bots-app", "vibe-app"):
            entry = dict(content=client, source_service=client)
            learned = self.api("POST", "/learn", dict(entry=entry))["learned"]
            self.assertEqual(learned[0]["source_service"], client)

    def test_http(self):
        self.assertEqual(self.api(authorized=False, status=401)["error"]["code"], "unauthorized")
        self.assertEqual(self.api()["revision"], 0)
        entry = {"category": "goal", "content": "Ship today"}
        first = self.api("POST", "/learn", dict(entry=entry))["learned"][0]
        again = self.api("POST", "/learn", dict(entries=[dict(entry, content=" ship   TODAY ")]))
        self.assertEqual(again["learned"][0]["id"], first["id"])
        self.assertEqual(again["revision"], 2)
        self.assertEqual(len(self.api(path="?category=goal&q=SHIP")["entries"]), 1)
        self.assertFalse(self.api(path="?category=interest")["entries"])
        path = "/" + first["id"]
        pinned = self.api("PATCH", path, dict(pinned=True, confidence=0.9))["entry"]
        self.assertEqual(pinned["version"], 3)
        newer = dict(pinned, version=4, content="Ship tomorrow", pinned=False)
        merged = self.api("POST", "/sync", dict(entries=[newer], revision=3))
        self.assertTrue(merged["delta"][0]["pinned"])
        deleted = self.api("DELETE", path)
        self.assertTrue(deleted["forgotten"])
        self.assertFalse(deleted["entry"]["pinned"])
        stale = self.api("POST", "/sync", dict(entries=[pinned], revision=5))
        self.assertEqual((stale["merged_count"], stale["delta"]), (0, []))
        self.assertFalse(self.api()["entries"])
        self.assertEqual(self.api(path="?include_forgotten=true")["entries"], [deleted["entry"]])
        self.api("PATCH", "/missing", {}, 404)

    def test_settings_and_job(self):
        settings = self.api("PUT", "/settings", dict(auto_learn=False, peers=dict(vibe_url="https://vibe.test")))
        self.assertFalse(settings["auto_learn"])
        self.assertEqual(self.api()["peers"]["vibe_url"], "https://vibe.test")
        body = dict(entry=dict(content="Use tests"))
        self.assertTrue(self.api("POST", "/learn", body)["skipped"])
        self.api("POST", "/learn", dict(body, explicit=True))
        job = dict(status="completed", provider="local", task_id="example")
        self.assertTrue(self.store.auto_learn_from_job(job)["skipped"])
        self.api("PUT", "/settings", dict(auto_learn=True))
        self.runner.state.save(JobRecord("example", "s", "private prompt", status="review", provider="local"))
        learned = self.api()["entries"][1]
        self.assertEqual(learned["source_ref"], "example")
        self.assertNotIn("private prompt", learned["content"])
        self.api("DELETE", "/" + learned["id"])
        self.assertEqual(self.store.auto_learn_from_job(job)["learned"], [])

    def test_memory_merge_and_atomic_validation(self):
        store = SystemContextStore()
        entry = store.request("POST", "learn", dict(entry=dict(content="Use Python")))["learned"][0]
        remote = dict(entry, id="peer", content="USE Python", active=False, version=2)
        result = store.request("POST", "sync", dict(entries=[remote]))
        self.assertEqual(result["entries"][0]["id"], entry["id"])
        self.assertFalse(result["entries"][0]["active"])
        self.api("POST", "/learn", dict(entries=[dict(content="valid"), dict(confidence=2)]), 400)
        self.assertEqual(self.api()["revision"], 0)

    def test_concurrent_writers_and_timestamp_conflicts(self):
        def learn(i):
            return SystemContextStore(self.root).request("POST", "learn", dict(entry=dict(content=f"Item {i}")))

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(learn, range(12)))
        state = self.store.request("GET")
        self.assertEqual((state["revision"], len(state["entries"])), (12, 12))
        first = state["entries"][0]
        later = dict(first, updated_at="2099-01-01T00:00:00Z", pinned=True)
        self.assertEqual(self.store.request("POST", "sync", dict(entries=[later]))["merged_count"], 1)
        forgotten = dict(later, active=False, pinned=False)
        result = self.store.request("POST", "sync", dict(entries=[forgotten, first]))
        self.assertEqual(result["entries"][0], forgotten)

    def test_dashboard_parity(self):
        self.assertIn("System Context", HTML)
        self.assertIn(DASHBOARD_TEMPLATE, (Path(__file__).parents[1] / "cloudflare/src/ui.ts").read_text())
