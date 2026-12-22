import json
import re
import unittest
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from agent_foreman import human, i18n, ui

ROOT = Path(__file__).resolve().parents[1]
PLACEHOLDER = re.compile(r"\{\{\s*[\w.]+\s*\}\}|\{\s*[\w.]+\s*\}")
LITERAL = re.compile(r"""\bt\(\s*['"`]([\w.:-]+)['"`]\s*[,)]""")
ENGLISH_DATE = re.compile(
    r"""(?:toLocale(?:Date|Time)?String|Intl\.(?:DateTimeFormat|RelativeTimeFormat))\s*\(\s*['"`]en(?:-US)?['"`]"""
    r"""|['"`]Jan(?:uary)?['"`]\s*,\s*['"`]Feb(?:ruary)?['"`]|%[aAbBp]"""
)


class LocalizationTests(unittest.TestCase):
    def test_catalogs(self):
        en, es = (i18n.CATALOGS[lang] for lang in ("en", "es"))
        self.assertEqual(en.keys(), es.keys())
        for key in en:
            with self.subTest(key=key):
                self.assertTrue(en[key].strip() and es[key].strip())
                self.assertEqual(sorted(PLACEHOLDER.findall(en[key])), sorted(PLACEHOLDER.findall(es[key])))
        for service in json.loads((ROOT / "agent_foreman/catalog.json").read_text()):
            self.assertIn("hint_" + service["provider"], en)

    def test_source(self):
        for folder in ("agent_foreman", "cloudflare/src"):
            for path in (ROOT / folder).rglob("*"):
                if path.suffix not in (".py", ".ts", ".js", ".html", ".tsx"):
                    continue
                source = path.read_text(encoding="utf8")
                with self.subTest(path=path):
                    keys = LITERAL.findall(source) + re.findall(r"\[\[(\w+)\]\]", source)
                    for key in keys:
                        self.assertIn(key, i18n.CATALOGS["en"])
                    if path.stem == "ui" or path.suffix != ".py":
                        self.assertNotRegex(source, ENGLISH_DATE)

    def test_no_inline_copy(self):
        for template in (ui.DASHBOARD_TEMPLATE, ui.LOGIN_TEMPLATE):
            markup = template.split("</style>", 1)[1].split("<script>", 1)[0]
            for text in re.findall(r">([^<>]+)<", markup):
                if re.search("[a-zA-Z]", text) and "[[" not in text:
                    self.assertIn(text.strip(), {"Blasto", "English", "Español", "codex login", "claude auth login"})

    def test_negotiation(self):
        for tag in ("es-MX", "ES", "es-419"):
            self.assertEqual(i18n.normalize_language(tag), "es")
        self.assertEqual(i18n.locale_for("en-GB"), "en-US")
        self.assertEqual(i18n.locale_for("ES"), "es-ES")
        self.assertEqual(i18n.resolve_language(None, "fr, en;q=.1, es;q=.9"), "es")
        self.assertEqual(i18n.resolve_language("en", "es"), "en")
        self.assertEqual(i18n.resolve_language(None, "fr"), "en")
        self.assertEqual(i18n.language_from_accept_language("es;q=.4,en;q=.4"), "es")
        self.assertIsNone(i18n.language_from_accept_language("es;q=0, en;q=bad, de"))

    def test_display(self):
        self.assertEqual(i18n.format_time("00:05", "en"), "12:05 AM")
        self.assertEqual(i18n.format_time("00:05", "es"), "00:05")
        self.assertEqual(i18n.format_date("2026-03-14", "es", "short"), "14/3/2026")
        value = "2026-03-14T16:05:00Z"
        self.assertEqual(i18n.format_datetime(value, "es-MX"), "14 mar 2026 a las 16:05")
        self.assertEqual(i18n.format_datetime(value, "en"), "Mar 14, 2026 at 4:05 PM")
        now = datetime(2026, 3, 14, 15, tzinfo=timezone.utc)
        self.assertIn("14 mar, 16:05", ui.format_quota_reset(value, now, "es"))
        for template in (ui.LOGIN_TEMPLATE, ui.DASHBOARD_TEMPLATE):
            page = i18n.render(template, "es")
            self.assertIn('<html lang="es" dir="ltr"', page)
            self.assertIn('aria-label="Idioma"', page)
            self.assertNotIn("__MESSAGES__", page)
            self.assertNotIn("Agent Foreman", page)

    @patch("agent_foreman.human.subprocess.run")
    def test_notification(self, run):
        question = {"asked_at": "2026-03-14T16:05:00Z", "question": "¿Listo?"}
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "fleet.json").write_text('{"preferred_language":"es"}')
            human.notify("notify", SimpleNamespace(task_id="X", human_question=question), root)
        payload = json.loads(run.call_args.kwargs["input"])
        self.assertEqual(payload["asked_at"], question["asked_at"])
        self.assertIn("a las 16:05", payload["message"])
        self.assertIn("requiere tu atención", payload["subject"])
