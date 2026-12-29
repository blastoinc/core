import hashlib
import hmac
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node.cli import build_parser
from blasto_node.fleet import Worker, merge_config
from blasto_node.i18n import UI_KIT, render, t
from blasto_node.ui import ASSETS, DASHBOARD_TEMPLATE, LOGIN_TEMPLATE, HTML, LOGIN, VERSIONS, server


class FleetTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, CORE_API_TOKEN="offline-test")
        env.start()
        self.addCleanup(env.stop)
        self.local = self.runner({"fake": agent("pass")})
        self.url = serve(self, server(self.local, port=0))

    def api(self, path, data=None, token="offline-test", method=None):
        body = None if data is None else json.dumps(data).encode()
        req = Request(
            self.url + "/api/" + path,
            body,
            {"Content-Type": "application/json", "Authorization": "Bearer " + token},
            method=method,
        )
        with urlopen(req, timeout=5) as result:
            return json.load(result)

    def node(self, name):
        minted = self.api("nodes/tokens", {})
        token = minted["token"]
        self.assertIn(token, minted["join_command"])
        self.assertTrue(minted["join_command"].startswith("blasto-node worker "))
        self.api("nodes/register", {"node_id": name, "providers": ["codex"], "max_concurrency": 2}, token)
        return token

    def rejected(self, status, *args, **kwargs):
        with self.assertRaises(HTTPError) as caught:
            self.api(*args, **kwargs)
        self.assertEqual(status, caught.exception.code)

    def test_local_worker_pairing_and_opt_out(self):
        token = "local.test"
        with patch.dict(os.environ, FOREMAN_NODE_TOKEN=token, BLASTO_ENABLE_LOCAL_WORKER="true"):
            self.api("config", token=token)
            self.rejected(401, "nodes/register", {"node_id": "other"}, token)
            self.api("nodes/register", {"node_id": "local", "providers": ["codex"]}, token)
            self.api("nodes/local/heartbeat", {}, token)
            os.environ["BLASTO_ENABLE_LOCAL_WORKER"] = "false"
            self.rejected(401, "nodes/local/claim", {}, token)

    def test_auth_revoke(self):
        with patch("hmac.compare_digest", wraps=hmac.compare_digest) as secure:
            a = self.node("one")
            self.assertTrue(secure.called)
        self.assertEqual((self.local.state.root / "fleet.json").stat().st_mode & 0o777, 0o600)
        self.rejected(401, "nodes/tokens", {}, a)
        self.rejected(401, "nodes/one/claim", {}, a + "x")
        self.rejected(401, "nodes/two/claim", {}, a)
        self.api("tasks/submit", {"spec": "# A messy spec"})
        self.api("nodes/one/claim", {}, a)
        self.api("nodes/one/revoke", {})
        self.rejected(401, "nodes/one/heartbeat", {}, a)
        self.rejected(401, "config", None, a)
        self.assertEqual("waiting", self.api("state")["jobs"][0]["status"])

    def test_titles_on_submit_claim_and_upgrade(self):
        token = self.node("one")
        prompt = "# Fix signup\nAdd form validation."
        [key] = self.api("tasks/submit", {"spec": prompt})["task_ids"]
        self.api("tasks/submit", {"tasks": [
            {"id": "docs", "prompt": "Write setup docs.", "title": "Quick start"},
            {"id": "plan", "prompt": "Plan deployment. Split into steps.", "kind": "plan"},
        ]})
        self.assertEqual([j["title"] for j in self.api("state")["jobs"]],
                         ["Fix signup", "Quick start", "Plan deployment"])
        lease = self.api("nodes/one/claim", {}, token)
        self.assertEqual(lease["task"]["title"], "Fix signup")
        self.assertEqual(lease["task"]["prompt"], prompt)

        # Simulate an existing lease from before titles were stored.
        path = self.local.state.root / "fleet.json"
        state = json.loads(path.read_text())
        del state["queues"]["default"][key]["title"]
        path.write_text(json.dumps(state))
        [active] = self.api("nodes")["nodes"][0]["active_leases"]
        self.assertEqual((active["task_id"], active["title"]), (key, "Fix signup"))
        self.api("nodes/one/complete", {"lease_id": lease["lease_id"], "status": "review"}, token)
        self.assertEqual(self.api("jobs/" + key)["title"], "Fix signup")

    def test_atomic(self):
        a, b = self.node("a"), self.node("b")
        self.api("tasks/submit", {"spec_url": "https://example.org/spec.md"})
        with ThreadPoolExecutor(2) as pool:
            results = list(
                pool.map(
                    lambda pair: self.api("nodes/" + pair[0] + "/claim", {}, pair[1]), [("a", a), ("b", b)]
                )
            )
        self.assertEqual(sum(bool(x["task"]) for x in results), 1)

    def test_serial_submission_across_workers(self):
        a, b = self.node("a"), self.node("b")
        ids = self.api("tasks/submit", {
            "serial": True,
            "tasks": [{"prompt": "one"}, {"id": "two", "prompt": "two"}, {"prompt": "three"}],
        })["task_ids"]
        first = self.api("nodes/a/claim", {}, a)
        self.assertEqual(first["task"]["id"], ids[0])
        self.assertIsNone(self.api("nodes/b/claim", {}, b)["task"])
        self.api("tasks/submit", {"id": "other", "prompt": "independent"})
        self.assertEqual(self.api("nodes/b/claim", {}, b)["task"]["id"], "other")
        self.api("nodes/a/complete", {"lease_id": first["lease_id"], "status": "completed"}, a)
        second = self.api("nodes/b/claim", {}, b)
        self.assertEqual(second["task"]["id"], "two")
        self.assertEqual(second["task"]["depends_on"], [ids[0]])
        self.assertIsNone(self.api("nodes/a/claim", {}, a)["task"])
        self.api("nodes/b/complete", {"lease_id": second["lease_id"], "status": "blocked"}, b)
        self.assertIsNone(self.api("nodes/a/claim", {}, a)["task"])
        self.assertEqual(self.api("jobs/" + ids[2])["depends_on"], ["two"])

    def test_serial_submission_combines_dependencies(self):
        self.api("tasks/submit", {
            "serial": True, "depends_on": ["shared"],
            "tasks": [
                {"id": "one", "prompt": "one"},
                {"id": "two", "prompt": "two", "depends_on": ["extra"]},
                {"id": "three", "prompt": "three", "depends_on": ["two", "shared"]},
            ],
        })
        self.assertEqual(self.api("jobs/one")["depends_on"], ["shared"])
        self.assertCountEqual(self.api("jobs/two")["depends_on"], ["extra", "shared", "one"])
        self.assertCountEqual(self.api("jobs/three")["depends_on"], ["two", "shared"])

    def test_invalid_serial_submission_is_atomic(self):
        tasks = [{"id": "one", "prompt": "one"}, {"id": "two", "prompt": "two"}]
        for options in ({"serial": "true"}, {"serial": 1}, {"depends_on": "one"}, {"depends_on": ["two"]}):
            with self.subTest(options):
                self.rejected(400, "tasks/submit", {"tasks": tasks, **options})
        self.assertEqual(self.api("state")["jobs"], [])

    def test_reassignment(self):
        a, b = self.node("a"), self.node("b")
        self.api("tasks/submit", {"tasks": [{"id": i, "prompt": "work"} for i in ("done", "ask")]})

        def finish(status, **kwargs):
            lease = self.api("nodes/a/claim", {}, a)
            self.api("nodes/a/complete", dict(lease_id=lease["lease_id"], status=status, **kwargs), a)

        finish("review", patch="+line", report="# Memo")
        finish("needs_human", human_question={"question": "What?"})
        self.api("jobs/ask/answer", {"answer": "Yes"})
        old = self.api("nodes/a/claim", {}, a)
        with patch("blasto_node.fleet.time.time", return_value=old["lease_expires_at"] - 10):
            self.api("nodes/a/heartbeat", {"lease_id": old["lease_id"]}, a)
            self.assertGreater(self.api("jobs/ask")["lease_expires_at"], old["lease_expires_at"])
        with patch("blasto_node.fleet.time.time", return_value=old["lease_expires_at"] + 130):
            self.assertEqual("waiting", self.api("jobs/ask")["status"])
            new = self.api("nodes/b/claim", {}, b)
            self.assertEqual("Yes", new["task"]["human_answer"]["answer"])
            self.assertEqual(new["task"]["title"], old["task"]["title"])
            self.assertNotEqual(new["lease_id"], old["lease_id"])
            self.rejected(409, "nodes/a/complete", {"status": "review", "lease_id": old["lease_id"]}, a)
        self.assertEqual("+line", self.api("jobs/done")["patch"])
        self.assertEqual("# Memo", self.api("jobs/done")["report"])

    def test_config_worker_and_execution(self):
        token = self.api("nodes/tokens", {})["token"]
        override = self.tmp / "local.json"
        override.write_text(
            json.dumps(
                {
                    "repo": str(self.repo),
                    "max_jobs": 1,
                    "providers": {"codex": agent(EDIT, included_only=False)},
                }
            )
        )
        args = build_parser().parse_args(
            [
                "worker",
                "--control-plane",
                "https://example.org",
                "--token",
                token,
                "--local-config",
                str(override),
                "--node-id",
                "test",
                "--execute",
            ]
        )
        worker = Worker(args)
        self.addCleanup(lambda: worker.pool and worker.pool.shutdown())
        worker.api = lambda path, data=None: self.api(path, data, token)
        self.api("config", {"providers": {"codex": {}}}, method="PUT")
        worker.tick()
        version = worker.version
        cfg = {"providers": {"codex": {"model": "offline", "max_concurrency": 3}}, "max_jobs": 5}
        self.rejected(400, "config", dict(cfg, api_key="bad"), "offline-test", "PUT")
        self.api("config", cfg, method="PUT")
        worker.tick()
        self.assertEqual(version + 1, worker.version)
        self.assertEqual(1, worker.runner.config.max_jobs)
        self.assertEqual("offline", worker.runner.config.providers["codex"].model)
        self.assertFalse(worker.runner.config.providers["codex"].included_only)
        self.assertEqual({"a": [1]}, merge_config({"a": [0, 2]}, {"a": [1]}))
        self.api("tasks/submit", {"tasks": [{"id": "run", "prompt": "test"}]})
        self.rejected(400, "jobs/run/append", {"text": " "})
        self.api("jobs/run/append", {"text": "appended text"})
        worker.tick()
        self.rejected(409, "jobs/run/append", {"text": "late"})
        future, _, _ = next(iter(worker.active.values()))
        future.result(timeout=5)
        worker.tick()
        self.assertIn("tracked.txt", self.api("jobs/run")["patch"])
        self.assertIn("appended text", self.api("jobs/run")["patch"])
        self.assertEqual(1, self.api("state")["provider_metrics"]["test/codex"]["completed"])

    def test_github(self):
        token = "offline-placeholder"
        entry = self.api("connections", {"provider": "github", "account_label": "tester",
                                         "env": {"GITHUB_TOKEN": token}})
        status = self.api("github/status")
        self.assertTrue(status["connected"])
        self.assertNotIn(token, json.dumps(status))
        self.assertIn("****", status["token_masked"])
        self.assertEqual((self.local.state.root / "secrets.json").stat().st_mode & 0o777, 0o600)
        self.api("connections/" + entry["id"], method="DELETE")
        self.assertFalse(self.api("github/status")["connected"])

    def test_metrics(self):
        a = self.node("a")
        self.api("nodes/a/heartbeat", {"provider_metrics": {"codex": {"quota_remaining_pct": 64}}}, a)
        metrics = self.api("state")["provider_metrics"]
        self.assertEqual(metrics["a/codex"]["quota_remaining_pct"], 64)
        self.assertIn("fallbacks", metrics["fake"])

    def test_ui_kit(self):
        for name, kind in (("css", "text/css"), ("js", "text/javascript")):
            with urlopen(self.url + "/blasto-ui." + name, timeout=5) as response:
                self.assertEqual(response.headers["Content-Type"], kind + "; charset=utf-8")
                self.assertEqual(response.headers["Cache-Control"], "public, max-age=300, stale-while-revalidate=86400")
                self.assertEqual(response.read().decode(), UI_KIT[name])
        request = Request(self.url + "/api/profile/theme", b'{"theme_preference":"dark"}', method="PUT",
                          headers={"Content-Type": "application/json", "Authorization": "Bearer offline-test"})
        with urlopen(request, timeout=5) as response:
            self.assertEqual(json.load(response), {"theme_preference": "dark"})
            self.assertEqual(response.headers["Set-Cookie"],
                             "blasto_theme_preference=dark; Path=/; Max-Age=31536000; SameSite=Lax")
        # The theme must apply before the first stylesheet loads.
        for template in (DASHBOARD_TEMPLATE, LOGIN_TEMPLATE):
            page = render(template)
            self.assertLess(page.index(UI_KIT["head"]), page.index("<link"))
            self.assertIn('data-blasto-module="core"', page)
            self.assertIn("/blasto-ui.css?v=" + UI_KIT["version"], page)
        for part in ("data-blasto-theme-control", 'id="workerStrip"', 'id="navSheet"', "BlastoUI.runAction"):
            self.assertIn(part, HTML)

    def test_public_files_are_cached_by_content(self):
        forever = "public, max-age=31536000, immutable"
        brief = "public, max-age=300, stale-while-revalidate=86400"
        setup = Request(self.url + "/auth/setup", json.dumps({
            "username": "chris", "password": "owner-password", "invite_code": "TEST", "setup_token": "offline-test",
        }).encode(), {"Content-Type": "application/json", "Origin": self.url})
        with patch.dict(os.environ, BLASTO_INVITE_CODES="TEST"), urlopen(setup, timeout=5) as response:
            auth = {"Cookie": response.headers["Set-Cookie"].split(";")[0]}

        def get(path, **headers):
            try:
                with urlopen(Request(self.url + path, headers=headers), timeout=5) as response:
                    return response.status, response.headers, response.read()
            except HTTPError as exc:
                with exc:
                    return exc.code, exc.headers, exc.read()

        for path, (body, mime) in ASSETS.items():
            body = body if isinstance(body, bytes) else body.encode()
            version = hashlib.sha256(body).hexdigest()[:16]
            for query, cache in (("?v=" + version, forever), ("", brief), ("?v=2.2.0", brief)):
                status, headers, text = get(path + query)
                self.assertEqual((status, headers["Cache-Control"], headers.get_content_type(), text), (200, cache, mime, body))
            for seen in (f'"{version}"', f'W/"{version}"', f'"old", "{version}"'):
                status, headers, text = get(path, **{"If-None-Match": seen})
                self.assertEqual((status, headers["ETag"], text), (304, f'"{version}"', b""))
            self.assertEqual(get(path, **{"If-None-Match": '"old"'})[0], 200)
        # Pages name their files by content. Pages, API answers and unknown files are never stored.
        for headers in ({}, auth):
            _, answer, page = get("/", **headers)
            page = page.decode()
            self.assertEqual(answer["Cache-Control"], "no-store")
            self.assertEqual('id="signOut"' in page, bool(headers))
            for path in ("/blasto-ui.css", "/blasto-ui.js", "/repo-icons/core.svg"):
                self.assertIn(f'="{path}?v={VERSIONS[path]}"', page)
            for path in ("/api/projects", "/api/users", "/api/config", "/api/preferences", "/repo-icons/other.svg"):
                self.assertNotRegex(get(path + "?v=" + VERSIONS["/blasto-ui.css"], **headers)[1].get("Cache-Control", ""),
                                    "public|immutable|max-age")

    def ai_route_error(self, language):
        """Return the error text of an invalid AI request with this Accept-Language."""
        request = Request(self.url + "/api/v1/ai/route", b"{}", {
            "Authorization": "Bearer offline-test", "Content-Type": "application/json", "Accept-Language": language})
        with self.assertRaises(HTTPError) as caught:
            urlopen(request, timeout=5)
        with caught.exception as error:
            self.assertEqual(error.code, 400)
            return json.loads(error.read())["error"]

    def test_workspace_language(self):
        self.assertEqual(self.ai_route_error("es"), t("invalid_request", "es"))
        self.assertEqual(self.ai_route_error("en"), t("invalid_request", "en"))
        self.assertEqual(self.api("preferences"), {"preferred_language": "en", "theme_preference": "system"})
        request = Request(self.url + "/", headers={"Accept-Language": "fr,en;q=.3,es-MX;q=.9"})
        with urlopen(request, timeout=5) as response:
            self.assertIn(b'<html lang="es" dir="ltr"', response.read())
        self.rejected(401, "preferences", {"preferred_language": "es"}, "wrong")
        self.assertEqual(self.api("preferences", {"locale": "es-419"}),
                         {"preferred_language": "es", "theme_preference": "system"})
        self.assertEqual(self.api("state")["preferred_language"], "es")
        self.assertEqual(self.ai_route_error("en"), t("invalid_request", "es"))
        with self.assertRaises(HTTPError) as caught:
            self.api("preferences", {"preferred_language": "fr"})
        with caught.exception as error:
            self.assertEqual(error.code, 400)
            self.assertEqual(json.load(error)["error"], "Idioma no compatible")
        self.assertEqual(self.api("preferences")["preferred_language"], "es")
        self.api("preferences", {"preferred_language": "en-GB"})
        with urlopen(request, timeout=5) as response:
            self.assertIn(b'<html lang="en" dir="ltr"', response.read())

    def test_dashboard(self):
        for text in ["Light / Dark", "Setup Walkthrough", "Help &amp; Docs", "<dialog"]:
            self.assertIn(text, HTML)
        header = re.search(r'<header class="blasto-topbar">.*?</header>', HTML, re.S).group(0)
        self.assertIn('id="signOut"', header)
        self.assertIn("Sign out", header)
        parts = ["blasto-topbar-menu", "data-blasto-app-switcher", "/repo-icons/core.svg", "Blasto Core", 'id="pageTitle"',
                 "blasto-topbar-spacer", "blasto-topbar-actions", "blasto-topbar-account", 'id="signOut"']
        found = [header.index(part) for part in parts]
        self.assertEqual(found, sorted(found))
        self.assertIn('aria-haspopup="menu"', header)
        self.assertTrue(header.endswith('id="signOut">Sign out</button></div></header>'))
        for page in (HTML, LOGIN):
            self.assertIn('<header class="blasto-topbar">', page)
            self.assertRegex(page, r'id="menu"[^>]*aria-controls="navSheet"')
            self.assertRegex(page, r'(?s)<div id="navSheet".*?<div data-blasto-app-list></div>')
            self.assertIn("BlastoUI.initAppSwitcher({currentApp:'core',apps:described([])})", page)
        self.assertNotIn('id="signOut"', LOGIN)
        # Core opens on system configuration. Projects and coding screens belong to Blasto Vibe.
        sections = re.findall(r'<section data-page="(\w+)"( hidden)?', HTML)
        self.assertEqual(sections, [("general", ""), ("access", " hidden"), ("connections", " hidden"),
                                    ("machines", " hidden"), ("system", " hidden"), ("schedules", " hidden")])
        for path in ("tasks/submit", "api('state", "api('jobs", "api('review'", "nodes/tokens", "nodes/container"):
            self.assertNotIn(path, HTML)
        # The Worker imports the same two files, and each holds one page between two backticks.
        root = Path(__file__).parents[1]
        for name, template in (("dashboard", DASHBOARD_TEMPLATE), ("login", LOGIN_TEMPLATE)):
            self.assertIn(f'from "../../blasto_node/{name}.js"', (root / "cloudflare/src/ui.ts").read_text())
            source = (root / f"blasto_node/{name}.js").read_text(encoding="utf8")
            self.assertTrue(source.endswith(f"export default String.raw`{template}`\n"))
            self.assertNotIn("${", template)

    def test_capabilities_stream_and_pause(self):
        a = self.node("a")
        b = self.node("b")
        self.api("nodes/register", {"node_id": "b", "providers": ["claude"], "labels": ["vm"]}, b)
        self.api("tasks/submit", {"spec": "Research", "provider": "claude", "labels": ["vm"]})
        self.assertIsNone(self.api("nodes/a/claim", {}, a)["task"])
        self.api("control", {"action": "pause"})
        self.assertIsNone(self.api("nodes/b/claim", {}, b)["task"])
        self.api("control", {"action": "resume"})
        job = self.api("nodes/b/claim", {}, b)["task"]
        lid = job["lease_id"]
        self.rejected(409, "nodes/a/complete", {"status": "review", "lease_id": lid}, a)
        event = {"type": "thinking", "summary": "Checking files"}
        self.api("nodes/b/heartbeat", {"lease_ids": [lid], "streams": {lid: [event]}}, b)
        self.assertEqual([event], self.api("jobs/" + job["id"])["events"])

    def test_per_node_pause_and_resume(self):
        a, b = self.node("a"), self.node("b")
        self.assertFalse(self.api("nodes")["nodes"][0]["paused"])
        self.api("tasks/submit", {"tasks": [{"id": "one", "prompt": "one"}, {"id": "two", "prompt": "two"}]})
        first = self.api("nodes/a/claim", {}, a)
        self.assertEqual(first["task"]["id"], "one")
        self.api("nodes/a/pause", {})
        listed = {n["node_id"]: n for n in self.api("nodes")["nodes"]}
        self.assertTrue(listed["a"]["paused"])
        self.assertFalse(listed["b"]["paused"])
        state_nodes = {n["node_id"]: n for n in self.api("state")["nodes"]}
        self.assertTrue(state_nodes["a"]["paused"])
        self.assertFalse(state_nodes["b"]["paused"])
        self.assertTrue(self.api("nodes/a/heartbeat", {}, a)["paused"])
        self.assertFalse(self.api("nodes/b/heartbeat", {}, b)["paused"])
        self.assertIsNone(self.api("nodes/a/claim", {}, a)["task"])
        second = self.api("nodes/b/claim", {}, b)
        self.assertEqual(second["task"]["id"], "two")
        self.api("nodes/a/complete", {"lease_id": first["lease_id"], "status": "review"}, a)
        self.assertEqual(self.api("jobs/one")["status"], "review")
        self.api("nodes/a/resume", {})
        self.assertFalse(self.api("nodes/a/heartbeat", {}, a)["paused"])
        self.assertFalse({n["node_id"]: n["paused"] for n in self.api("nodes")["nodes"]}["a"])
        self.api("tasks/submit", {"id": "three", "prompt": "three"})
        self.assertEqual(self.api("nodes/a/claim", {}, a)["task"]["id"], "three")
        self.rejected(401, "nodes/a/pause", {}, "")
        self.rejected(401, "nodes/b/pause", {}, b)
        self.rejected(404, "nodes/missing/pause", {})
        self.rejected(404, "nodes/missing/resume", {})

    def test_delete_machine_after_revoke(self):
        token = self.node("gone")
        self.node("keep")
        self.rejected(409, "nodes/gone", method="DELETE")
        self.rejected(409, "nodes/gone/delete", {})
        self.assertIn("gone", {n["node_id"] for n in self.api("nodes")["nodes"]})
        self.api("nodes/gone/revoke", {})
        self.api("nodes/gone", method="DELETE")
        listed = {n["node_id"] for n in self.api("nodes")["nodes"]}
        self.assertNotIn("gone", listed)
        self.assertIn("keep", listed)
        state_nodes = {n["node_id"] for n in self.api("state")["nodes"]}
        self.assertNotIn("gone", state_nodes)
        self.assertIn("keep", state_nodes)
        self.rejected(404, "nodes/gone", method="DELETE")
        self.rejected(404, "nodes/missing/delete", {})
        other = self.node("alias")
        self.api("nodes/alias/revoke", {})
        self.api("nodes/alias/delete", {})
        self.assertNotIn("alias", {n["node_id"] for n in self.api("nodes")["nodes"]})
        with self.assertRaises(HTTPError) as caught:
            self.api("nodes/keep", method="DELETE", token="")
        self.assertEqual(401, caught.exception.code)
        self.rejected(401, "nodes/keep/delete", {}, token)

    def test_no_insecure_worker_transport(self):
        args = build_parser().parse_args(
            ["worker", "--control-plane", "http://example.org", "--token", "test"]
        )
        with self.assertRaises(ValueError):
            Worker(args)
