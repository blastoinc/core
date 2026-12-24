"""Fleet integration with real task leases and offline model backends."""

import io
import json
import os
import secrets
import time
from unittest.mock import patch

from test_runner import RepoTestCase

from blasto_node.cli import build_parser
from blasto_node.fleet import Conflict, Denied, Fleet, ModelServer, Worker
from blasto_node.model_servers import probe_backend

PLANE = "https://core.example.org"
SERVER = dict(role="model_server", endpoint_url="http://backend:11434", backend="ollama",
              models=["coder"], labels=["gpu"], max_concurrency=2, active_requests=1)


def response(data):
    return io.BytesIO(json.dumps(data).encode())


class ModelServerTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin", FOREMAN_PROVIDERS="",
                                     CLOUDFLARE_ACCOUNT_ID="", CLOUDFLARE_API_TOKEN=""))
        self.fleet = Fleet(self.tmp / "state")

    def api(self, path, data=None, token="admin", method=None):
        return self.fleet.handle(method or ("GET" if data is None else "POST"),
                                 "/api/" + path, data or {}, "Bearer " + token, PLANE)

    def register(self, name, **fields):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id=name, **fields), token)
        return token

    def test_roles_heartbeat_and_revoke(self):
        token = self.api("nodes/tokens", {"role": "model_server"})["token"]
        worker = dict(node_id="gpu", providers=["codex"])
        with self.assertRaises(Denied):
            self.api("nodes/register", worker, token)
        self.api("nodes/register", worker | SERVER, token)
        for path, data in [("config", None), ("nodes/github-token", None), ("nodes/gpu/complete", {}),
                           ("nodes/register", worker), ("nodes/model-route", {"model": "coder"})]:
            with self.subTest(path=path), self.assertRaises(Denied):
                self.api(path, data, token)
        self.api("tasks/submit", {"tasks": [dict(id=k, kind=k, prompt="Do work")
                                             for k in ("code", "research", "plan")]})
        other = self.register("cpu", providers=["codex"], max_concurrency=3)
        for kind in ("code", "research", "plan"):
            self.assertIsNone(self.api("nodes/gpu/claim", {}, token)["task"])
            self.assertEqual(self.api("nodes/cpu/claim", {}, other)["task"]["kind"], kind)
        self.api("nodes/gpu/heartbeat", dict(models=["new"], active_requests=0), token)
        server, cpu = self.api("nodes")["nodes"]
        self.assertEqual(cpu["role"], "worker")
        self.assertEqual(server["providers"], [])
        self.assertEqual((server["models"], server["active_requests"], server["status"]), (["new"], 0, "online"))
        self.assertNotIn(token, json.dumps(self.api("state")))
        self.api("nodes/gpu/revoke", {})
        self.assertEqual(self.api("nodes")["nodes"][0]["status"], "offline")
        with self.assertRaises(Denied):
            self.api("nodes/gpu/heartbeat", {}, token)

    def test_validation_and_external_nodes(self):
        for change in (dict(role="other"), dict(backend="other"), dict(models=["/private/file"]),
                       dict(active_requests=-1), dict(max_concurrency=True), dict(models="coder"),
                       dict(endpoint_url="https://user:pass@example.org"), dict(endpoint_url="https://x/?key=y")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.register("bad", **(SERVER | change))
        external = dict(SERVER, node_id="remote")
        self.api("nodes/model-server", external)
        with self.assertRaises(Conflict):
            self.api("nodes/model-server", external)
        self.register("local", **SERVER)
        with patch("blasto_node.fleet.time.time", return_value=time.time() + 300):
            remote, local = self.api("nodes")["nodes"]
            self.assertEqual((remote["status"], local["status"]), ("online", "offline"))
        self.api("nodes/remote/revoke", {})
        self.assertEqual(self.api("nodes")["nodes"][0]["status"], "offline")

    @patch("urllib.request.urlopen")
    def test_probe_and_cli(self, read):
        for backend in ("llamacpp", "vllm", "openai_compatible"):
            read.return_value = response({"data": [{"id": "coder"}], "active_requests": 2})
            self.assertEqual(probe_backend("http://backend/v1/", backend), dict(models=["coder"], active_requests=2))
            self.assertEqual(read.call_args.args[0], "http://backend/v1/models")
        token = self.api("nodes/tokens", {"role": "model_server"})["token"]
        args = build_parser().parse_args([
            "model-server", "--node-id", "local", "--control-plane", PLANE, "--token", token,
            "--endpoint-url", "https://gpu.example.org", "--probe-url", "http://localhost:11434",
            "--backend", "ollama", "--labels", "gpu,west", "--max-concurrency", "3",
        ])
        node = ModelServer(args)
        node.api = lambda path, data: self.api(path, data, token)
        read.side_effect = [response({"models": [{"name": "a"}]}), OSError(),
                            response({"models": [{"model": "b"}], "active_requests": 1})]
        for models, status in [(["a"], "online"), ([], "offline"), (["b"], "online")]:
            self.assertEqual(node.tick(), self.fleet.ttl)
            self.assertEqual(read.call_args.args[0], "http://localhost:11434/api/tags")
            [server] = self.api("nodes")["nodes"]
            self.assertEqual((server["models"], server["status"]), (models, status))
        self.assertEqual(server["active_requests"], 1)
        self.assertEqual(server["labels"], ["gpu", "west"])
        self.assertEqual(server["endpoint_url"], args.endpoint_url)

    def test_long_reservation_survives_then_expires(self):
        self.api("config", {"providers": {"model_server": {"model": "coder", "options": {"timeout": 600}}}}, method="PUT")
        token = self.register("worker", providers=["model_server"])
        self.api("nodes/model-server", dict(SERVER, node_id="external"))
        self.api("nodes/model-route", {"model": "coder"}, token)  # older client
        now = time.time()
        for elapsed, available in [(590, False), (700, True)]:
            with patch("blasto_node.fleet.time.time", return_value=now + elapsed):
                self.api("nodes/worker/heartbeat", {}, token)
                route = self.api("nodes/model-route", {"model": "coder"}, token)
                self.assertEqual(bool(route["server"]), available)

    def test_reservations_and_capacity(self):
        self.api("config", {"providers": {"model_server": {"model": "coder"}}}, method="PUT")
        token = self.register("worker", providers=["model_server"])
        self.register("busy", **dict(SERVER, active_requests=2))
        self.register("wrong", **dict(SERVER, models=["other"]))
        self.register("gone", **SERVER)
        self.api("nodes/gone/revoke", {})
        self.api("tasks/submit", {"spec": "Fix bug", "provider": "model_server"})
        self.assertIsNone(self.api("nodes/worker/claim", {}, token)["task"])
        self.register("ready", **SERVER)
        route = self.api("nodes/model-route", {"model": "coder"}, token)
        self.assertEqual(route["server"]["node_id"], "ready")
        self.assertEqual(self.api("nodes")["nodes"][-1]["active_requests"], 2)
        self.assertIsNone(self.api("nodes/model-route", {"model": "coder"}, token)["server"])
        other = self.register("other", providers=["model_server"])
        with self.assertRaises(Denied):
            self.api("nodes/model-release", {"reservation_id": route["reservation_id"]}, other)
        self.api("nodes/model-release", {"reservation_id": route["reservation_id"]}, token)
        self.assertIsNotNone(self.api("nodes/worker/claim", {}, token)["task"])

    def test_model_catalog_marks_only_available_models_online(self):
        cfg = {"providers": {"model_server": {"model": "coder", "options": {
            "tier_models": {"high": "gpt-4o"}}}}}
        self.api("config", cfg, method="PUT")
        self.register("worker", providers=["model_server"])

        def check(online, models):
            [provider] = self.api("config")["model_catalog"]["providers"]
            self.assertIs(provider["online"], online)
            self.assertEqual({m["model"]: m["online"] for m in provider["models"]}, models)

        check(False, {"coder": False, "gpt-4o": False})
        token = self.register("backend", **SERVER)
        check(True, {"coder": True, "gpt-4o": False})
        self.api("nodes/backend/heartbeat", dict(models=["gpt-4o"], active_requests=0), token)
        check(True, {"coder": False, "gpt-4o": True})
        self.api("nodes/backend/revoke", {})
        check(False, {"coder": False, "gpt-4o": False})

    def execute(self, provider, model):
        local = self.tmp / "local.json"
        local.write_text(json.dumps({"repo": str(self.repo)}))
        token = self.api("nodes/tokens", {})["token"]
        worker = Worker(build_parser().parse_args([
            "worker", "--node-id", "cpu", "--control-plane", PLANE, "--token", token,
            "--local-config", str(local), "--execute",
        ]))
        worker.api = lambda path, data=None, **kwargs: self.api(path, data, token)
        self.addCleanup(lambda: worker.pool and worker.pool.shutdown())
        self.api("tasks/submit", dict(id="task", spec="Explain", kind="research", provider=provider, model=model))
        worker.tick()
        [(future, _, _)] = worker.active.values()
        future.result(timeout=5)
        worker.tick()
        job = self.api("jobs/task")
        self.assertEqual(job["status"], "review", job.get("error"))
        self.assertEqual((job["model"], job["report"]), (model, "Report"))
        self.assertEqual(worker.runner.providers[provider].config.model, "default")

    @patch("urllib.request.urlopen")
    def test_least_loaded_direct_request_with_failover(self, send):
        self.api("config", {"providers": {"gpu": {"type": "model_server", "model": "default"}}}, method="PUT")
        self.register("a", **dict(SERVER, endpoint_url="http://a"))
        self.register("b", **dict(SERVER, endpoint_url="http://b", max_concurrency=8))
        send.side_effect = [TimeoutError(), response({"choices": [{"message": {"content": "Report"}}]})]
        self.execute("gpu", "coder")
        requests = [call.args[0] for call in send.call_args_list]
        self.assertEqual([r.full_url for r in requests], ["http://b/v1/chat/completions", "http://a/v1/chat/completions"])
        for request in requests:
            self.assertEqual(json.loads(request.data)["model"], "coder")
            self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(self.api("nodes")["nodes"][1]["status"], "offline")

    def test_workers_ai_config_and_task_selection(self):
        token = secrets.token_hex()
        config = {"providers": {"workers_ai": {"model": "default"}, "openrouter": {"model": "example:free"}}}
        self.api("config", config, method="PUT")
        for provider in config["providers"]:
            with self.assertRaises(ValueError):
                self.api("tasks/submit", dict(spec="go", provider=provider, model="paid"))
        with self.assertRaises(ValueError):
            self.api("config", {"providers": {"workers_ai": {"model": "m", "token": token}}}, method="PUT")
        self.api("config", dict(config, allow_paid_fallback=True), method="PUT")
        with self.assertRaises(ValueError):
            self.api("workers-ai/connect", {"account_id": "../other", "token": token})
        self.api("workers-ai/connect", {"account_id": "demo", "token": token})
        self.assertEqual(self.api("workers-ai/status"), dict(connected=True, account_id="demo", token_masked="****"))
        self.assertTrue(self.api("config")["workers_ai_connected"])
        self.assertNotIn(token, (self.tmp / "state" / "fleet.json").read_text())
        model = "@cf/custom"
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "Report"}}]}) as send:
            self.execute("workers_ai", model)
        url, key, payload = send.call_args.args
        self.assertEqual(url, "https://api.cloudflare.com/client/v4/accounts/demo/ai/v1/chat/completions")
        self.assertEqual(key, token)
        self.assertEqual(payload["model"], model)
        for path in ("config", "state", "jobs/task", "workers-ai/status", "nodes"):
            self.assertNotIn(token, json.dumps(self.api(path)))
        self.api("workers-ai/disconnect", {})
        self.assertFalse(self.api("workers-ai/status")["connected"])

    def test_chat_requires_an_authorized_worker_and_rejects_echoed_secrets(self):
        token = secrets.token_hex()
        self.api("workers-ai/connect", dict(account_id="demo", token=token))
        self.api("config", {"providers": {"workers_ai": {"model": "@cf/test"}},
                            "allow_paid_fallback": True}, method="PUT")
        payload = {"model": "@cf/test", "messages": [{"role": "user", "content": "prompt"}]}
        worker = self.register("cpu", providers=["workers_ai"])
        server = self.register("gpu", **SERVER)
        with patch("blasto_node.fleet.request_json") as send:
            with self.assertRaises(Denied):
                self.api("workers-ai/status", token=worker)
            for denied in (server, self.register("other", providers=["codex"])):
                with self.assertRaises(Denied):
                    self.api("nodes/workers-ai", payload, denied)
            send.assert_not_called()
            send.return_value = {"choices": [{"message": {"content": "ok", "reasoning": token}}]}
            status, body, _ = self.api("nodes/workers-ai", payload, worker)
            self.assertEqual(status, 502)
            self.assertNotIn(token, json.dumps(body))
            self.api("nodes/cpu/revoke", {})
            with self.assertRaises(Denied):
                self.api("nodes/workers-ai", payload, worker)
            send.assert_called_once()
