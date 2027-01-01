import io
import json
import os
import re
import sqlite3
import tempfile
import time
import traceback
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from blasto_node.fleet import Fleet, Denied
from blasto_node.health import evaluate_fleet_health, heartbeat
from blasto_node.presets import ui_json
from blasto_node.state_sync import earlier_scope, latest_checkpoint, save_checkpoint
from blasto_node.storage import Storage, helper_query, validate_config
from blasto_node.storage_policy import WORKER_STORAGE_RULES, classify_storage_target, check_worker_storage_policy

AZURE = dict(objects="azure_blob", account="example", container="backup", sas_token_env="SAS")
GCS = dict(objects="gcs", bucket="backup", project_id="example", credential_env="TOKEN")
S3 = dict(objects="s3", bucket="backup", region="auto", endpoint="https://store.example")

DEGRADED = dict(ram_pressure_pct=90)


class ResilienceTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin-token"))

    def api(self, path, body=None, token="admin-token", method=None):
        return self.fleet.handle(method or ("GET" if body is None else "POST"), "/api/" + path,
                                 body or {}, "Bearer " + token, "https://example.test")

    def node(self, name, labels=None):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id=name, providers=["codex"], labels=labels or []), token)
        return token

    def test_contract(self):
        meta = self.api("capabilities", token="")
        self.assertEqual(meta["service"], "core")
        # Only discovery reports this one, because it depends on the address people use.
        self.assertIs(meta["capabilities"].pop("setup_code_required"), True)
        self.assertEqual(meta["capabilities"]["db_backends"], ["durable_object", "d1", "hyperdrive"])
        self.assertEqual(meta["capabilities"]["object_backends"], ["local", "r2", "s3", "azure_blob", "gcs", "node"])
        for response in [self.api("storage/config"), self.api("storage/config", {"objects": "local"}, method="PUT"),
                         self.api("storage/test", {}), self.api("storage/policy"), self.api("health/fleet"),
                         self.api("state/checkpoints", dict(scope_id="s", session={"id": 4})),
                         self.api("state/checkpoints/s/latest")]:
            self.assertEqual(response | meta, response)
        self.assertEqual(self.api("state/checkpoints/s/latest")["session"], {"id": 4})
        self.assertEqual(self.api("state/checkpoints/absent/latest")[0], 404)
        self.assertIn("jobs", self.api("state"))
        with self.assertRaises(Denied):
            self.api("storage/config", token="invalid")
        self.assertFalse(list((self.root / "objects").iterdir()))

    def test_reassign_and_resume(self):
        a = self.node("a", ["gpu"])
        b = self.node("b")
        c = self.node("c", ["gpu"])
        self.api("tasks/submit", dict(id="test", prompt="work", labels=["gpu"]))
        lease = self.api("nodes/a/claim", {}, a)
        data = dict(scope_id="default:test", lease_id=lease["lease_id"], diff="+edit", session={"id": 7})
        self.api("state/checkpoints", data, a)
        with self.assertRaises(Denied):
            self.api("state/checkpoints/default:test/latest", token=b)
        hb = self.api("nodes/a/heartbeat", dict(disk_free_pct=7, lease_ids=[lease["lease_id"]]), a)
        self.assertFalse(hb["lease_ids"])
        self.assertEqual(self.api("health/fleet")["events"][0]["scopes"], ["default:test"])
        self.assertIsNone(self.api("nodes/b/claim", {}, b)["task"])
        task = self.api("nodes/c/claim", {}, c)["task"]
        self.assertEqual(task["checkpoint_scope"], "default:test")
        self.assertEqual(self.api("state/checkpoints/default:test/latest", token=c)["diff"], "+edit")
        with self.assertRaises(Denied):
            self.api("state/checkpoints", data, a)
        self.assertEqual(self.api("workers/c/recover", {})["events"][-1]["reason"], "manual")

    def test_a_follow_up_gets_the_work_of_a_failed_task(self):
        a = self.node("a")

        def run(id, status, **fields):
            self.api("tasks/submit", dict(id=id, prompt="work", **fields))
            claim = self.api("nodes/a/claim", {}, a)
            lease = claim["lease_id"]
            saved = dict(scope_id="default:" + id, lease_id=lease, diff="+" + id)
            return claim["task"], lambda: (self.api("state/checkpoints", saved, a),
                                           self.api("nodes/a/complete", dict(lease_id=lease, status=status), a))

        first, end = run("first", "blocked")
        self.assertNotIn("checkpoint_scope", first)
        end()
        with self.assertRaises(Denied):
            self.api("state/checkpoints/default:first/latest", token=a)
        task, end = run("second", "review", continue_from="first")
        self.assertEqual(task["checkpoint_scope"], "default:first")
        self.assertEqual(self.api("state/checkpoints/default:first/latest", token=a)["diff"], "+first")
        with self.assertRaises(Denied):  # it can read the earlier work but never replace it
            self.api("state/checkpoints", dict(scope_id="default:first", lease_id=task["lease_id"], diff="x"), a)
        end()
        # Finished work, another bot's work and unknown tasks hand nothing over.
        for id, fields in (("third", dict(continue_from="second")), ("fourth", dict(continue_from="absent"))):
            with self.subTest(id=id):
                task, end = run(id, "review", **fields)
                self.assertNotIn("checkpoint_scope", task)
                end()
        queue = {"first": dict(task_id="first", status="blocked", owner_user_id="sam")}
        for fields, scope in ((dict(owner_user_id="sam"), "default:first"), (dict(owner_user_id="kim"), None), ({}, None),
                              (dict(owner_user_id="sam", bot_id="helper"), None)):
            self.assertEqual(earlier_scope(queue, dict(fields, continue_from="first")), scope)
        for value in ("a/b", 7, ""):
            with self.assertRaises(ValueError):
                self.api("tasks/submit", dict(prompt="x", continue_from=value))

    def test_scheduler_releases_stale_running_jobs(self):
        token = self.node("a")
        self.api("tasks/submit", dict(id="stale", prompt="work"))
        lease = self.api("nodes/a/claim", {}, token)
        self.assertEqual("running", self.api("jobs/stale")["status"])
        with patch("blasto_node.fleet.time.time", return_value=lease["lease_expires_at"] + 1):
            self.fleet.expire_stale_leases()
        state = self.fleet.peek()
        job = (state.get("queues") or {}).get("default", state.get("jobs", {}))["stale"]
        self.assertEqual("waiting", job["status"])
        self.assertNotIn("lease_id", job)

    def test_late_heartbeat_fences_old_lease(self):
        token = self.node("a")
        self.api("tasks/submit", dict(id="late", prompt="work"))
        lease = self.api("nodes/a/claim", {}, token)
        with patch("blasto_node.fleet.time.time", return_value=lease["lease_expires_at"] + 1):
            result = self.api("nodes/a/heartbeat", dict(lease_ids=[lease["lease_id"]]), token)
        self.assertEqual(result["lease_ids"], [])
        self.assertEqual(self.fleet.peek()["recoveries"][-1]["scopes"], ["default:late"])

    def worker(self, name, health=None, user="", versions=None, **fields):
        """Register a worker, report its health and return its claim, which gives a task ID or None."""
        token = self.fleet.handle("POST", "/api/nodes/tokens", {}, "Bearer admin-token", "https://example.test",
                                  user_id=user)["token"]
        self.api("nodes/register", dict(node_id=name, providers=["codex"], **fields), token)
        report = {"installed_versions": versions} if versions else {}
        self.api(f"nodes/{name}/heartbeat", dict(report, health=health or {}), token)

        def claim():
            task = self.api(f"nodes/{name}/claim", {}, token)["task"]
            return task and task["id"]

        return claim

    def update(self):
        """Start updating the workers that reported version 1."""
        self.api("updates/policy", {"manifest": {"stable": {"node": "2"}}}, method="PUT")
        self.api("updates/rollout", {"worker_ids": ["updating"]})
        self.assertEqual(self.api("updates/status")["active_rollouts"], ["updating"])

    def submit(self, *names, **fields):
        for name in names:
            self.api("tasks/submit", dict(id=name, prompt="work", **fields))

    def test_a_lone_degraded_worker_claims(self):
        for health in (DEGRADED, dict(disk_free_pct=9), dict(failure_streak=1), "degraded"):
            with self.subTest(health), tempfile.TemporaryDirectory() as root:
                self.fleet = Fleet(root)
                claim = self.worker("a", health)
                self.submit("t", "more")
                self.assertEqual(self.api("health/fleet")["workers"][0]["health"], "degraded")
                self.assertEqual(claim(), "t")
                self.assertIsNone(claim())  # the concurrency limit still applies

    def test_healthy_workers_come_before_degraded_ones(self):
        weak, strong = self.worker("a", DEGRADED), self.worker("b")
        self.submit("one", "two")
        self.assertIsNone(weak())
        self.assertEqual(strong(), "one")
        self.assertEqual(weak(), "two")  # the healthy worker is full

    def test_degraded_worker_takes_over_after_the_deferral_window(self):
        weak, _ = self.worker("a", DEGRADED), self.worker("b")
        self.submit("t")
        now = time.time()
        for wait, expected in ((0, None), (29, None), (31, "t")):
            with patch("blasto_node.fleet.time.time", return_value=now + wait):
                self.assertEqual(weak(), expected)
        [job] = self.api("state")["jobs"]
        self.assertNotIn("deferred_at", job)

    def test_degraded_worker_skips_healthy_ones_that_cannot_take_the_job(self):
        weak = self.worker("a", DEGRADED, labels=["gpu"])
        self.worker("label")
        self.worker("tenant", user="alice", labels=["gpu"])
        self.worker("recovering", "recovering", labels=["gpu"])
        self.worker("updating", labels=["gpu"], versions={"node": "1"})
        self.update()
        token = self.api("nodes/tokens", {"role": "model_server"})["token"]
        self.api("nodes/register", dict(node_id="models", role="model_server", endpoint_url="https://gpu.test",
                                        backend="ollama", models=["coder"]), token)
        self.submit("t", labels=["gpu"])
        self.assertEqual(weak(), "t")

    def test_a_degraded_preferred_worker_does_not_hold_up_a_healthy_one(self):
        weak, strong = self.worker("a", DEGRADED), self.worker("b")
        self.submit("t", preferred_worker_id="a")
        self.assertIsNone(weak())
        self.assertEqual(strong(), "t")
        self.submit("next", preferred_worker_id="a")
        self.assertEqual(weak(), "next")

    def submit_bot(self, name, **fields):
        """Submit a job as a bot, which needs a lease for that job."""
        bot = dict(bot_id="b", task_id=name, store_id="s", org_id="o")
        lease = self.api("trust/leases", dict(bot, scopes=["jobs:submit"]))["lease_token"]
        self.api("tasks/submit", dict(bot, lease_token=lease, id=name, prompt="work", **fields))

    def stamped(self, body, project="default"):
        self.api("tasks/submit?project=" + project, body)
        return {job["id"]: job["repo"] for job in self.api("state?project=" + project)["jobs"]}

    def test_only_jobs_that_need_the_code_get_the_primary_repo(self):
        self.api("projects/default", dict(name="Default", repos=["org/api", "org/web"], primary_repo="org/api"), method="PUT")
        code = {"code": {}, "asks": dict(prompt="Why does the parser crash? Fix it"), "ui": dict(work_type="ui_ux"),
                "review": dict(work_type="review_analysis")}
        other = {"research": dict(kind="research"), "plan": dict(kind="plan"), "chat": dict(work_type="chat"),
                 "voice": dict(work_type="voice")}
        tasks = [dict(dict(id=name, prompt="work"), **fields) for name, fields in (code | other).items()]
        self.assertEqual(self.stamped({"tasks": tasks}), dict.fromkeys(code, "org/api") | dict.fromkeys(other))
        # A repo beside the tasks is their default. A repo on a task is a choice.
        tasks = [dict(id="b-code", prompt="work"), dict(id="b-chat", prompt="work", work_type="chat"),
                 dict(id="b-own", prompt="work", work_type="chat", repo="org/web")]
        repos = self.stamped({"tasks": tasks, "repo": "org/web"})
        self.assertEqual([repos[task["id"]] for task in tasks], ["org/web", None, "org/web"])
        # The single form has no batch, so its repo is a choice too.
        self.assertEqual(self.stamped(dict(id="s-code", prompt="work"))["s-code"], "org/api")
        self.assertEqual(self.stamped(dict(id="s-own", prompt="work", work_type="chat", repo="org/web"))["s-own"], "org/web")
        with self.assertRaises(ValueError):
            self.submit("outside", work_type="chat", repo="other/repo")
        self.submit_bot("bot")
        self.submit_bot("bot-own", repo="org/web")
        repos = {job["id"]: job["repo"] for job in self.api("state")["jobs"]}
        self.assertEqual((repos["bot"], repos["bot-own"]), (None, "org/web"))

    def test_a_bot_job_runs_on_any_worker_in_a_project_with_a_repo(self):
        self.api("projects/default", dict(name="Default", repos=["org/api"], primary_repo="org/api"), method="PUT")
        self.submit_bot("one")
        self.submit_bot("two")
        self.assertEqual(self.worker("free", repo=None)(), "one")
        self.assertEqual(self.worker("bound", repo="org/web")(), "two")

    def test_a_worker_without_a_repo_claims_repo_jobs(self):
        free, other = self.worker("free", repo=None), self.worker("other", repo="org/web")
        self.submit("t", repo="org/api")
        self.assertIsNone(other())
        self.assertEqual(free(), "t")

    def test_a_worker_in_the_repo_comes_before_one_without(self):
        free, exact = self.worker("a", repo=None), self.worker("b", repo="org/api")
        self.submit("one", "two", repo="org/api")
        self.submit("any")
        self.assertEqual(free(), "any")  # nothing to wait for
        self.assertEqual(exact(), "one")
        free = self.worker("c", repo=None)
        self.assertEqual(free(), "two")  # the exact match is full

    def test_a_worker_without_a_repo_takes_over_after_the_deferral_window(self):
        free, _ = self.worker("a", repo=None), self.worker("b", repo="org/api")
        self.submit("t", repo="org/api")
        now = time.time()
        for wait, expected in ((0, None), (29, None), (31, "t")):
            with patch("blasto_node.fleet.time.time", return_value=now + wait):
                self.assertEqual(free(), expected)

    def test_health_comes_before_the_repo(self):
        weak, free = self.worker("a", DEGRADED, repo="org/api"), self.worker("b", repo=None)
        self.submit("one", "two", repo="org/api")
        self.assertIsNone(weak())
        self.assertEqual(free(), "one")
        worst = self.worker("c", DEGRADED, repo=None)
        self.assertIsNone(worst())  # among degraded workers the exact match is first
        self.assertEqual(weak(), "two")

    def test_the_repo_comes_before_a_preferred_worker(self):
        free, exact = self.worker("a", repo=None), self.worker("b", repo="org/api")
        self.submit("t", repo="org/api", preferred_worker_id="a")
        self.assertIsNone(free())
        self.assertEqual(exact(), "t")

    def test_other_workers_get_nothing(self):
        self.submit("t")
        for number, health in enumerate((dict(ram_pressure_pct=95), "unhealthy", "offline", "recovering",
                                         dict(DEGRADED, status="recovering"))):
            with self.subTest(health):
                self.assertIsNone(self.worker(f"n{number}", health)())
        draining = self.worker("updating", DEGRADED, versions={"node": "1"})
        self.update()
        self.assertIsNone(draining())
        weak = self.worker("weak", DEGRADED)
        (self.root / "STOP").touch()
        self.assertIsNone(weak())
        (self.root / "STOP").unlink()
        self.assertEqual(weak(), "t")

    def test_rejected_config_and_upload_keep_previous_values(self):
        self.api("storage/config", {"prefix": "original"}, method="PUT")
        self.api("state/checkpoints", dict(scope_id="a", context_summary="original"))
        with patch.object(Storage, "object", side_effect=ValueError("unavailable")):
            with self.assertRaises(ValueError):
                self.api("storage/config", {"prefix": "new"}, method="PUT")
            with self.assertRaises(ValueError):
                self.api("state/checkpoints", dict(scope_id="a", diff="edit"))
        self.assertEqual(self.api("storage/config")["config"]["prefix"], "original")
        self.assertEqual(self.api("state/checkpoints/a/latest")["context_summary"], "original")

    def test_timeout(self):
        self.node("a")
        with patch("blasto_node.fleet.time.time", return_value=10**10):
            result = self.api("health/fleet")
            self.assertEqual(result["workers"][0]["health"], "offline")
            self.assertEqual(result["events"][0]["reason"], "offline")

    def test_health(self):
        for data, expected in [({}, "healthy"), (dict(health="recovering"), "recovering"),
                               (dict(disk_free_pct=9), "degraded"), (dict(ram_pressure_pct=95), "unhealthy"),
                               (dict(failure_streak=3), "unhealthy")]:
            node = {}
            heartbeat(node, data, 10)
            self.assertEqual(evaluate_fleet_health({"a": node}, 10)["a"], expected)
            self.assertEqual(evaluate_fleet_health({"a": node}, 130)["a"], "offline")
        # Older Blasto Node apps on macOS count reclaimable cache as used memory.
        mac = {"capabilities": {"os": "darwin"}, "drained": True}
        heartbeat(mac, dict(ram_pressure_pct=98.7), 10)
        self.assertFalse(mac["drained"])
        self.assertEqual(evaluate_fleet_health({"a": mac}, 10)["a"], "degraded")
        with self.assertRaises(ValueError):
            heartbeat({}, dict(disk_free_pct=-1), 10)

    def test_policy(self):
        for kind in WORKER_STORAGE_RULES["durable"]:
            self.assertFalse(check_worker_storage_policy(kind)["allowed"])
        for kind in WORKER_STORAGE_RULES["ephemeral"]:
            self.assertEqual(classify_storage_target(kind, 65537), "durable")
            self.assertTrue(check_worker_storage_policy(kind, 65536, 8)["allowed"])
            self.assertTrue(check_worker_storage_policy(kind, disk_free_pct=14)["warn"])
            self.assertFalse(check_worker_storage_policy(kind, disk_free_pct=15)["warn"])
            self.assertTrue(check_worker_storage_policy(kind, disk_free_pct=7)["cleanup"])
            self.assertTrue(check_worker_storage_policy(kind, age_seconds=86400)["evict"])

    def test_validation(self):
        self.assertEqual(validate_config(AZURE)["endpoint"], "https://example.blob.core.windows.net")
        self.assertEqual(validate_config(GCS)["endpoint"], "https://storage.googleapis.com")
        for bad in [dict(database="x"), dict(objects="x"), dict(objects="s3"), dict(objects="r2"),
                    AZURE | dict(container="a--b"), AZURE | dict(sas_token_env="sig=secret"),
                    GCS | dict(project_id=""), GCS | dict(hmac_access_key_env="X"),
                    S3 | dict(prefix="../"), S3 | dict(endpoint="https://a:b@host"), dict(secret="x")]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_config(bad)

    def test_sql_checkpoint(self):
        for database in ["durable_object", "d1", "hyperdrive"]:
            db = sqlite3.connect(":memory:")
            self.addCleanup(db.close)
            db.row_factory = sqlite3.Row
            state = dict(storage=dict(database=database))
            with patch.object(Storage, "query", side_effect=lambda sql, params=(): db.execute(sql, params).fetchall()):
                Storage(self.root, state["storage"]).test()
                for size in [1, 70000]:
                    save_checkpoint(state, self.root, dict(scope_id="a", context_summary="x"*size), 1)
                    loaded = latest_checkpoint(state, self.root, "a")
                    self.assertEqual(loaded["context_summary"], "x"*size)
                    self.assertEqual("object_key" in loaded, size > 65536)
        mysql = Storage(self.root, dict(database="hyperdrive", dialect="mysql"))
        with patch.object(mysql, "query") as sql:
            mysql.save("health", "fleet", {})
            self.assertIn("ON DUPLICATE KEY", sql.call_args.args[0])

    def test_s3_compatible(self):
        boto = MagicMock()
        client = boto.client.return_value
        client.get_object.return_value = dict(Body=MagicMock(read=lambda: b"ok"))
        with patch.dict("sys.modules", {"boto3": boto, "botocore.config": MagicMock()}), patch.dict(
                os.environ, S3_ENDPOINT=S3["endpoint"], S3_ACCESS_KEY_ID="id", S3_SECRET_ACCESS_KEY="secret"):
            for cfg in [S3, S3 | dict(objects="r2"), GCS | dict(hmac_access_key_env="S3_ACCESS_KEY_ID",
                                                                    hmac_secret_env="S3_SECRET_ACCESS_KEY")]:
                client.reset_mock()
                Storage(self.root, cfg | dict(prefix="test")).test()
                self.assertEqual([x[0] for x in client.method_calls], ["put_object", "head_object", "get_object", "delete_object"])
                self.assertTrue(client.put_object.call_args.kwargs["Key"].startswith("test/"))

    def test_native_helper(self):
        files, calls = {}, []

        def run(argv, *, env, **_):
            _, service, op, place, key, path = argv
            calls.append((service, op, place, env))
            if op == "put":
                files[key] = Path(path).read_bytes()
            elif op == "get":
                Path(path).write_bytes(files[key])
            elif op == "delete":
                del files[key]
            elif op.startswith("link-"):
                return MagicMock(returncode=0, stdout="failed\n")
            return MagicMock(returncode=0, stdout="ok\n" if op != "head" or key in files else "missing\n")

        bearer = GCS | dict(endpoint="https://storage.googleapis.com")
        with patch("blasto_node.storage.resolve", return_value=["blasto-storage"]) as found, \
                patch("subprocess.run", side_effect=run), patch.dict(
                os.environ, S3_ENDPOINT=S3["endpoint"], S3_ACCESS_KEY_ID="id", S3_SECRET_ACCESS_KEY="secret", TOKEN="abc",
                CORE_SECRET_KEY="private"):
            for cfg in (S3, S3 | dict(objects="r2"), bearer):
                calls.clear()
                Storage(self.root, cfg).test()
                self.assertEqual([call[1] for call in calls], ["put", "head", "get", "delete"])
                self.assertNotIn("CORE_SECRET_KEY", calls[0][3])
            self.assertEqual(calls[0][2], "https://storage.googleapis.com/backup")
            self.assertEqual(calls[0][3]["STORAGE_TOKEN"], "abc")
            with self.assertRaisesRegex(ValueError, "object store unavailable"):
                Storage(self.root, S3).object("none", method="HEAD")
            # BLASTO_NATIVE_STORAGE=0 and a helper that cannot sign a link use the Python packages.
            boto = MagicMock()
            with patch.dict("sys.modules", {"boto3": boto, "botocore.config": MagicMock()}):
                calls.clear()
                Storage(self.root, S3).object("large", bytes(16 * 1024 * 1024 + 1))
                found.reset_mock()
                with patch.dict(os.environ, BLASTO_NATIVE_STORAGE="0"):
                    Storage(self.root, S3).object("small", b"ok")
                found.assert_not_called()
            self.assertEqual([call[1] for call in calls], ["link-put"])
            client = boto.client.return_value
            self.assertEqual(client.put_object.call_count, 2)
            # Python reads a file that is too large for the helper, but never repeats a failed write.
            client.get_object.return_value = dict(Body=MagicMock(read=lambda: b"large"))
            failed = MagicMock(returncode=1, stdout="")
            with patch.dict("sys.modules", {"boto3": boto, "botocore.config": MagicMock()}), \
                    patch("subprocess.run", return_value=failed), \
                    patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(b"large")) as send:
                for cfg in (S3, bearer):
                    self.assertEqual(Storage(self.root, cfg).object("large"), b"large")
                    for call in (dict(body=b"ok"), dict(method="DELETE")):
                        with self.assertRaisesRegex(ValueError, "object store unavailable"):
                            Storage(self.root, cfg).object("small", **call)
                send.assert_called_once()
                self.assertEqual(client.put_object.call_count, 2)
                client.delete_object.assert_not_called()

    def test_large_files_use_a_signed_link(self):
        large, sent, calls = bytes(16 * 1024 * 1024 + 1), [], []

        def run(argv, **_):
            calls.append(argv[2])
            if argv[2].startswith("link-"):
                Path(argv[5]).write_text("https://storage.example.com/backup/large?signature=private")
                return MagicMock(returncode=0, stdout="ok\n")
            return MagicMock(returncode=0, stdout="failed\n")

        def send(request, timeout):
            sent.append((request.method, request.full_url, request.data and request.data.read(), dict(request.header_items())))
            return io.BytesIO(large)

        with patch("blasto_node.storage.resolve", return_value=["blasto-storage"]), patch("subprocess.run", side_effect=run), \
                patch.dict("sys.modules", {"boto3": None}), \
                patch.dict(os.environ, S3_ENDPOINT=S3["endpoint"], S3_ACCESS_KEY_ID="id", S3_SECRET_ACCESS_KEY="secret"):
            storage = Storage(self.root, S3)
            with patch("urllib.request.urlopen", side_effect=send):
                storage.object("large", large)
                self.assertEqual(storage.object("large"), large)
            self.assertEqual(calls, ["link-put", "get", "link-get"])
            self.assertEqual([(method, body) for method, _, body, _ in sent], [("PUT", large), ("GET", None)])
            self.assertEqual(sent[0][3]["Content-length"], str(len(large)))
            # A failed write is never repeated, and no error shows the link.
            with patch("urllib.request.urlopen", side_effect=OSError("https://storage.example.com/?signature=private")) as failed:
                with self.assertRaisesRegex(ValueError, "object store unavailable") as caught:
                    storage.object("large", large)
                failed.assert_called_once()
                self.assertNotIn("private", "".join(traceback.format_exception(caught.exception)))

    def test_native_mysql(self):
        seen = []

        def run(argv, *, env, **_):
            seen.append((argv[2], argv[3], env["MYSQL_URL"], json.loads(Path(argv[5]).read_text())))
            Path(argv[5]).write_text('[{"data":"1"}]')
            return MagicMock(returncode=0, stdout="ok\n")

        url = "mysql://core:secret@mysql:3306/core"
        with patch("blasto_node.storage.resolve", return_value=["blasto-storage"]), patch("subprocess.run", side_effect=run) as send:
            self.assertEqual(helper_query(url, "SELECT ?", ("a",)), [{"data": "1"}])
            self.assertEqual(helper_query(url, "INSERT ?", ("a",)), [])
            self.assertEqual(seen, [("query", "SELECT ?", url + "?ssl-mode=DISABLED", ["a"]),
                                    ("execute", "INSERT ?", url + "?ssl-mode=DISABLED", ["a"])])
            # Python keeps these: an address with options, a long value and any other driver.
            for address, value in ((url + "?ssl_ca=/etc/ssl/cert.pem", "a"), (url, "a" * 1024 * 1024),
                                   (url.replace("mysql:", "mysql+pymysql:"), "a")):
                self.assertIsNone(helper_query(address, "SELECT ?", (value,)))
            self.assertEqual(send.call_count, 2)
            send.side_effect = lambda *a, **kw: MagicMock(returncode=1, stdout="")
            self.assertIsNone(helper_query(url, "SELECT ?", ("a",)))
            # A write may have arrived, so nothing repeats it.
            with self.assertRaises(ValueError):
                helper_query(url, "INSERT ?", ("a",))

    def test_cloud_objects(self):
        sdk = MagicMock()
        blob = sdk.BlobClient.return_value.__enter__.return_value
        blob.download_blob.return_value.readall.return_value = b"ok"
        with patch.dict("sys.modules", {"azure.storage.blob": sdk}), patch.dict(os.environ, SAS="sig=test", TOKEN="abc"):
            Storage(self.root, AZURE).test()
            self.assertEqual([x[0] for x in blob.method_calls], ["upload_blob", "exists", "download_blob", "delete_blob"])
            with patch("urllib.request.urlopen", side_effect=lambda *a, **kw: io.BytesIO(b"ok")) as send:
                Storage(self.root, GCS).test()
                self.assertEqual([c.args[0].method for c in send.call_args_list], ["PUT", "HEAD", "GET", "DELETE"])
                self.assertEqual(send.call_args.args[0].headers["Authorization"], "Bearer abc")

    def test_dashboard(self):
        root = Path(__file__).resolve().parents[1] / "cloudflare"
        self.assertIn("const presets=" + ui_json(), (root.parent / "blasto_node/dashboard.js").read_text(encoding="utf8"))
        json.loads(re.sub(r"(?m)^\s*//.*$", "", (root / "wrangler.jsonc").read_text()))
