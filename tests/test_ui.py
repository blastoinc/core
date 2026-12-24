import json
import os
import threading
import unittest
import urllib.request
from html.parser import HTMLParser
from unittest.mock import patch
from urllib.error import HTTPError

from test_runner import RepoTestCase, agent

from blasto_node import JobRecord
from blasto_node.ui import HTML, LOGIN, server


def serve(case, httpd, *, verify_safety=False):
    settings = {"NO_PROXY": "*", "no_proxy": "*"}
    if not verify_safety:
        settings["BLASTO_CORE_SAFETY_REQUIRED"] = "false"
    env = patch.dict(os.environ, settings)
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
