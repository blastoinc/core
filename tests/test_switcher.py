import json
import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from blasto_node.i18n import t
from blasto_node.switcher import origin, sibling_origin, switcher
from blasto_node.ui import server
from test_licensing import PUBLIC, signed
from test_runner import RepoTestCase, agent
from test_ui import serve


IDS = ["command-center", "core", "vibe", "pulse", "bots", "admin"]
ENV = {key.upper().replace("-", "_") + "_PUBLIC_URL": f"https://{key}.test" for key in IDS}


class SwitcherTests(unittest.TestCase):
    def setUp(self):
        self.user = dict(active=True, core_role="admin", vibe_role="none", apps={})
        self.state = dict(valid=True, status="active", entitlements=dict(products=IDS[::-1] + ["core"]))

    def test_core_subtitle(self):
        for lang, text in (("en", "Settings and connections"), ("es", "Configuración y conexiones")):
            self.assertEqual(t("switcher_desc_core", lang), text)

    def result(self, env=ENV):
        return switcher(self.state, self.user, env)["switcher"]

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
                                        sso_handoff=True, uri_scheme=None if key in ("core", "admin") else f"blasto-{key}://"))
            self.assertIs(item["sso_handoff"], True)
        self.state["entitlements"]["products"] = ["*"]
        self.assertEqual(result, self.result(dict(ENV, CORE_SECRET_KEY="unused")))
        self.assertNotEqual(result["revision"], self.result(dict(ENV, BOTS_PUBLIC_URL=""))["revision"])

    def test_scope_and_admin(self):
        self.assertEqual(self.ids(), IDS[:-1])
        self.user["apps"]["command_center"] = dict(scopes=dict(product_scopes=["vibe", "bots"]))
        self.user["apps"]["core"] = dict(scopes=dict(product_scopes=["core", "vibe"]))
        self.assertEqual(self.ids(), ["vibe"])
        self.state["entitlements"]["products"] = ["core", "admin"]
        self.assertEqual(self.ids(), [])
        for grant in [dict(role="operator"), dict(role="admin"),
                      *[dict(allow=[p]) for p in ("admin:read", "admin:operate", "admin:admin")]]:
            self.user["apps"]["admin"] = grant
            self.assertEqual(self.ids(), ["admin"])
            self.assertEqual(self.ids({"ADMIN_URL": "https://internal.test"}), [])
        self.user["apps"]["admin"] = dict(allow=["admin:read"], deny=["admin:read"])
        self.assertEqual(self.ids(), [])

    def test_suspension_and_overrides(self):
        self.user["core_role"] = "owner"
        self.state["entitlements"]["instance_urls"] = {"core": "https://tenant.test/", "bots": "bad"}
        self.assertNotIn("bots", self.ids())
        self.assertEqual(self.result()["entitled_apps"][1]["web_url"], "https://tenant.test")
        self.state["status"] = "suspended_unpaid"
        self.assertEqual(self.ids(), [])
        self.state.update(status="grace", valid=False)
        self.assertEqual(self.ids(), [])

    def test_sibling_fallback(self):
        self.user["core_role"] = "owner"
        self.state["entitlements"]["products"] = ["*"]
        apps = switcher(self.state, self.user, {}, "core.blasto.dev")["switcher"]["entitled_apps"]
        self.assertEqual([item["web_url"] for item in apps],
                         ["https://command.blasto.dev", "https://core.blasto.dev", "https://vibe.blasto.dev",
                          "https://pulse.blasto.dev", "https://bots.blasto.dev", "https://admin.blasto.dev"])
        apps = switcher(self.state, self.user, {}, "core.dev.blasto.dev")["switcher"]["entitled_apps"]
        self.assertEqual(apps[0]["web_url"], "https://command.dev.blasto.dev")
        self.assertEqual(switcher(self.state, self.user, {"CORE_PUBLIC_URL": "https://core.tenant.test"},
                                  "core.blasto.dev")["switcher"]["entitled_apps"][1]["web_url"],
                         "https://core.tenant.test")
        self.assertEqual(switcher(self.state, self.user, {}, "core.customer.test")["switcher"]["entitled_apps"], [])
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
    mock_license = False

    @patch("blasto_node.licensing._post")
    def test_signed_products_and_auth(self, post):
        self.enterContext(patch.dict(os.environ, **ENV, CORE_API_TOKEN="fixture", BLASTO_LICENSE_KEY="issued-key",
                                     LICENSE_ED25519_PUBLIC_KEY=PUBLIC, LICENSE_TENANT_ID="t1"))
        base = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        url = base + "/api/app-switcher"
        with self.assertRaises(HTTPError) as error:
            urlopen(url)
        self.assertEqual(error.exception.code, 401)
        request = Request(url, headers={"Authorization": "Bearer fixture"})
        post.return_value = {"ok": True, "signed": signed(state="revoked")}
        with self.assertRaises(HTTPError) as error:
            urlopen(request)
        self.assertEqual(error.exception.code, 402)
        self.assertEqual(json.load(error.exception)["code"], "LICENSE_SUSPENDED")
        post.return_value = {"ok": True, "signed": signed(entitlements={"products": ["core", "pulse"]})}
        with urlopen(request) as response:
            payload = json.load(response)
        self.assertEqual(payload["api_version"], "1")
        self.assertEqual([a["id"] for a in payload["switcher"]["entitled_apps"]], ["core", "pulse", "admin"])
        for key in IDS:
            with urlopen(base + "/repo-icons/" + key + ".svg") as response:
                self.assertEqual(response.headers.get_content_type(), "image/svg+xml")

    @patch("blasto_node.licensing._post")
    def test_browser_session_owner_sees_every_app(self, post):
        self.enterContext(patch.dict(os.environ, **ENV, CORE_API_TOKEN="fixture", BLASTO_INVITE_CODES="TEST",
                                     BLASTO_LICENSE_KEY="issued-key", LICENSE_ED25519_PUBLIC_KEY=PUBLIC,
                                     LICENSE_TENANT_ID="t1"))
        post.return_value = {"ok": True, "signed": signed(entitlements={"products": ["*"]})}
        base = serve(self, server(self.runner({"fake": agent("pass")}), port=0))
        password = "owner-password"
        setup = Request(base + "/auth/setup", data=json.dumps({
            "username": "chris", "password": password, "invite_code": "TEST", "setup_token": "fixture",
        }).encode(), headers={"Content-Type": "application/json", "Origin": base})
        with urlopen(setup) as response:
            cookie = response.headers.get("Set-Cookie").split(";")[0]
        request = Request(base + "/api/app-switcher", headers={"Cookie": cookie})
        with urlopen(request) as response:
            payload = json.load(response)
        self.assertEqual([a["id"] for a in payload["switcher"]["entitled_apps"]], IDS)
        bearer = Request(base + "/api/app-switcher", headers={"Authorization": "Bearer fixture"})
        with urlopen(bearer) as response:
            self.assertEqual([a["id"] for a in json.load(response)["switcher"]["entitled_apps"]], IDS)
