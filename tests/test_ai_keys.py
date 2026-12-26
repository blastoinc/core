import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node import ai_keys
from blasto_node.connections import SecretStore
from blasto_node.fleet import Denied, Fleet
from blasto_node.models import ProviderConfig, QueueConfig
from blasto_node.presets import PRESETS, provider_config
from blasto_node.providers import OpenAICompatibleProvider
from blasto_node.providers.base import TaskSecrets
from blasto_node.rbac import Refused
from blasto_node.runner import QueueRunner

GLOBAL = "ai/keys/global/openai"
USER = "ai/keys/user/openai"
API = {"base_url": "https://api.openai.com/v1", "api_key_env": "OPENAI_API_KEY"}
MODEL = "gpt-6.3-astra"
PROVIDER = dict(type="openai_compatible", model=MODEL, options=API)


class AIKeyTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"CORE_API_TOKEN": "installation-test"}, clear=True))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)

    def api(self, path, body=None, method=None, *, uid="", token="installation-test"):
        return self.fleet.handle(method or ("GET" if body is None else "POST"), "/api/" + path,
                                 body or {}, "Bearer " + token, "", user_id=uid)

    def test_status_rotation_persistence_and_fallback(self):
        self.assertEqual(self.api(USER), dict(ok=True, provider="openai", scope="user", configured=False,
                         hint=None, source="none", user_override=False, global_configured=False))
        os.environ["OPENAI_API_KEY"] = "deployment-1000"
        self.assertEqual(self.api(USER, uid="alice")["hint"], "****1000")
        saved = self.api(GLOBAL, {"api_key": "shared-2000"}, "PUT")
        self.assertEqual(saved, dict(ok=True, provider="openai", scope="global", configured=True,
                         hint="****2000", source="global", user_override=False, global_configured=True))
        self.api(USER, {"api_key": "private-3000"}, "PUT", uid="alice")
        self.api("ai/keys/user/codex", {"api_key": " private-4000 "}, "PUT", uid="alice")
        self.fleet = Fleet(self.root)
        status = self.api("ai/keys/user/OPENAI_API_KEY", uid="alice")
        self.assertEqual(status, dict(saved, scope="user", hint="****4000", source="user", user_override=True))
        for user in ("bob", "owner"):
            self.assertEqual(self.api(USER, uid=user), dict(saved, scope="user"))
        store = SecretStore(self.root)
        self.assertNotIn("private-4000", store.values("bob"))
        self.assertIn("private-4000", store.redaction_values())
        self.assertEqual(store.resolve(owner_user_id="alice"), {})
        for value in ("deployment-1000", "shared-2000", "private-3000", "private-4000"):
            for path in self.root.glob("*.json"):
                self.assertNotIn(value, path.read_text())
            for path in ("config", "state", "connections", USER):
                self.assertNotIn(value, json.dumps(self.api(path, uid="alice")))
        self.assertEqual(self.api(USER, method="DELETE", uid="alice"), dict(saved, scope="user"))
        self.assertEqual(self.api(GLOBAL, method="DELETE")["hint"], "****1000")
        del os.environ["OPENAI_API_KEY"]
        self.assertFalse(self.api(USER, uid="alice")["configured"])

    def test_personal_scope_rbac_and_deletion(self):
        self.api("users", dict(id="alice", username="alice", core_role="member"))
        token = self.api("users/alice/token", {})["token"]
        for method in ("GET", "PUT", "DELETE"):
            with self.assertRaises(Refused):
                self.api(GLOBAL, {"api_key": "example"}, method, token=token)
            with self.assertRaises(Refused):
                self.api(GLOBAL, {"api_key": "example"}, method, uid="alice")
        with self.assertRaises(Denied):
            self.api(USER, token="unrecognized")
        blocked = self.api(USER, dict(api_key="example", surface="carplay"), "PUT", token=token)
        self.assertEqual(blocked[1]["code"], "carplay_forbidden")
        result = self.api(USER, dict(api_key="abcd", user_id="bob"), "PUT", token=token, uid="owner")
        self.assertEqual(result["hint"], "****")
        self.assertTrue(self.api(USER, uid="alice")["user_override"])
        self.assertFalse(self.api(USER, uid="bob")["configured"])
        self.assertFalse(self.api(USER)["configured"])
        self.api("users/alice", method="DELETE")
        self.assertFalse(self.api(USER, uid="alice")["configured"])

    def test_project_connection_stays_private_and_survives_override(self):
        self.api("connections", dict(provider="openai", token="owner-1000"))
        self.assertFalse(self.api(USER, uid="alice")["configured"])
        self.api(GLOBAL, dict(api_key="shared-2000"), "PUT")
        self.api("connections", dict(provider="openai", token="legacy-3000", projects=["client"]), uid="alice")
        path = USER + "?project=client"
        self.assertEqual(self.api(USER, uid="alice")["source"], "global")
        self.assertEqual(self.api(path, uid="alice")["hint"], "****3000")
        self.assertEqual(self.api(path, uid="bob")["hint"], "****2000")
        self.api(USER, dict(api_key="override-4000"), "PUT", uid="alice")
        self.assertEqual(self.api(path, uid="alice")["hint"], "****4000")
        self.assertEqual(self.api(path, method="DELETE", uid="alice")["hint"], "****3000")
        self.assertEqual(self.api(USER)["hint"], "****1000")

    def test_validation_and_preset_destinations(self):
        for value in (None, 42, False, "", "  ", "a\nb", "x" * 8193):
            with self.assertRaises(ValueError):
                self.api(USER, {"api_key": value}, "PUT")
        for name in ("CORE_API_TOKEN", "CLOUDFLARE_API_TOKEN", "custom", "ollama"):
            with self.assertRaises(ValueError):
                self.api("ai/keys/user/" + name)
        for preset in PRESETS:
            if preset["category"] == "cloud_api" and preset["auth"] == "api_key":
                name = ai_keys.provider_id(preset["id"])
                self.assertEqual(ai_keys.provider_id(preset["api_key_env"]), name)
                spec = ProviderConfig(preset["id"], **provider_config(preset))
                if name == "azure_openai":
                    self.assertIsNone(ai_keys.target(spec))
                    os.environ["AZURE_OPENAI_BASE_URL"] = spec.options["base_url"]
                self.assertEqual(ai_keys.target(spec), name)
        for options in (dict(API, base_url="https://api.openai.com.example/v1"),
                        dict(API, api_key_env="ANTHROPIC_API_KEY"),
                        dict(API, base_url="https://api.openai.com/v1/other")):
            self.assertIsNone(ai_keys.target(ProviderConfig("chat", type="openai_compatible", options=options)))

    def test_local_keys_do_not_enter_the_task_environment(self):
        self.api(GLOBAL, dict(api_key="shared-2000"), "PUT")
        config = QueueConfig.from_dict(dict(state_dir=str(self.root), providers={"chat": PROVIDER},
                                            allow_paid_fallback=True))
        runner = QueueRunner(config)
        provider = runner.providers["chat"]
        for key in ("shared-2000", "owner-1000"):
            if key.startswith("owner"):
                self.api(USER, dict(api_key=key), "PUT")
            secrets = runner.local_secrets()
            self.assertNotIn(key, secrets.env.values())
            self.assertEqual(provider.with_secrets(secrets)._key(), key)
            self.assertEqual(secrets.clean(key), "[REDACTED]")

    def test_worker_proxy_binds_lease_owner_model_destination_and_speed(self):
        self.api(GLOBAL, dict(api_key="shared-2000"), "PUT")
        self.api(USER, dict(api_key="alice-3000"), "PUT", uid="alice")
        self.api("config", dict(providers={"chat": PROVIDER}, allow_paid_fallback=True), "PUT", uid="alice")
        self.api("tasks/submit", dict(id="test", prompt="hello", provider="chat", model=MODEL,
                                      speed_mode="fast"), uid="alice")
        token = self.api("nodes/tokens", {})["token"]

        def worker(path, data, **kwargs):
            return self.api(path, data, token=token)

        registration = dict(node_id="cpu", providers=["chat"], requires_env={"chat": "OPENAI_API_KEY"})
        worker("nodes/register", registration)
        self.assertIsNone(worker("nodes/cpu/claim", {})["task"])
        worker("nodes/register", dict(registration, ai_proxy=True, task_routing=True, speed_modes=True))
        self.assertTrue(self.api("config", uid="alice")["model_catalog"]["providers"][0]["connected"])
        lease = worker("nodes/cpu/claim", {})["lease_id"]
        response = worker("nodes/secrets", dict(lease_id=lease))
        self.assertEqual(response, {"env": {}, "ai_providers": ["chat"]})
        secrets = TaskSecrets(response["env"])
        secrets.lease_id, secrets.ai_api, secrets.ai_providers = lease, worker, tuple(response["ai_providers"])
        secrets.isolated = True
        provider = OpenAICompatibleProvider(ProviderConfig("chat", **PROVIDER)).with_secrets(secrets)
        self.assertTrue(provider.check_available())
        payload = dict(model=MODEL, messages=[dict(role="user", content="hello")])
        request = dict(payload, provider="chat", lease_id=lease, owner_user_id="owner",
                       base_url="https://elsewhere.invalid", service_tier="standard")
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "ok"}}]}) as send:
            for change in ({"lease_id": "stale"}, {"provider": "other"}, {"model": "gpt-6-luna"}):
                with self.assertRaises(Denied):
                    worker("nodes/ai-chat", request | change)
            send.assert_not_called()
            self.assertEqual(provider._request(payload, 120, None), ("ok", None))
            send.assert_called_once_with("https://api.openai.com/v1/chat/completions", "alice-3000",
                                         dict(payload, service_tier="priority"), timeout=120, speed_mode="fast")
            self.api(USER, method="DELETE", uid="alice")
            worker("nodes/ai-chat", request)
            self.assertEqual(send.call_args.args[1], "shared-2000")
            send.return_value = {"choices": [{"message": {"content": "shared-2000"}}]}
            self.assertEqual(worker("nodes/ai-chat", request)[0], 502)
            hostile = dict(PROVIDER, options=dict(API, base_url="https://api.openai.com.example/v1"))
            self.api("config", dict(providers={"chat": hostile}, allow_paid_fallback=True), "PUT", uid="alice")
            with self.assertRaises(Denied):
                worker("nodes/ai-chat", request)
            self.api("config", dict(providers={"chat": PROVIDER}, allow_paid_fallback=True), "PUT", uid="alice")
            self.api("jobs/test/stop", {}, uid="alice")
            with self.assertRaises(Denied):
                worker("nodes/ai-chat", request)
        for value in ("alice-3000", "shared-2000"):
            self.assertNotIn(value, json.dumps(self.fleet.peek()))

    def test_bot_can_use_its_owners_project_key_without_receiving_credentials(self):
        context = dict(bot_id="bot", task_id="task")
        grant = self.api("trust/leases", dict(context, scopes=["jobs:submit"]), uid="alice")
        self.api("connections", dict(provider="openai", token="alice-project-1000"), uid="alice")
        self.api("connections", dict(name="OTHER", value="separate-value"), uid="alice")
        self.api("config", dict(providers={"chat": PROVIDER}, allow_paid_fallback=True), "PUT", uid="alice")
        self.api("tasks/submit", dict(context, id="task", prompt="work", provider="chat",
                                      lease_token=grant["lease_token"]), uid="alice")
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id="cpu", providers=["chat"], ai_proxy=True,
                                        requires_env={"chat": "OPENAI_API_KEY"}), token=token)
        task = self.api("nodes/cpu/claim", {}, token=token)["task"]
        self.assertNotIn("prompt_snippet", task)
        request = dict(lease_id=task["lease_id"])
        self.assertEqual(self.api("nodes/secrets", request, token=token), {"env": {}, "ai_providers": ["chat"]})
        self.api("preferences", {"preferred_language": "es"}, uid="owner")
        self.assertNotIn("language", self.api("nodes/secrets", request, token=token))
        self.api("preferences", {"preferred_language": "es"}, uid="alice")
        self.assertEqual(self.api("nodes/secrets", request, token=token)["language"], "es")
        request.update(provider="chat", model=MODEL, messages=[dict(role="user", content="hello")])
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "ok"}}]}) as send:
            self.api("nodes/ai-chat", request, token=token)
            self.assertEqual(send.call_args.args[1], "alice-project-1000")
            self.assertNotIn("service_tier", send.call_args.args[2])
