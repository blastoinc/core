import unittest

from blasto_node.auto import model_catalog
from blasto_node.models import QueueConfig
from blasto_node.presets import (
    MODEL_ALIASES, PRESETS, SPEED_MODES, canonical_model, migrate_config, provider_config, speed_mode,
)


class CatalogTests(unittest.TestCase):
    def test_latest_models_extend_tiers_without_changing_defaults(self):
        presets = {p["id"]: p for p in PRESETS}
        expected = {
            "codex": {"gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"},
            "anthropic": {"claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-5", "claude-opus-5-6", "claude-fable-5-2"},
            "xai": {"grok-4.20-0309-non-reasoning", "grok-4.20-0309-reasoning", "grok-4.3", "grok-4.7"},
            "openrouter_paid": {"openai/gpt-6.3-astra", "anthropic/claude-opus-5.5", "google/gemini-4-fable"},
            "gemini_api": {"gemini-3.5-flash-lite", "gemini-4-neon", "gemini-4-carbon", "gemini-4-fable"},
        }
        expected.update(openai=expected["codex"], claude=expected["anthropic"], gemini_cli=expected["gemini_api"])
        config = QueueConfig.from_dict({"providers": {k: provider_config(presets[k]) for k in expected}})
        self.assertEqual(presets["codex"]["models"]["high"], "gpt-6.2-sol")
        for provider in model_catalog(config, set()):
            name = provider["provider"]
            records = provider["models"]
            self.assertTrue(expected[name].issubset(presets[name]["available_models"]))
            self.assertTrue(expected[name].issubset({m["model"] for m in records}))
            self.assertEqual(len(records), len({m["model"] for m in records}))
            for row in [provider, *records]:
                self.assertEqual(row["speed_modes"], ["standard", "fast", "speed"])
                self.assertEqual(row["speed_mode"], "standard")
                self.assertEqual((row["status"], row["online"]), ("offline", False))
            if name == "gemini_api":
                self.assertEqual({m["family"] for m in records}, {"Gemini"})

    def test_migration_is_idempotent_and_preserves_unknown_models(self):
        for old, new in MODEL_ALIASES.items():
            with self.subTest(model=old):
                self.assertEqual(canonical_model(old), new)
                self.assertEqual(canonical_model(new), new)
        for older in ("gpt-4o", "gpt-4.1", "gpt-5", "gpt-5.1", "gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.3-codex"):
            self.assertEqual(canonical_model(older), "gpt-6.3-astra")
        for older in ("claude-opus-4", "claude-opus-4-5-20251101", "opus-4.5", "opus-4.6"):
            self.assertEqual(canonical_model(older), "claude-opus-5-6")
        for older in ("grok-2", "grok-3-latest", "grok-4", "grok-4.7-latest"):
            self.assertEqual(canonical_model(older), "grok-4.7")
        for older in ("gemini-1.5-flash-latest", "gemini-2.0-flash-001", "gemini-2.5-flash"):
            self.assertEqual(canonical_model(older), "gemini-4-neon")
        self.assertEqual(canonical_model("anthropic/claude-opus-4.5"), "anthropic/claude-opus-5.6")
        self.assertEqual(canonical_model("us.openai.gpt-5"), "us.openai.gpt-6.3-astra")
        for name in (None, "", "gpt-4o-audio-preview", "mine/gpt-5", "new-model", "openai/gpt-5:free"):
            self.assertEqual(canonical_model(name), name)
        for host in ("localhost", "127.0.0.1", "deployment.openai.azure.com"):
            self.assertEqual(canonical_model("gpt-5", "openai_compatible", f"https://{host}/v1"), "gpt-5")

    def test_migrate_saved_config_only_changes_selections(self):
        config = {"providers": {
            "codex": {"model": "gpt-5", "options": {"tier_models": {"low": "gpt-4o-mini"}, "speed_mode": "speed"}},
            "custom": {"type": "model_server", "model": "gpt-4o"},
        }, "voice_models": {"default_model": "gpt-5", "models": [
            {"id": "gpt-5", "provider": "codex", "model": "gpt-5"}]}}
        migrated = migrate_config(config)
        self.assertEqual(config["providers"]["codex"]["model"], "gpt-5")
        self.assertEqual(migrate_config(migrated), migrated)
        self.assertEqual(migrated["providers"]["codex"]["options"], {
            "tier_models": {"low": "gpt-6-luna"}, "speed_mode": "speed"})
        self.assertEqual(migrated["providers"]["custom"], config["providers"]["custom"])
        self.assertEqual(migrated["voice_models"]["default_model"], "gpt-5")
        self.assertEqual(migrated["voice_models"]["models"][0]["model"], "gpt-6.3-astra")
        self.assertEqual(speed_mode(), "standard")
        for mode in SPEED_MODES:
            self.assertEqual(speed_mode(mode), mode)
        for mode in ("deep", "warp", 0, []):
            with self.assertRaises(ValueError):
                speed_mode(mode)

    def test_fable_resolves_to_anthropic_not_gemini(self):
        from blasto_node.presets import canonical_model, family
        self.assertEqual(canonical_model("fable", "anthropic"), "claude-fable-5-2")
        self.assertEqual(canonical_model("gemini-fable"), "gemini-4-fable")
        self.assertEqual(family("claude-fable-5-2", "anthropic"), "Claude")
        self.assertEqual(family("gemini-4-fable", "gemini_api"), "Gemini")
