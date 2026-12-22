import io
import json
import os
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from agent_foreman.fleet import Fleet, Denied
from agent_foreman.health import evaluate_fleet_health, heartbeat
from agent_foreman.presets import ui_json
from agent_foreman.state_sync import save_checkpoint, latest_checkpoint
from agent_foreman.storage import Storage, validate_config
from agent_foreman.storage_policy import WORKER_STORAGE_RULES, classify_storage_target, check_worker_storage_policy

AZURE = dict(objects="azure_blob", account="example", container="backup", sas_token_env="SAS")
GCS = dict(objects="gcs", bucket="backup", project_id="example", credential_env="TOKEN")
S3 = dict(objects="s3", bucket="backup", region="auto", endpoint="https://store.example")


class ResilienceTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="admin-token"))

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
        self.assertEqual(meta["capabilities"]["db_backends"], ["durable_object", "d1", "hyperdrive"])
        self.assertEqual(meta["capabilities"]["object_backends"], ["local", "r2", "s3", "azure_blob", "gcs"])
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

    def test_late_heartbeat_fences_old_lease(self):
        token = self.node("a")
        self.api("tasks/submit", dict(id="late", prompt="work"))
        lease = self.api("nodes/a/claim", {}, token)
        with patch("agent_foreman.fleet.time.time", return_value=lease["lease_expires_at"] + 1):
            result = self.api("nodes/a/heartbeat", dict(lease_ids=[lease["lease_id"]]), token)
        self.assertEqual(result["lease_ids"], [])
        self.assertEqual(self.fleet.peek()["recoveries"][-1]["scopes"], ["default:late"])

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
        with patch("agent_foreman.fleet.time.time", return_value=10**10):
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
        self.assertIn("const presets=" + ui_json(), (root / "src/ui.ts").read_text())
        json.loads(re.sub(r"(?m)^\s*//.*$", "", (root / "wrangler.jsonc").read_text()))
