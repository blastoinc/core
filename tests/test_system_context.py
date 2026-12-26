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

from blasto_node import JobRecord, auth
from blasto_node.context_limit import estimate_tokens
from blasto_node.fleet import Fleet
from blasto_node.runner import StateStore
from blasto_node.system_context import BASE, SystemContextStore, build_context_prompt
from blasto_node.tenants import user_root
from blasto_node.ui import DASHBOARD_TEMPLATE, HTML, server


class SystemContextApi(unittest.TestCase):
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

    def api(self, method="GET", path="", body=None, status=200, authorized=True, *, token=None, headers="",
            content_type="application/json"):
        # Exercise BaseHTTPRequestHandler's parser and the actual dashboard routes in memory.
        data = body if isinstance(body, bytes) else json.dumps(body or {}).encode()
        auth = f"Authorization: Bearer {token or self.token}\r\n" if authorized else ""
        request = (f"{method} {BASE}{path} HTTP/1.0\r\nHost: localhost\r\n{auth}{headers}"
                   f"Content-Type: {content_type}\r\nContent-Length: {len(data)}\r\n\r\n")
        stream = Mock()
        stream.makefile.return_value = io.BytesIO(request.encode() + data)
        out = io.BytesIO()
        stream.sendall.side_effect = out.write
        self.handler(stream, ("127.0.0.1", 0), Mock())
        head, payload = out.getvalue().split(b"\r\n\r\n")
        self.assertEqual(int(head.split()[1]), status, payload)
        if status == 200 and "format=markdown" in path:
            self.assertIn(b"text/markdown", head)
            return payload.decode()
        result = json.loads(payload)
        self.assertEqual(result["ok"], status == 200)
        self.assertEqual(result["api_version"], "2026-12-22")
        return result

    def personal_token(self, uid, role="member"):
        fleet = Fleet(self.root)
        auth = "Bearer " + self.token
        fleet.handle("POST", "/api/users", dict(id=uid, username=uid, core_role=role), auth, "")
        return fleet.handle("POST", f"/api/users/{uid}/token", {}, auth, "")["token"]


class SystemContextTests(SystemContextApi):
    def test_sources(self):
        for client in ("core", "vibe", "bots", "bots-mobile", "vibe-mobile", "bots-app", "vibe-app",
                       "pulse", "command-center", "pulse-app", "pulse-mobile", "command-center-app",
                       "command-center-mobile", "core-desktop", "vibe-desktop", "bots-desktop",
                       "pulse-desktop", "command-center-desktop"):
            entry = dict(content=client, source_service=client)
            learned = self.api("POST", "/learn", dict(entry=entry))["learned"]
            self.assertEqual(learned[0]["source_service"], client)
        self.api("POST", "/learn", dict(entry=dict(content="invalid", source_service="unknown")), 400)
        self.api("POST", "/sync", dict(entries=[], source_service="unknown"), 400)
        self.api("GET", "?source_service=unknown", status=400)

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
        self.assertFalse(merged["delta"][0]["pinned"])
        deleted = self.api("DELETE", path)
        self.assertTrue(deleted["forgotten"])
        self.assertFalse(deleted["entry"]["pinned"])
        stale = self.api("POST", "/sync", dict(entries=[pinned], revision=5))
        self.assertEqual((stale["merged_count"], stale["delta"]), (0, []))
        self.assertFalse(self.api()["entries"])
        self.assertEqual(self.api(path="?include_forgotten=true")["entries"], [deleted["entry"]])
        self.api("PATCH", "/missing", {}, 404)

    def test_settings_and_job(self):
        settings = self.api("PUT", "/settings", dict(auto_learn=False, vibe_url="https://vibe.test"))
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
        self.assertIn('<article id="systemContext">\n<h2>Memory</h2>', HTML)
        self.assertIn(DASHBOARD_TEMPLATE, (Path(__file__).parents[1] / "cloudflare/src/ui.ts").read_text())

    def test_legacy_defaults_and_isolation(self):
        member = self.personal_token("alice")
        admin = self.personal_token("bob", "admin")
        legacy = dict(id="shared", content="Private", source_service="core", source_ref="", confidence=1,
                      category="preference", updated_at="2026-01-01T00:00:00Z", version=1, active=True, pinned=False)
        original = json.dumps(dict(revision=1, entries=[legacy], changes={"shared": 1}, auto_learn=True))
        self.store.path.write_text(original)
        personal = self.api()
        self.assertEqual(personal["entries"], [dict(legacy, scope="user", clear_epoch=0, status="approved")])
        self.assertEqual(self.store.path.read_text(), original)
        self.assertEqual(personal["peers"]["pulse_url"], "")
        self.assertFalse(self.api(token=member)["entries"])
        entry = dict(id="shared", content="Company", org_id="elsewhere", updated_by="alice")
        result = self.api("POST", "/learn", dict(scope="global", entry=entry, required=True), token=admin)
        company = result["learned"][0]
        self.assertTrue(result["can_edit_global"])
        self.assertEqual((company["updated_by"], company["org_id"], company["required"]), ("bob", "default", True))
        self.assertEqual(self.api(path="?scope=global")["entries"], [company])
        self.assertEqual(self.api()["entries"], personal["entries"])
        self.api("POST", "/learn", dict(entry=dict(id="shared", content="Personal"), user_ref="owner"), token=member,
                 headers="X-Blasto-User-Id: bob\r\n")
        view = self.api(path="?scope=all", token=member)
        self.assertFalse(view["can_edit_global"])
        self.assertTrue({"context_global", "memory_clear", "memory_export", "memory_import", "clear_epoch"}
                        <= set(view["capabilities"]))
        self.assertEqual({e["scope"]: e["content"] for e in view["entries"]},
                         {"user": "Personal", "global": "Company"})
        self.assertNotIn("updated_by", json.dumps(view))
        self.assertEqual(self.api(path="/export?scope=all", token=member)["entries"], view["entries"])
        self.assertTrue((user_root(self.root, "alice") / "system_context.json").is_file())
        self.assertTrue((self.root / "org_context/default.json").is_file())
        self.assertFalse((user_root(self.root, "bob") / "org_context").exists())
        self.assertNotIn("Company", json.dumps(Fleet(self.root).peek()["trust"]["u:bob"]["audit"]))

    def test_browser_sync_uses_signed_in_user_and_saved_language(self):
        self.personal_token("alice")
        state = Fleet(self.root).peek()
        state["owner"] = dict(key=token_hex(), username="operator", github=None)
        state["user_preferences"] = {"alice": {"preferred_language": "es"}}
        _, cookie = auth.start_session(state, "alice", ["pwd"])
        (self.root / "fleet.json").write_text(json.dumps(state))
        self.api("POST", "/learn", dict(entry=dict(content="Owner")))
        alice = self.api("POST", "/learn", dict(entry=dict(content="Alice")),
                         headers="X-Blasto-User-Id: alice\r\n")["learned"]
        headers = (f"Cookie: {cookie.split(';')[0]}\r\nOrigin: https://core.test\r\n"
                   "Accept-Language: en\r\nX-Blasto-User-Id: owner\r\n")
        with patch.dict(os.environ, BLASTO_PUBLIC_URL="https://core.test"):
            result = self.api("POST", "/sync", dict(user_ref="owner", entries=[]), authorized=False, headers=headers)
            self.assertEqual(result["entries"], alice)
            self.api("POST", "/sync", dict(global_entries=[]), 403, authorized=False, headers=headers)
            output = self.api(path="/export?format=markdown", authorized=False, headers=headers)
            self.assertIn("Contexto personal", output)

    def test_all_global_mutations_require_admin_and_reserved_routes_do_not_alias_entries(self):
        member = self.personal_token("alice")
        global_entry = dict(id="shared", content="Company")
        self.api("POST", "/learn", dict(entry=global_entry, scope="global"))
        for method, path, body in (
            ("POST", "/learn", dict(entry=global_entry, scope="global")),
            ("POST", "/learn", dict(entry=dict(global_entry, scope="global"))),
            ("PATCH", "/shared?scope=global", dict(active=True)),
            ("PATCH", "/shared?scope=global", dict(required=True)),
            ("POST", "/shared/pin?scope=global", {}),
            ("DELETE", "/shared?scope=global", {}),
            ("POST", "/clear", dict(scope="global", confirm="CLEAR")),
            ("POST", "/global/approve", dict(ids=["shared"])),
            ("POST", "/import/commit", dict(scope="global")),
            ("POST", "/sync", dict(global_entries=[global_entry])),
            ("POST", "/sync", dict(global_clear_epoch=3, global_cleared_at="2026-01-01T00:00:00Z")),
            ("PUT", "/settings", dict(global_auto_learn=True)),
            ("PUT", "/settings", dict(peers={})),
            ("PUT", "/settings", dict(vibe_url="https://vibe.test")),
            ("PUT", "/settings", dict(peer_tokens={})),
        ):
            with self.subTest(method=method, path=path):
                self.assertEqual(self.api(method, path, body, 403, token=member)["error"]["code"], "forbidden")
        self.assertEqual(self.api(path="?scope=global")["entries"][0]["version"], 1)
        self.api("PUT", "/settings", dict(auto_learn=False), token=member)
        self.assertTrue(self.api()["auto_learn"])
        for name in ("learn", "settings", "sync", "clear", "export", "import", "global"):
            self.api("POST", "/learn", dict(entry=dict(id=name, content=name)))
            self.api("PATCH", "/" + name, {}, 404)
            self.api("DELETE", "/" + name, {}, 404)
            self.api("POST", "/" + name + "/pin", {}, 404)
        self.api("POST", "/import/commit", dict(scope="global"), 404)
        self.api("POST", "/import/preview", {}, 400)
        self.api("POST", "/clear", dict(scope="all", confirm="CLEAR"), 400)
        self.api("GET", "?scope=other", status=400)

    def test_global_suggestion_approval_and_filters(self):
        member = self.personal_token("alice")
        admin = self.personal_token("bob", "admin")
        body = dict(scope="global", explicit=False,
                    entry=dict(id="rule", source_service="pulse", category="goal", content="Ship soon"))
        self.assertTrue(self.api("POST", "/learn", body)["skipped"])
        self.api("PUT", "/settings", dict(global_auto_learn=True), token=admin)
        suggestion = self.api("POST", "/learn", body)["learned"][0]
        self.assertEqual(suggestion["status"], "suggested")
        self.assertFalse(self.api(path="?scope=all")["entries"])
        self.assertEqual(self.api(path="?scope=global&include_suggested=true")["entries"], [suggestion])
        self.assertFalse(self.api(path="/export?scope=global&include_suggested=true", token=member)["entries"])
        self.assertFalse(self.api(path="/export?scope=global&include_suggested=true", token=admin)["entries"])
        approved = self.api("POST", "/global/approve", dict(ids=["rule"]), token=admin)["approved"]
        self.assertEqual((approved[0]["status"], approved[0]["updated_by"]), ("approved", "bob"))
        pin = "/rule/pin?scope=global"
        self.assertTrue(self.api("POST", pin)["entry"]["pinned"])
        query = "?scope=all&category=goal&source_service=pulse&q=SHIP&pinned=true"
        self.assertEqual(len(self.api(path=query, token=member)["entries"]), 1)
        self.assertFalse(self.api("POST", pin, dict(pinned=False))["entry"]["pinned"])
        self.assertFalse(self.api(path=query)["entries"])
        self.assertFalse(self.api("POST", "/learn", body)["learned"])
        self.api("DELETE", "/rule?scope=global")
        self.assertFalse(self.api(path="/export?scope=global")["entries"])
        self.assertFalse(self.api(path="/export?scope=global&include_inactive=true")["entries"][0]["active"])
        self.assertTrue(self.api("PATCH", "/rule?scope=global", dict(active=True))["entry"]["active"])

    def test_company_secret_screening_and_export(self):
        vectors = json.loads(Path(__file__).with_name("context_redaction.json").read_text())
        for secret in vectors["secret"] + vectors["personal"]:
            result = self.api("POST", "/learn", dict(scope="global", entry=dict(content=secret)), 400)
            self.assertEqual(result["error"]["code"], "secret_detected")
            self.assertNotIn(secret, json.dumps(result))
        self.api("POST", "/learn", dict(scope="global", entries=[dict(content=v) for v in vectors["safe"]]))
        secret = "Bearer test_token_123"
        entry = self.api("POST", "/learn", dict(entry=dict(content="Note " + secret, source_ref=secret)))["learned"][0]
        self.api("POST", "/sync", dict(entries=[dict(entry, id="other", content="unsaved")],
                                      global_entries=[dict(entry, scope="global")]), 400)
        self.assertEqual(len(self.api()["entries"]), 1)
        shared = self.api("POST", "/learn", dict(scope="global", entry=dict(content="clean")))["learned"][0]
        self.api("PATCH", "/" + shared["id"] + "?scope=global", dict(content=secret), 400)
        self.assertNotIn(secret, (self.root / "org_context/default.json").read_text())
        self.assertNotIn(secret, (self.root / "fleet.json").read_text())
        for output in (json.dumps(self.api(path="/export?scope=all")), self.api(path="/export?format=markdown")):
            self.assertNotIn(secret, output)
            self.assertIn("[REDACTED]", output)
        self.assertIn(secret, self.api()["entries"][0]["content"])

    def test_scoped_clear_prevents_resurrection(self):
        member = self.personal_token("alice")
        body = dict(entry=dict(id="same", content="Use tests", pinned=True))
        first = self.api("POST", "/learn", body)["learned"][0]
        company = self.api("POST", "/learn", dict(body, scope="global"))["learned"][0]
        self.api("POST", "/learn", body, token=member)
        for wrong in ({}, {"confirm": True}, {"confirm": "clear"}):
            self.assertEqual(self.api("POST", "/clear", wrong, 400)["error"]["code"], "confirmation_required")
        cleared = self.api("POST", "/clear", dict(confirm="CLEAR", disable_auto_learn=True))
        self.assertEqual((cleared["clear_epoch"], cleared["global_clear_epoch"], cleared["cleared_count"]), (1, 0, 1))
        self.assertEqual(self.api(path="?scope=global")["entries"], [company])
        self.assertFalse(self.api()["auto_learn"])
        self.api("PUT", "/settings", dict(auto_learn=True, global_auto_learn=True))
        self.assertFalse(self.api("POST", "/learn", body)["learned"])
        self.api("POST", "/learn", dict(entry=dict(id="known", content="Other")))
        self.assertFalse(self.api("POST", "/learn", dict(entry=dict(id="known", content="use TESTS")))["learned"])
        self.api("DELETE", "/known")
        stale = dict(first, version=30, id="unknown", content="Other old context", updated_at="2000-01-01T00:00:00Z")
        result = self.api("POST", "/sync", dict(entries=[stale, first]))
        self.assertTrue(all(not e["active"] and not e["pinned"] and e["clear_epoch"] == 1 for e in result["entries"]))
        revived = self.api("POST", "/learn", dict(body, explicit=True))["learned"][0]
        self.assertEqual((revived["version"], revived["clear_epoch"], revived["active"]), (3, 1, True))
        self.api("POST", "/clear", dict(scope="global", confirm="CLEAR", disable_auto_learn=True))
        self.assertFalse(self.api()["global_auto_learn"])
        self.assertTrue(self.api()["auto_learn"])
        self.assertEqual(self.api()["entries"], [revived])
        self.assertEqual(self.api(token=member)["clear_epoch"], 0)
        self.assertEqual(self.api(token=member)["entries"][0]["version"], 1)
        self.assertFalse(self.api(path="?scope=global")["entries"])
        self.api("POST", "/sync", dict(global_entries=[company]))
        self.assertFalse(self.api(path="?scope=global")["entries"])
        self.assertEqual(self.api("POST", "/learn", dict(body, scope="global"))["learned"][0]["version"], 3)

    def test_sync_barrier_advances_on_empty_stores_and_never_rolls_back(self):
        barrier = dict(clear_epoch=4, cleared_at="2026-01-01T00:00:00Z")
        self.api("POST", "/sync", barrier)
        self.api("POST", "/sync", dict(clear_epoch=3, cleared_at="2027-01-01T00:00:00Z"))
        self.assertEqual(self.api()["clear_epoch"], 4)
        legacy = dict(id="x", category="goal", content="Old", active=True, pinned=True, source_ref="",
                      source_service="vibe", confidence=1, version=1, updated_at=barrier["cleared_at"])
        later = dict(legacy, id="y", content="New", updated_at="2026-02-01T00:00:00Z")
        self.api("POST", "/sync", dict(entries=[legacy, later]))
        self.assertEqual([e["id"] for e in self.api()["entries"]], ["y"])
        self.api("POST", "/sync", dict(clear_epoch=4, cleared_at=later["updated_at"]))
        self.assertFalse(self.api()["entries"])
        before = self.api(path="?include_inactive=true")
        for payload in (dict(clear_epoch=7), dict(clear_epoch=-1), dict(cleared_at="bad"),
                        dict(entries=[dict(legacy, required=True)]),
                        dict(global_entries=[dict(legacy, status="pending")])):
            self.api("POST", "/sync", payload, 400)
        self.assertEqual(self.api(path="?include_inactive=true"), before)

    def test_tombstone_wins_equal_version_and_explicit_readd_revives(self):
        for scope in ("user", "global"):
            with self.subTest(scope=scope):
                body = dict(scope=scope, entry=dict(id="rule", content="Use tabs"), explicit=True)
                live = self.api("POST", "/learn", body)["learned"][0]
                tombstone = self.api("DELETE", "/rule?scope=" + scope)["entry"]
                self.assertEqual(tombstone["version"], 2)
                later = dict(live, version=2, pinned=True, updated_at="2099-01-01T00:00:00Z")
                key = "global_entries" if scope == "global" else "entries"
                merged = self.api("POST", "/sync", {key: [later]})
                self.assertEqual(merged[key], [tombstone])
                restored = self.api("POST", "/learn", body)["learned"][0]
                self.assertEqual((restored["version"], restored["active"]), (3, True))
                earlier = dict(restored, active=False, pinned=True, updated_at="2000-01-01T00:00:00Z")
                winner = self.api("POST", "/sync", {key: [earlier]})[key][0]
                self.assertFalse(winner["active"] or winner["pinned"])

    def test_cross_peer_sync_and_clear_snapshots(self):
        member = self.personal_token("alice")
        other = Fleet(self.root / "other")
        key = token_hex()
        creds = dict(peer_tokens=dict(vibe_token=key))
        other.handle("PUT", BASE + "/settings", creds, "Bearer " + self.token, "")
        self.api("PUT", "/settings", dict(creds, peers=dict(vibe_url="https://vibe.test")))
        settings = self.api("PUT", "/settings", dict(peers=dict(command_center_url="", pulse_url="")))
        self.assertTrue(settings["peer_auth"]["vibe"])
        self.assertEqual(settings["peers"]["vibe_url"], "https://vibe.test")
        personal = self.api("POST", "/learn", dict(entry=dict(content="Personal")), token=member)["learned"][0]
        self.assertEqual(self.api("POST", "/sync", dict(entries=[], user_ref="owner"), token=member)["entries"],
                         [personal])
        for result in (settings, self.api(), self.api(path="/export"), Fleet(self.root).peek()):
            self.assertNotIn(key, json.dumps(result))
        self.assertNotIn(key, (self.root / "org_context/default.json").read_text())
        self.assertEqual(self.api("POST", "/sync", dict(entries=[personal]), 400, token=key)["error"]["code"],
                         "user_required")
        self.api("GET", token=key, status=401)
        self.api("POST", "/sync", dict(org_id="another", global_entries=[]), 403, token=key)
        self.api("POST", "/sync", dict(entries=[]), 400, headers="X-Blasto-User-Id: alice\r\n")
        incoming = []

        def send(request, timeout):
            self.assertEqual(request.full_url, "https://vibe.test" + BASE + "/sync")
            self.assertEqual(request.get_header("Authorization"), "Bearer " + key)
            data = json.loads(request.data)
            incoming.append(data)
            result = other.handle("POST", BASE + "/sync", data, request.get_header("Authorization"), "")
            return io.BytesIO(json.dumps(result).encode())

        with patch("urllib.request.build_opener") as build:
            build.return_value.open.side_effect = send
            sent = self.api("POST", "/sync", {}, token=member)
            self.assertTrue(sent["peer_status"]["vibe"]["ok"])
            self.assertEqual(incoming[-1]["user_ref"], "alice")
            self.assertNotIn("global_entries", incoming[-1])
            self.assertEqual(SystemContextStore(other.root, current="alice").request("GET")["entries"], [personal])
            self.assertFalse(SystemContextStore(other.root).request("GET")["entries"])
            self.api("POST", "/clear", dict(confirm="CLEAR"), token=member)
            self.assertEqual(incoming[-1]["clear_epoch"], 1)
            other.handle("POST", BASE + "/sync", incoming[0], "Bearer " + key, "")
            self.assertFalse(SystemContextStore(other.root, current="alice").request("GET")["entries"])
            self.api("POST", "/learn", dict(scope="global", entry=dict(content="Shared")))
            self.api("POST", "/sync", dict(scope="global"))
            self.assertNotIn("entries", incoming[-1])
            self.assertEqual(incoming[-1]["org_id"], "default")
            self.assertNotIn("updated_by", incoming[-1]["global_entries"][0])
            received = SystemContextStore(other.root).request("GET", query=dict(scope="global"))
            self.assertEqual(received["entries"][0]["content"], "Shared")
            build.return_value.open.side_effect = None
            build.return_value.open.return_value = io.BytesIO(b'{"ok":true,"entries":[]}')
            result = self.api("POST", "/sync", dict(scope="all"))
            self.assertEqual(result["unsupported_scopes"], ["global"])
            snapshot = json.loads(build.return_value.open.call_args.args[0].data)
            self.assertTrue(all(e["scope"] == "user" for e in snapshot["entries"]))
        SystemContextStore(self.root).request("POST", "sync", dict(clear_epoch=1, cleared_at="2026-01-01T00:00:00Z"))
        company = self.api("POST", "/sync", dict(org_id="default", global_entries=[]), token=key)
        self.assertEqual((company["clear_epoch"], company["cleared_at"]), (0, None))
        self.assertNotIn("updated_by", company["global_entries"][0])
        self.assertEqual(self.api()["clear_epoch"], 1)
        self.api("PUT", "/settings", dict(peer_tokens=dict(vibe_token="")))
        self.assertFalse(self.api()["peer_auth"]["vibe"])
        self.api("POST", "/sync", dict(user_ref="alice", entries=[]), 401, token=key)

    def test_sync_pulls_peer_changes_before_reporting_success(self):
        other = SystemContextStore(self.root / "other")
        self.api("PUT", "/settings", dict(peers=dict(vibe_url="https://vibe.test")))

        def entry(key):
            return dict(id=key, content="Item " + key, category="goal", source_service="vibe", source_ref="",
                        confidence=1, active=True, pinned=False, updated_at="2026-01-01T00:00:00Z", version=1)

        both = dict(entries=[entry("same"), entry("edited")], global_entries=[entry("rule"), entry("old")])
        self.api("POST", "/sync", both)
        other.request("POST", "sync", both)
        other.request("DELETE", "same")
        other.request("PATCH", "edited", dict(content="Edited by the peer"))
        other.request("POST", "learn", dict(entry=entry("peer")))
        other.request("POST", "clear", dict(scope="global", confirm="CLEAR"))
        other.request("POST", "learn", dict(scope="global", entry=entry("new")))
        revision = self.api()["revision"]

        def send(request, timeout):
            result = other.request("POST", "sync", json.loads(request.data))
            # A local edit while the peer answers must survive the merge.
            self.api("POST", "/learn", dict(entry=entry("during")))
            return io.BytesIO(json.dumps(result).encode())

        with patch("urllib.request.build_opener") as build:
            build.return_value.open.side_effect = send
            synced = self.api("POST", "/sync", dict(scope="all", revision=revision))
            self.assertEqual(synced["peer_status"], {"vibe": {"ok": True, "unsupported_scopes": []}})
            self.assertEqual(synced["merged_count"], 6)
            state = {e["id"]: e for e in synced["entries"]}
            self.assertFalse(state["same"]["active"])
            self.assertEqual(state["edited"]["content"], "Edited by the peer")
            self.assertEqual({e["id"] for e in synced["delta"]}, {"during", "edited", "peer", "same"})
            self.assertEqual(synced["global_clear_epoch"], 1)
            company = self.api(path="?scope=global")["entries"]
            self.assertEqual([(e["id"], e["updated_by"]) for e in company], [("new", "peer:vibe")])
            build.return_value.open.side_effect = lambda request, timeout: io.BytesIO(json.dumps(
                other.request("POST", "sync", json.loads(request.data))).encode())
            self.assertEqual(self.api("POST", "/sync", dict(scope="all"))["merged_count"], 0)
        self.assertEqual({e["id"] for e in other.request("GET")["entries"]}, {"during", "edited", "peer"})
        audit = json.loads((self.root / "fleet.json").read_text())["trust"]["u:peer:vibe"]["audit"]
        self.assertEqual(audit[-1]["action"], "context.global.sync")
        self.assertNotIn("Item new", json.dumps(audit))

    def test_sync_rejects_unverified_replies_and_clear_never_pulls(self):
        member = self.personal_token("alice")
        self.api("PUT", "/settings", dict(peers=dict(vibe_url="https://vibe.test")))
        entry = dict(id="good", content="Use tabs", category="goal", source_service="vibe", source_ref="",
                     confidence=1, active=True, pinned=False, updated_at="2026-01-01T00:00:00Z", version=1)
        good = dict(ok=True, user_ref="owner", org_id="default", entries=[entry], global_entries=[])
        before = self.api(path="?scope=all&include_inactive=true")
        with patch("urllib.request.build_opener") as build:
            def reply(value):
                build.return_value.open.side_effect = lambda request, timeout: io.BytesIO(json.dumps(value).encode())

            for bad in (dict(ok=True), dict(good, entries=None), dict(good, entries=[None]), dict(good, user_ref="sam"),
                        dict(good, org_id="other"), dict(good, org_id=None),
                        dict(good, entries=[entry, dict(entry, id="bad", confidence=2)]),
                        dict(good, entries=[entry, dict(id="partial", content="Partial")]),
                        dict(good, global_entries=[dict(entry, content="Bearer test_token_123")]),
                        dict(good, global_entries="none", capabilities=["context_global"]),
                        dict(good, clear_epoch=2, cleared_at="yesterday")):
                with self.subTest(reply=bad):
                    reply(bad)
                    result = self.api("POST", "/sync", dict(scope="all"))
                    self.assertEqual((result["peer_status"], result["merged_count"]), ({"vibe": {"ok": False}}, 0))
                    self.assertEqual(self.api(path="?scope=all&include_inactive=true"), before)
            # A personal sync never imports company entries.
            reply(dict(good, entries=[entry, dict(entry, scope="global")]))
            self.assertFalse(self.api("POST", "/sync", {})["peer_status"]["vibe"]["ok"])
            # An older peer names no user, so its entries are the owner's.
            reply(dict(ok=True, entries=[entry]))
            self.assertFalse(self.api("POST", "/sync", {}, token=member)["peer_status"]["vibe"]["ok"])
            self.assertFalse(self.api(token=member)["entries"])
            self.assertTrue(self.api("POST", "/clear", dict(confirm="CLEAR"))["peer_status"]["vibe"]["ok"])
            self.assertFalse(self.api()["entries"])

    def test_peer_settings_and_transport_failures_never_reveal_credentials(self):
        key = token_hex()
        for changes in (dict(peers={"unknown": "https://example.test"}), dict(peer_tokens={"unknown": key}),
                        dict(peer_tokens=dict(bots_token=True)), dict(vibe_url="https://user:secret@vibe.test")):
            self.api("PUT", "/settings", dict(changes, auto_learn=False), 400)
        self.assertTrue(self.api()["auto_learn"])
        self.api("PUT", "/settings", dict(pulse_url="http://pulse.test", bots_url="https://bots.test",
                                         peer_tokens=dict(pulse_token=key, bots_token=key)))
        with patch("urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect = OSError(key)
            result = self.api("POST", "/clear", dict(confirm="CLEAR"))
            opener.return_value.open.assert_called_once()
        self.assertEqual(result["peer_status"], {"pulse": {"ok": False}, "bots": {"ok": False}})
        self.assertNotIn(key, json.dumps(result))
        self.assertEqual(self.api()["clear_epoch"], 1)

    def test_prompt_layers_precedence_budget_and_spillover(self):
        def memory(scope, content, **fields):
            return dict(scope=scope, active=True, category="convention", content=content) | fields

        prompt = build_context_prompt([
            memory("global", "Always use tabs for source", required=True),
            memory("user", "Never use tabs", category="preference"),
            memory("global", "We use Markdown"),
            memory("user", "I prefer Markdown for docs"),
            memory("user", "Use tabs", category="goal"),
            memory("global", "Unreviewed", status="suggested"), memory("user", "Hidden", active=False)])
        self.assertLess(prompt.index("Company context"), prompt.index("Personal context"))
        self.assertIn("[convention, required] Always use tabs", prompt)
        self.assertIn("I prefer Markdown", prompt)
        self.assertIn("[goal] Use tabs", prompt)
        for text in ("Never use tabs", "We use Markdown", "Unreviewed", "Hidden"):
            self.assertNotIn(text, prompt)
        entries = [memory(scope, f"{scope[0]}{i:02d} " + "x" * 50) for scope in ("global", "user") for i in range(30)]
        split = build_context_prompt(entries, budget=500)
        self.assertLessEqual(estimate_tokens(split), 500)
        self.assertAlmostEqual(split.count("] g") / split.count("- ["), 0.4, delta=0.06)
        self.assertGreater(build_context_prompt(entries[:30], budget=500).count("] g"), split.count("] g") * 2)
