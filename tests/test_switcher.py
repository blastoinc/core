import json
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from blasto_node.i18n import t
from blasto_node.switcher import origin, sibling_origin, switcher
from blasto_node.ui import server
from test_runner import RepoTestCase, agent
from test_ui import serve


IDS = ["command-center", "core", "vibe", "pulse", "bots"]
ENV = {key.upper().replace("-", "_") + "_PUBLIC_URL": f"https://{key}.test" for key in IDS}


class SwitcherTests(unittest.TestCase):
    def setUp(self):
        self.user = dict(active=True, core_role="admin", vibe_role="none", apps={})

    def test_core_subtitle(self):
        for lang, text in (("en", "Settings and connections"), ("es", "Configuración y conexiones")):
            self.assertEqual(t("switcher_desc_core", lang), text)

    def result(self, env=ENV):
        return switcher(self.user, env)["switcher"]

    def ids(self, env=ENV):
        return [item["id"] for item in self.result(env)["entitled_apps"]]

    def test_schema_and_revision(self):
        self.user["core_role"] = "owner"
        result = self.result()
        self.assertEqual(set(result), {"current_app", "revision", "entitled_apps"})
        self.assertEqual(result["current_app"], "core")
        self.assertIs(type(result["revision"]), int)
        self.assertGreaterEqual(result["revision"], 0)
        self.assertEqual(self.ids(), IDS)
        for key, item in zip(IDS, result["entitled_apps"]):
            self.assertEqual(item, dict(id=key, icon_key=key, web_url=f"https://{key}.test",
                                        name="Command Center" if key == "command-center" else "Blasto " + key.title(),
                                        sso_handoff=True, uri_scheme=None if key == "core" else f"blasto-{key}://"))
            self.assertIs(item["sso_handoff"], True)
        self.assertEqual(result, self.result(dict(ENV, CORE_SECRET_KEY="unused", ADMIN_PUBLIC_URL="https://admin.test")))
        self.assertNotEqual(result["revision"], self.result(dict(ENV, BOTS_PUBLIC_URL=""))["revision"])

    def test_scopes(self):
        self.assertEqual(self.ids(), IDS)
        self.user["apps"]["command_center"] = dict(scopes=dict(product_scopes=["vibe", "bots"]))
        self.user["apps"]["core"] = dict(scopes=dict(product_scopes=["core", "vibe"]))
        self.assertEqual(self.ids(), ["vibe"])
        self.user["apps"] = dict(admin=dict(role="admin"))
        self.assertEqual(self.ids(dict(ENV, ADMIN_PUBLIC_URL="https://admin.test")), IDS)
        self.user["active"] = False
        self.assertEqual(self.ids(), [])

    def test_only_apps_with_an_address_are_listed(self):
        self.assertEqual(self.ids(dict(CORE_PUBLIC_URL="https://core.test", VIBE_URL="https://vibe.test", BOTS_URL="bad")),
                         ["core", "vibe"])

    def test_sibling_fallback(self):
        self.user["core_role"] = "owner"
        apps = switcher(self.user, {}, "core.blasto.dev")["switcher"]["entitled_apps"]
        self.assertEqual([item["web_url"] for item in apps],
                         ["https://command.blasto.dev", "https://core.blasto.dev", "https://vibe.blasto.dev",
                          "https://pulse.blasto.dev", "https://bots.blasto.dev"])
        apps = switcher(self.user, {}, "core.dev.blasto.dev")["switcher"]["entitled_apps"]
        self.assertEqual(apps[0]["web_url"], "https://command.dev.blasto.dev")
        self.assertEqual(switcher(self.user, {"CORE_PUBLIC_URL": "https://core.tenant.test"},
                                  "core.blasto.dev")["switcher"]["entitled_apps"][1]["web_url"],
                         "https://core.tenant.test")
        self.assertEqual(switcher(self.user, {}, "core.customer.test")["switcher"]["entitled_apps"], [])
        self.assertEqual(sibling_origin("core.blasto.dev", "command-center"), "https://command.blasto.dev")
        self.assertIsNone(sibling_origin("localhost", "core"))

    def test_origins(self):
        for host in ("localhost", "127.0.0.1"):
            value = "http://" + host + ":8080"
            self.assertIsNone(origin(value, False))
            self.assertEqual(origin(value, True), value)
        self.assertEqual(origin("https://[::1]:443/", False), "https://[::1]")
        for value in [None, "", "http://app.test", "https://app.test/path", "https://user@app.test",
                      "https://app.test?", "https://app.test#x", "https://app.test:65536", "https://-bad",
                      "https://example.com", "https://placeholder.test", "http://127.1", "https://a..test",
                      "https://a\\b", "https://app.test:0", "https://app.test\n", "javascript:alert(1)"]:
            self.assertIsNone(origin(value, True), value)


class SwitcherRouteTests(RepoTestCase):
    def test_sign_in_and_every_app(self):
        self.enterContext(patch.dict(os.environ, **ENV, CORE_API_TOKEN="fixture"))
        base = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        url = base + "/api/app-switcher"
        with self.assertRaises(HTTPError) as error:
            urlopen(url)
        self.assertEqual(error.exception.code, 401)
        setup = Request(base + "/auth/setup", data=json.dumps({
            "username": "chris", "password": "owner-password", "setup_code": "fixture",
        }).encode(), headers={"Content-Type": "application/json", "Origin": base})
        with urlopen(setup) as response:
            cookie = response.headers.get("Set-Cookie").split(";")[0]
        for headers in ({"Cookie": cookie}, {"Authorization": "Bearer fixture"}):
            with urlopen(Request(url, headers=headers)) as response:
                payload = json.load(response)
            self.assertEqual(payload["api_version"], "1")
            self.assertEqual([a["id"] for a in payload["switcher"]["entitled_apps"]], IDS)
        for key in IDS:
            with urlopen(base + "/repo-icons/" + key + ".svg") as response:
                self.assertEqual(response.headers.get_content_type(), "image/svg+xml")
