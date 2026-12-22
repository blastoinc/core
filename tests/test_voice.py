import json
import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman import voice
from agent_foreman.models import QueueConfig
from agent_foreman.ui import HTML, server


class VoiceTests(unittest.TestCase):
    def test_defaults(self):
        settings = voice.resolve()
        self.assertEqual([m["id"] for m in settings["models"]], ["openai-realtime", "gemini-live", "grok-voice"])
        self.assertEqual([m["family"] for m in settings["models"]], ["Codex / OpenAI", "Gemini", "Grok"])
        self.assertEqual(settings["conversation_mode"], voice.CONVERSATION)
        self.assertEqual(settings["resolved"]["id"], settings["default_model"])
        self.assertLessEqual({"provider", "model", "family", "speed", "voice", "realtime"}, settings["resolved"].keys())
        self.assertEqual(voice.resolve({k: v for k, v in settings.items() if k != "resolved"}), settings)

    def test_overrides(self):
        settings = voice.resolve({
            "default_model": "mine",
            "conversation_mode": {"enabled": True, "default_voice": "Sage", "realtime": False},
            "models": [{"id": "grok-voice", "voice": "Eve"}, {"id": "mine", "provider": "local", "model": "tts-large"}],
        })
        grok, mine = settings["models"]
        self.assertEqual((grok["voice"], grok["provider"]), ("Eve", "xai"))
        self.assertEqual((mine["label"], mine["family"], mine["speed"]), ("mine", "Other", "deep"))
        # The model has no voice of its own, and conversation mode turns realtime off.
        self.assertEqual((settings["resolved"]["voice"], settings["resolved"]["realtime"]), ("Sage", False))
        self.assertTrue(settings["conversation_mode"]["barge_in"])
        self.assertEqual(voice.model_for({"models": settings["models"]}, "local"), "tts-large")
        self.assertIsNone(voice.model_for(None, "local"))

    def test_invalid(self):
        for bad in ([], {"other": 1}, {"default_model": "nope"}, {"models": []}, {"models": [{"id": "x"}]},
                    {"models": [{"id": "grok-voice"}] * 2}, {"models": [{"id": "grok-voice", "speed": "warp"}]},
                    {"models": [{"id": "grok-voice", "model": "--flag"}]}, {"conversation_mode": {"enabled": 1}},
                    {"conversation_mode": {"default_voice": 3}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                QueueConfig.from_dict({"providers": {"codex": {}}, "voice_models": bad})

    def test_typescript_has_the_same_presets(self):
        source = (Path(__file__).parents[1] / "cloudflare/src/voice.ts").read_text()
        block = re.search(r"voicePresets = (\[.*?\n\])", source, re.S)[1]
        block = re.sub(r",\s*\]", "]", re.sub(r"(\w+): ", r'"\1": ', block))
        self.assertEqual(json.loads(block), voice.PRESETS)


class VoiceApiTests(RepoTestCase):
    api, node, rejected = (getattr(test_fleet.FleetTests, n) for n in ("api", "node", "rejected"))

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.url = serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    def test_settings_persist(self):
        self.assertEqual(self.api("voice-models"), voice.resolve())
        version = self.api("config")["config_version"]
        saved = self.api("voice-models", {"default_model": "gemini-live"}, method="PUT")
        self.assertEqual(saved["resolved"]["provider"], "gemini_api")
        saved = self.api("voice-models", {"conversation_mode": {"enabled": True}}, method="PUT")
        self.assertEqual((saved["default_model"], saved["conversation_mode"]["enabled"]), ("gemini-live", True))
        self.assertEqual(self.api("voice-models"), saved)
        self.assertEqual(self.api("config")["config_version"], version + 2)
        self.rejected(400, "voice-models", {"default_model": "nope"}, "offline-test", "PUT")
        self.assertEqual(self.api("voice-models"), saved)
        # A GET can be edited and sent back.
        self.assertEqual(self.api("voice-models", saved, method="PUT"), saved)
        self.rejected(401, "voice-models", None, "invalid")

    def test_older_workers_do_not_see_it(self):
        token = self.node("one")
        self.api("voice-models", {"default_model": "grok-voice"}, method="PUT")
        self.assertIn("voice_models", self.api("config")["config"])
        self.assertNotIn("voice_models", self.api("config", token=token)["config"])
        config = self.api("config")["config"] | {"router": {"auto_model_selection": True}}
        self.api("config", config, method="PUT")
        self.assertIn("voice_models", self.api("config", token=token)["config"])

    def test_dashboard(self):
        for item in ("Voice AI Models", 'id="newVoice"', 'id="voiceEnabled"', "voice-models"):
            self.assertIn(item, HTML)


if __name__ == "__main__":
    unittest.main()
