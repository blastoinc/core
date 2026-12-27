import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import RepoTestCase, agent
from test_ui import serve

from blasto_node.fleet import Fleet
from blasto_node import toolchains
from blasto_node.toolchains import ToolchainRegistry, discover_toolchains, matches, prefer_runtime_path
from blasto_node.ui import server
from blasto_node.workspaces import WorkspaceManager


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.manager = WorkspaceManager(self.root / "spaces")

    def test_lifecycle(self):
        m = self.manager
        w = m.create("one", "app", ttl_seconds=5)
        key = w.workspace_id
        self.assertEqual(m.get(key), w)
        self.assertEqual(m.list(worker_id="one", project_id="app", status="active"), [w])
        self.assertFalse(m.list(worker_id="two"))
        file = Path(w.path) / "text"
        file.write_text("original")
        m.snapshot(key)
        file.write_text("modified")
        m = WorkspaceManager(m.root)
        w = m.get(key)
        m.reset(key)
        self.assertEqual(file.read_text(), "original")
        m.archive(key)
        with self.assertRaises(ValueError):
            m.exec(key, ["pwd"])
        self.assertEqual(m.sweep(w.last_used_at + 5), [key])
        self.assertFalse(file.parent.exists())
        self.assertFalse(m.list())

    def test_confinement(self):
        m = self.manager
        w = m.create()
        (m.root / "escape").symlink_to(self.root)
        (Path(w.path) / "link").symlink_to(self.root)
        for path in ("../outside", "/tmp", "escape"):
            with self.assertRaises(ValueError):
                m.create(path=path)
        for path in ("..", "../outside", "/tmp", "link", "link/file"):
            for option in ("cwd", "target"):
                with self.assertRaises(ValueError):
                    m.exec(w.workspace_id, ["pwd"], **{option: path})
            with self.assertRaises(ValueError):
                m.exec(w.workspace_id, ["cat", path])

    def test_exec(self):
        m = self.manager
        w = m.create(env_allowlist=["OK_TOKEN"])
        with patch.dict(os.environ, API_SECRET="hidden", AWS_REGION="hidden", OK_TOKEN="visible"):
            result = m.exec(w.workspace_id, ["env"], env={"OPENAI_API_KEY": "hidden"})
        self.assertIn("OK_TOKEN=visible", result["stdout"])
        self.assertIn("PATH=", result["stdout"])
        self.assertNotIn("hidden", result["stdout"])
        result = m.exec(w.workspace_id, ["sh", "-c", "echo err >&2; exit 3"])
        self.assertEqual((result["exit_code"], result["stderr"]), (3, "err\n"))
        self.assertTrue(m.exec(w.workspace_id, ["sleep", "2"], timeout=0.03)["timed_out"])
        self.assertEqual(w.status, "active")

    def test_backends(self):
        m = self.manager
        w = m.create(backend="container", toolchains=["flutter"], sandbox={"cpu": 2, "memory": "2g"})
        with patch("blasto_node.workspaces.run") as run:
            m.exec(w.workspace_id, ["flutter", "--version"])
        args = run.call_args.args[0]
        self.assertEqual(args[:2], ["docker", "run"])
        self.assertIn(w.path + ":/workspace", args)
        self.assertIn("2g", args)
        self.assertIn("flutter", w.sandbox.image)
        m.dispatch = lambda spec, *args: spec["sandbox"]["network_mode"]
        w = m.create(backend="cloudflare_sandbox")
        self.assertEqual(m.exec(w.workspace_id, ["pwd"]), "none")

    def test_profiles(self):
        registry = ToolchainRegistry()
        self.assertEqual(set(registry.profiles), {"flutter", "python", "node", "go", "rust", "docker"})
        registry.register(dict(registry.profiles["python"], id="custom"))
        result = discover_toolchains(2, profiles=registry)
        self.assertIn("custom", result["toolchains"])
        self.assertTrue(result["toolchain_versions"]["python"])
        self.assertEqual(result["workspace_slots"], 2)
        self.assertTrue(matches(result, ["python"]))
        self.assertFalse(matches(dict(result, active_workspaces=2), ["python"]))
        self.assertIn("flutter", registry.fallback_image(["flutter"]))
        self.assertIsNone(registry.fallback_image(["flutter", "node"]))

    @unittest.skipIf(os.name == "nt", "the stand-ins for Node.js are shell scripts")
    def test_prefer_runtime_path_puts_node22_first(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(root, ignore_errors=True))
        older = root / "node18"
        newer = root / "node22"
        for directory, version in ((older, "v18.20.0"), (newer, "v22.14.0")):
            directory.mkdir()
            node = directory / "node"
            node.write_text("#!/bin/sh\necho " + version + "\n")
            node.chmod(0o755)
        toolchains._PATH_CACHE.clear()
        with patch.object(toolchains, "_candidate_node_dirs", return_value=[str(older), str(newer)]):
            preferred = prefer_runtime_path(os.pathsep.join([str(older), str(newer)]))
        self.assertEqual(str(newer), preferred.split(os.pathsep)[0])
        self.assertIn(str(older), preferred.split(os.pathsep))

    def test_advertisement_and_claim(self):
        fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="owner-token"))

        def api(path, data=None, token="owner-token"):
            return fleet.handle("GET" if data is None else "POST", "/api/" + path, data or {},
                                "Bearer " + token, "http://localhost")

        token = api("nodes/tokens", {})["token"]
        api("nodes/register", dict(node_id="one", providers=["codex"], toolchains=["node"]), token)
        api("tasks/submit", dict(prompt="build", required_toolchains=["flutter"]))
        self.assertIsNone(api("nodes/one/claim", {}, token)["task"])
        self.assertIn("flutter", api("toolchains?required=flutter")["fallback_image"])
        api("nodes/one/heartbeat", dict(toolchains=["flutter"], toolchain_versions={"flutter": "3"},
                                       workspace_slots=2, active_workspaces=1), token)
        [worker] = api("toolchains?required=flutter")["matches"]
        self.assertEqual(worker["toolchain_versions"]["flutter"], "3")
        self.assertEqual(api("nodes/one/claim", {}, token)["task"]["prompt"], "build")


class WorkspaceApiTests(RepoTestCase):
    def test_endpoints(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        url = serve(self, server(self.runner({"a": agent("pass")}), port=0))

        def api(path, data=None, method=None):
            req = Request(url + "/api/" + path, None if data is None else json.dumps(data).encode(),
                          {"Authorization": "Bearer offline-test", "Content-Type": "application/json"}, method=method)
            with urlopen(req, timeout=5) as response:
                return json.load(response)

        w = api("workspaces", {"worker_id": "one"})
        path = "workspaces/" + w["workspace_id"]
        self.assertEqual(api("workspaces?worker_id=one")["workspaces"], [w])
        self.assertEqual(api(path), w)
        printed = api(path + "/exec", {"command": ["pwd"]})["stdout"].strip()
        self.assertEqual(Path(printed).name if os.name == "nt" else printed,
                         Path(w["path"]).name if os.name == "nt" else w["path"])
        self.assertEqual(api(path + "/reset", {})["status"], "active")
        self.assertTrue(api(path, method="DELETE")["ok"])
        with self.assertRaises(HTTPError) as error:
            api(path)
        self.assertEqual(error.exception.code, 404)
        self.assertIn("flutter", api("toolchains?required=flutter")["fallback_image"])
