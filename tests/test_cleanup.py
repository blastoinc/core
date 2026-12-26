import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node.cleanup import clean_context, clean_state
from blasto_node.connections import SecretStore
from blasto_node.fleet import Fleet
from blasto_node.system_context import SystemContextStore


class CleanupTests(unittest.TestCase):
    def test_clean_state_strips_removed_keys_and_is_idempotent(self):
        state = {
            "sso": {
                "sso_broker_enabled": True, "matching": "strict_link_only", "provisioning": "jit",
                "default_role": "admin", "require_mfa": True, "sso_only": True, "group_role_mapping": {"dev": "member"},
                "native_redirects": ["http://127.0.0.1:*/auth/callback"], "provider_domains": {"github": ["example.org"]},
                "members": ["id"], "connections": {"google": {}}, "recovery": {"key": "x"},
            },
            "worker_updates": {"policy": {
                "mode": "manual", "channel": "beta", "staged_rollout": False, "rollout_waves": [100],
                "circuit_breaker": False, "max_concurrent_updates": 2,
            }},
            "config": {
                "policy": "random", "default_providers": ["codex"],
                "coordinator": {"auto_pr": False, "auto_merge": False},
                "voice_models": {
                    "conversation_mode": {"enabled": True, "realtime": True, "barge_in": True, "default_voice": "Sage"},
                    "models": [{"id": "mine", "realtime": True}],
                },
            },
            "intake": {"intake.alice": {"settings": {
                "mode": "alert_only", "scoring_mode": "shortlist_ai", "pr_builder": {"mode": "byok"},
                "min_occurrences": 2,
            }}},
            "schedules": {
                "keep": {"trigger": {"kind": "daily", "time": "09:00"}},
                "drop": {"trigger": {"kind": "interval", "every_seconds": 120}},
                "event": {"trigger": {"kind": "event", "event_type": "opened"}},
            },
            "schedule_runs": {"drop": [{"run_id": "1"}], "event": [{"run_id": "2"}]},
        }
        self.assertTrue(clean_state(state))
        self.assertEqual(state["sso"], {"sso_broker_enabled": True, "matching": "verified_email"})
        self.assertEqual(state["worker_updates"]["policy"], {"max_concurrent_updates": 2})
        self.assertNotIn("policy", state["config"])
        self.assertNotIn("default_providers", state["config"])
        self.assertTrue(state["config"]["coordinator"]["auto_pr"])
        self.assertEqual(state["config"]["voice_models"]["conversation_mode"], {"enabled": True})
        self.assertEqual(state["config"]["voice_models"]["models"], [{"id": "mine"}])
        self.assertEqual(state["intake"]["intake.alice"]["settings"], {"mode": "pr_only", "min_occurrences": 2})
        self.assertEqual(list(state["schedules"]), ["keep"])
        self.assertEqual(state["schedule_runs"], {})
        self.assertEqual(state["config_version"], 2)
        self.assertFalse(clean_state(state))
        self.assertEqual(state["config_version"], 2)
        # Workers keep their configuration when only other records change.
        other = {"config": {}, "config_version": 5, "schedules": {"old": {"trigger": {"kind": "event"}}}}
        self.assertTrue(clean_state(other))
        self.assertEqual(other["config_version"], 5)

    def test_startup_rewrites_fleet_and_context_records(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        fleet = Fleet(root)
        (root / "fleet.json").write_text(json.dumps({
            "tokens": {}, "nodes": {}, "jobs": {}, "config": {"providers": {"codex": {}}, "default_providers": ["codex"]},
            "config_version": 1, "sso": {"matching": "strict_link_only", "sso_only": True},
            "schedules": {"old": {"trigger": {"kind": "event", "event_type": "opened"}}},
        }))
        store = SecretStore(root)
        store.set_ai_key("intake:openai", "secret", "alice")
        with patch.dict(os.environ, BLASTO_CORE_SAFETY_REQUIRED="false"):
            fleet._clean_stored(root / "fleet.json")
        saved = json.loads((root / "fleet.json").read_text())
        self.assertEqual(saved["sso"]["matching"], "verified_email")
        self.assertNotIn("sso_only", saved["sso"])
        self.assertNotIn("default_providers", saved["config"])
        self.assertEqual(saved["schedules"], {})
        self.assertEqual(saved["config_version"], 2)
        self.assertNotIn("intake:openai", SecretStore(root).user_ai_keys.get("alice", {}))
        context = SystemContextStore(root)
        context.path.write_text(json.dumps({
            "revision": 1, "entries": [], "changes": {}, "auto_learn": True,
            "peers": {"core_url": "", "vibe_url": "https://vibe.test", "bots_url": ""},
        }))
        # Only the organization has peers now. A retired personal address is removed, not used.
        self.assertEqual(set(context.request("GET")["peers"].values()), {""})
        self.assertNotIn("peers", json.loads(context.path.read_text()))
        self.assertTrue(clean_context({"peers": {}}))
        self.assertFalse(clean_context({}))
