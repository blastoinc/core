import json
import os
import re
import shutil
import subprocess
import threading
import unittest
import urllib.request
from html.parser import HTMLParser
from unittest.mock import patch
from urllib.error import HTTPError

from test_runner import RepoTestCase, agent

from blasto_node import JobRecord, connections, i18n
from blasto_node.ui import HTML, LOGIN, server


def serve(case, httpd):
    env = patch.dict(os.environ, {"NO_PROXY": "*", "no_proxy": "*"})
    env.start()
    case.addCleanup(env.stop)
    thread = threading.Thread(target=httpd.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    case.addCleanup(thread.join, 2)
    case.addCleanup(httpd.server_close)
    case.addCleanup(httpd.shutdown)
    return f"http://127.0.0.1:{httpd.server_port}"


class ModelControlsTests(unittest.TestCase):
    def test_model_pickers_and_private_credentials(self):
        controls = {}

        class Controls(HTMLParser):
            def handle_starttag(self, tag, attrs):
                fields = dict(attrs)
                if "id" in fields:
                    controls[fields["id"]] = tag, fields

        Controls().feed(HTML)
        tag, attrs = controls["providerModel"]
        self.assertEqual(tag, "input")  # custom IDs as well as the suggested models
        self.assertEqual(controls[attrs["list"]][0], "datalist")
        self.assertEqual(controls["providerSpeed"][0], "select")
        self.assertEqual(controls["scheduleSpeed"][0], "select")
        self.assertIn("providerStatus", controls)
        self.assertEqual(controls["aiToken"][1]["type"], "password")
        self.assertEqual(controls["aiToken"][1]["autocomplete"], "off")
        self.assertEqual(controls["aiDisconnect"][0], "button")


class ConnectionFieldTests(unittest.TestCase):
    def edits(self, provider, cases):
        """Run the dialog code of the dashboard: saved secrets, saved details, typed values and what is sent or missing."""
        script = re.search(r" const readFields=.*?(?= const manual=)", HTML, re.S)[0]
        run = """
const t=(key,values)=>values.field,fieldLabel=(p,name)=>name
%s
console.log(JSON.stringify(%s.map(([kept,saved,typed])=>{
 const fields=%s.map(f=>({...f,kept:!!f.secret&&kept.includes(f.name),initial:saved[f.name]||'',
  input:{value:typed[f.name]??saved[f.name]??'',focus(){}}}))
 try{return readFields({provider:%s},fields)}catch(e){return e.message}
})))""" % (script, json.dumps([case[:3] for case in cases]), json.dumps(connections.CATALOG[provider]["fields"]),
                          json.dumps(provider))
        result = subprocess.run(["node", "-e", run], capture_output=True, text=True, check=True, timeout=30)
        for case, found in zip(cases, json.loads(result.stdout), strict=True):
            with self.subTest(provider=provider, case=case[:3]):
                self.assertEqual(found, case[3])

    @unittest.skipUnless(shutil.which("node"), "needs Node.js")
    def test_edit_jira_access_token(self):
        details = dict(site="acme.atlassian.net", email="a@example.com")
        self.edits("jira", (
            (["token"], {}, {}, dict(settings={})),
            (["token"], {}, dict(token="test_new"), dict(settings={}, credentials=dict(token="test_new"))),
            (["token"], {}, details, dict(settings=details)),
            (["token"], {}, dict(site=details["site"]), "email"),
            (["token"], {}, dict(email=details["email"]), "site"),
            (["token"], details, {}, dict(settings=details)),
            (["token"], details, dict(site="", email=""), "site"),
            ([], {}, dict(token="test_new"), "site"),
        ))

    @unittest.skipUnless(shutil.which("node"), "needs Node.js")
    def test_edit_keeps_server_address(self):
        """A Shopify or Zendesk connection saved without an address can use the one set on the server."""
        for provider, name in (("shopify", "domain"), ("zendesk", "subdomain")):
            own = {name: "own"}
            self.edits(provider, (
                (["token"], {}, {}, dict(settings={})),
                (["token"], {}, dict(token="test_new"), dict(settings={}, credentials=dict(token="test_new"))),
                (["token"], {}, own, dict(settings=own)),
                (["token"], own, {}, dict(settings=own)),
                (["token"], own, {name: ""}, name),
                ([], {}, dict(token="test_new"), name),
            ))


class PlainLanguageTests(unittest.TestCase):
    def test_labels(self):
        for lang, team, key in (("en", "Team & Permissions", "Connect with Key"),
                                ("es", "Equipo y permisos", "Conectar con clave")):
            catalog = i18n.CATALOGS[lang]
            self.assertEqual((catalog["team_permissions"], catalog["hub_manual"]), (team, key))
            for name, text in catalog.items():
                self.assertNotRegex(text, r"\b(RBAC|RPC|HMAC)\b", name)
        categories = {item["category"] for item in connections.CATALOG.values()}
        names = re.search(r"const categoryNames=\{(.*?)\n\}", HTML, re.S)[1]
        self.assertEqual(set(re.findall(r"'([^']+)':t\(", names)), categories)

    def test_node_setup_and_mail_transport_defaults(self):
        self.assertIn('href="https://blasto.dev/node/#add-machine"', HTML)
        for name in ("mac-arm64.dmg", "mac-x64.dmg", "windows-x64.exe", "linux-x64.AppImage", "linux-x64.deb"):
            self.assertIn("https://github.com/blastoinc/node-desktop/releases/latest/download/Blasto-Node-" + name, HTML)
        self.assertIn("defaultMailTransport", HTML)
        self.assertIn("config.transport||defaultMailTransport", HTML)

    def test_advanced_sections_start_closed(self):
        opened, inside = [], {}

        class Page(HTMLParser):
            def handle_starttag(self, tag, attrs):
                fields = dict(attrs)
                if tag == "details":
                    opened.append("open" in fields)
                if "id" in fields:
                    inside[fields["id"]] = bool(opened)
                    assert not any(opened), fields["id"]

            def handle_endtag(self, tag):
                if tag == "details":
                    opened.pop()

        Page().feed(HTML)
        self.assertEqual(opened, [])
        for control in ("cap", "presets", "mailSmtpHost", "identityApps", "coreVault", "opSetup",
                        "remoteStart", "workersAi", "voiceModels", "systemContext", "vRepo"):
            self.assertTrue(inside[control], control)
        for control in ("providerModel", "save", "mailProvider", "mailUsername", "users", "mfaPolicy",
                        "hubProviders", "accounts", "updateStart", "scheduleForm"):
            self.assertFalse(inside[control], control)


class DashboardTests(RepoTestCase):
    def test_unified_connections(self):
        self.assertIn('href="/auth/github/login"', LOGIN)
        self.assertIn('id="loginError"', LOGIN)
        self.assertIn('role="alert"', LOGIN)
        self.assertIn('aria-live="assertive"', LOGIN)
        self.assertIn("login-error", LOGIN)
        self.assertIn("showLoginError", LOGIN)
        self.assertIn("sso_denied", LOGIN)
        self.assertIn("ssoStatus==='denied'", LOGIN)
        self.assertIn('id="forgotToggle"', LOGIN)
        self.assertIn("Forgot password?", LOGIN)
        self.assertIn('id="verifyToggle"', LOGIN)
        self.assertIn('id="resetPassword"', LOGIN)
        self.assertIn("Reset password", LOGIN)
        self.assertIn('id="resetRequest" hidden', LOGIN)
        self.assertIn('id="resetConfirm" hidden', LOGIN)
        self.assertIn('id="verifyEmail" hidden', LOGIN)
        self.assertIn("Already have a code?", LOGIN)
        self.assertIn("Resend code", LOGIN)
        self.assertIn("showAuthView", LOGIN)
        self.assertNotIn('id="recovery"', LOGIN)
        self.assertNotIn('<details hidden id="recovery">', LOGIN)
        self.assertEqual(LOGIN.count('data-action="recovery"'), 2)
        self.assertIn("forgot-password", LOGIN)
        self.assertIn("reset-password", LOGIN)
        self.assertNotIn("withTurnstile($('resetConfirm')", LOGIN)
        self.assertIn("request('/api/auth/reset-password',{token:", LOGIN)
        self.assertIn('id="mfaError"', HTML)
        self.assertIn('aria-live="assertive"', HTML)
        self.assertEqual(HTML.count('id="connectionForm"'), 1)
        for control in ("category", "connectionSearch", "accountLabel", "connectionProjects",
                        "defaultAccount", "connectionOAuth", "secretName"):
            self.assertIn(f'id="{control}"', HTML)
        for text in ("connections/catalog", "API Key / Token", "Set default", "masked_preview"):
            self.assertIn(text, HTML)
        # One provider picker. Saved keys and custom connections sit below it in the same card.
        hub = HTML[HTML.index('<article id="blastoHub">'):HTML.index("</article>", HTML.index('<article id="blastoHub">'))]
        self.assertEqual(hub.count("<h2>"), 1)
        order = [hub.index(f'id="{i}"') for i in ("hubAccounts", "hubFilter", "hubProviders", "vault", "hubNew",
                                                  "newSecret", "newConnection", "accounts", "hubDialog", "hubAccountId")]
        self.assertEqual(order, sorted(order))
        self.assertIn("row.className='provider'", HTML)
        self.assertIn(".provider .identity,.provider .action-group{flex:1 1 100%}", HTML)
        markup = re.sub(r"<(style|script)\b.*?</\1>", "", HTML, flags=re.S)
        markup = re.sub(r'\b(id|name|class|for|data-[\w-]+)="[^"]*"', "", markup)
        for word in ("RBAC", "RPC", "HMAC", "Vault", "OAuth"):
            self.assertNotIn(word, markup)
        for legacy in ('id="pat"', "github/connect", "github/status", "openrouter/status", "openrouter/oauth"):
            self.assertNotIn(legacy, HTML)

    def test_dashboard(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        runner = self.runner({"a": agent("pass")})
        url = serve(self, server(runner, port=0))
        prompt = "# Fix signup\nAdd a regression test."
        job = JobRecord("T", "S", prompt, status="needs_human", human_question={"question": "why?"})
        runner.state.save(job)
        (runner.state.job_dir("T") / "report.md").write_text("memo")

        def request(path, **data):
            body = json.dumps(data).encode() if data else None
            req = urllib.request.Request(url + path, body, {"Content-Type": "application/json", "Authorization": "Bearer offline-test"})
            with urllib.request.urlopen(req, timeout=3) as response:
                if path == "/":
                    return response.read()
                if path == "/api/events":
                    return response.readline()
                return json.load(response)

        self.assertIn(b"Blasto Core", request("/"))
        state = request("/api/state")
        self.assertEqual(state["counts"]["needs_human"], 1)
        self.assertEqual(state["jobs"][0]["title"], "Fix signup")
        self.assertTrue(request("/api/events").startswith(b"data:"))
        detail = request("/api/jobs/T")
        self.assertEqual(detail["title"], "Fix signup")
        self.assertEqual(detail["prompt"], prompt)
        self.assertEqual(detail["report"], "memo")
        request("/api/jobs/T/answer", answer="because")
        self.assertEqual(request("/api/jobs/T")["status"], "waiting")
        request("/api/jobs/T/append", text="more")
        self.assertEqual(request("/api/jobs/T")["additions"][0]["text"], "more")
        runner.state.save(JobRecord("T", "S", "prompt", status="running"))
        with self.assertRaises(HTTPError) as caught:
            request("/api/jobs/T/append", text="late")
        self.assertEqual(caught.exception.code, 409)
        for action in ("pause", "resume"):
            request("/api/control", action=action)
            self.assertEqual(request("/api/state")["paused"], action == "pause")
