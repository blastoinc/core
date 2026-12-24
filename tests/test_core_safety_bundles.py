import hashlib
import json
import os
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from blasto_node.safety_bundles import BASE, Bundles, verify
from blasto_node.ui import server
from test_core_safety import encode
from test_runner import RepoTestCase, agent
from test_ui import serve


class BundleTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.private = Ed25519PrivateKey.generate()
        self.public = self.private.public_key()
        self.key = encode(self.public.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="installation-test", CORE_SAFETY_PUBLIC_KEY=self.key,
                                     BLASTO_CORE_SAFETY_BUNDLE_DIR=str(self.tmp)))
        self.index = dict(kind="hash-index", version="a", issued_at="2025-01-01T00:00:00Z",
                          provider="custom", entries=[dict(algorithm="sha256", digest="ab"*32, match_id="synthetic")])
        self.rules = dict(kind="rulepack", version="b", issued_at="2025-01-01T00:00:00Z",
                          rules=[dict(category="S1", pattern=r"\btest")], helplines={"ES": "Prueba de atención"})
        self.file = self.tmp / "bundles.json"

    def sign(self, payload):
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
        return dict(payload=payload, signature=encode(self.private.sign(data)))

    def api(self, action, body=None, status=200, token="installation-test"):
        headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token}
        data = json.dumps(body).encode() if body is not None else None
        try:
            path = action if action.startswith("/") else BASE + action
            response = urlopen(Request(self.url + path, data, headers))
        except HTTPError as exc:
            response = exc
        with response:
            result = json.load(response)
            self.assertEqual(response.code, status, result)
            if action.startswith("/"):
                return result
            self.assertEqual(result["ok"], status == 200)
            self.assertEqual(result["api_version"], "v1")
            return result

    def test_keys_schema_and_rollback(self):
        for key in (self.key, json.dumps(dict(kty="OKP", crv="Ed25519", x=self.key)),
                    self.public.public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()):
            with patch.dict(os.environ, CORE_SAFETY_BUNDLE_PUBLIC_KEY=key, CORE_SAFETY_PUBLIC_KEY="invalid"):
                for p in (self.index, self.rules):
                    self.assertEqual(verify(self.sign(p)), p["kind"])
        for p in (self.index | dict(entries=[]), self.index | dict(provider="unknown"),
                  self.index | dict(expires_at="2025-01-02T00:00:00Z"), self.rules | dict(helplines=[]),
                  self.rules | dict(rules=[dict(category="S1", pattern="(test)+")]),
                  self.rules | dict(issued_at="2999-01-01T00:00:00Z")):
            with self.assertRaises(ValueError):
                verify(self.sign(p))
        store = Bundles(self.tmp)
        store.install(self.sign(self.index))
        with self.assertRaises(ValueError):
            store.install(self.sign(self.index | dict(issued_at="2024-01-01T00:00:00Z")))
        with self.assertRaises(ValueError):
            store.install(self.sign(self.index), "rulepack")

    def test_airgap_api(self):
        self.url = serve(self, server(self.runner({"a": agent("pass")}), port=0))
        self.api("status", status=401, token="invalid")
        self.api("import", self.sign(self.index), 401, token="invalid")
        self.api("sync", {}, 401, token="invalid")
        self.api("/api/users", dict(id="sam", username="Sam", core_role="member"))
        personal = self.api("/api/users/sam/token", {})["token"]
        self.api("status", status=403, token=personal)
        self.api("import", self.sign(self.index), 403, personal)
        self.assertFalse(self.api("sync", {})["schedule"]["enabled"])
        self.assertFalse(self.api("import", self.sign(self.index))["offline_ready"])
        result = self.api("import", self.sign(self.rules))
        self.assertTrue(result["offline_ready"])
        self.assertEqual(result["hash_index"]["hash_count"], 1)
        self.assertEqual(result["rulepack"]["source"], "airgap-import")
        self.assertEqual(result["rulepack"]["helpline_count"], 1)
        raw = self.file.read_bytes()
        snapshot = json.loads(raw)
        records = json.dumps(snapshot["records"], ensure_ascii=False, separators=(",", ":")).encode()
        self.assertEqual(hashlib.sha256(records).hexdigest(), snapshot["integrity"])
        for p in (self.index, self.rules):
            self.api("import", self.sign(p) | dict(payload=p | dict(version="evil")), 400)
            self.api("import", self.sign(p) | dict(signature=encode(bytes(64))), 400)
        self.assertEqual(self.file.read_bytes(), raw)
        self.assertTrue(Bundles(self.tmp).status()["offline_ready"])
        self.assertNotIn("entries", json.dumps(self.api("status")))

    def test_scheduler_sync_offline_and_gateway(self):
        calls = []
        feeds = {"/index": self.sign(self.index), "/rules": self.sign(self.rules),
                 "/v1/bundles/status": {"offline_ready": True, "unexpected": "private"}}

        class Feed(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                calls.append((self.path, self.headers.get("Authorization")))
                self.send_response(200 if self.path in feeds else 503)
                self.end_headers()
                self.wfile.write(json.dumps(feeds.get(self.path)).encode())

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Feed)
        url = serve(self, httpd)
        os.environ.update(CORE_SAFETY_HASH_FEED_URL=url + "/index", BLASTO_CORE_SAFETY_RULEPACK_FEED_URL=url + "/rules",
                          BLASTO_CORE_SAFETY_GATEWAY_URL=url, BLASTO_CORE_SAFETY_SYNC_INTERVAL_SECONDS="1",
                          BLASTO_CORE_SAFETY_FEED_TOKEN="private")
        self.url = serve(self, server(self.runner({"a": agent("pass")}), port=0))
        deadline = time.monotonic() + 20
        while not (self.tmp / "sync.json").exists():
            self.assertLess(time.monotonic(), deadline, "safety bundle sync never wrote sync.json")
            time.sleep(.02)
        status = self.api("status")
        self.assertTrue(status["offline_ready"])
        self.assertEqual(status["gateway"], {"offline_ready": True})
        self.assertEqual(status["schedule"]["interval_seconds"], 60)
        self.assertTrue(status["schedule"]["next_sync_at"])
        self.assertEqual(calls, [("/index", "Bearer private"), ("/rules", "Bearer private"), ("/v1/bundles/status", None)])
        feeds["/index"] = self.sign(self.index | dict(version="updated"))
        self.assertEqual(self.api("sync", {})["hash_index"]["version"], "updated")
        raw = self.file.read_bytes()
        feeds["/index"]["signature"] = encode(bytes(64))
        del feeds["/rules"]
        result = self.api("sync", {})
        self.assertEqual(result["hash_index"]["last_sync_error"], "invalid_bundle")
        self.assertEqual(result["rulepack"]["last_sync_error"], "feed_unavailable")
        httpd.shutdown()
        httpd.server_close()
        result = self.api("sync", {})
        self.assertTrue(result["offline_ready"])
        self.assertIsNone(result["gateway"])
        self.assertEqual(result["last_sync_error"], "feed_unavailable")
        self.assertEqual(self.file.read_bytes(), raw)
        self.assertNotIn("private", json.dumps(result))
