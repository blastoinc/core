"""Control plane self-update: release check, trigger authorization, install and restart."""

import json
import os
import re
import subprocess
import sys
import threading
import unittest
from argparse import Namespace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import agent
from test_sources import ServerTestCase
from test_ui import serve

from blasto_node import __version__, auth, cli, updater
from blasto_node.ui import HTML, server

SECRET = "offline-secret"
CLOUDFLARE = Path(__file__).parents[1] / "cloudflare/src"


class SelfUpdateTests(ServerTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, BLASTO_INVITE_CODES="TEST", CORE_API_TOKEN="offline-test", GITHUB_TOKEN=SECRET))
        self.enterContext(patch.object(updater, "API", self.url))
        self.enterContext(patch.object(updater, "repository", return_value="team/project"))
        # Nothing here may reach the real pip or git.
        self.started = threading.Event()  # installs begin on a background thread
        self.install = self.enterContext(patch.object(
            updater.SelfUpdater, "install", side_effect=lambda tag: self.started.set()))
        self.release("v999.0.0")
        self.local = self.runner({"fake": agent("pass")})
        self.dashboard = serve(self, server(self.local, port=0))

    def release(self, tag):
        self.pages["/repos/team/project/releases/latest"] = json.dumps({"tag_name": tag})

    def api(self, path, data=None, token="offline-test", cookie=""):
        headers = {"Content-Type": "application/json", "Cookie": cookie}
        if token:
            headers["Authorization"] = "Bearer " + token
        body = None if data is None else json.dumps(data).encode()
        with urlopen(Request(f"{self.dashboard}/api/{path}", body, headers), timeout=5) as response:
            return json.load(response)

    def rejected(self, status, *args, **kwargs):
        with self.assertRaises(HTTPError) as caught:
            self.api(*args, **kwargs)
        caught.exception.close()
        self.assertEqual(caught.exception.code, status)

    def test_check(self):
        result = self.api("update/check")
        self.assertEqual(result["current_version"], __version__)
        self.assertEqual(result["latest_version"], "999.0.0")
        self.assertTrue(result["update_available"])
        self.assertEqual(result["release_url"], "https://github.com/team/project/releases/tag/v999.0.0")
        self.assertNotIn(SECRET, json.dumps([result, self.api("update/status")]))

        self.release("v" + __version__)
        self.assertTrue(self.api("update/check")["update_available"])  # cached
        self.assertFalse(self.api("update/check?refresh=1")["update_available"])
        self.pages["/repos/team/project/releases/latest"] = 404
        self.assertIn("No releases", self.api("update/check?refresh=1")["message"])
        self.pages["/repos/team/project/releases/latest"] = 500
        result = self.api("update/check?refresh=1")
        self.assertIn("HTTP 500", result["error"])
        self.assertFalse(result["update_available"])

    def test_trigger_requires_admin(self):
        node = self.api("nodes/tokens", {})["token"]
        for token in ("", "invalid", node):
            for args in (("update", {}), ("update/check",), ("update/status",)):
                self.rejected(401, *args, token=token)
        self.install.assert_not_called()
        self.assertEqual(self.api("update", {})["state"], "running")
        self.assertTrue(self.started.wait(5))
        self.install.assert_called_once_with("v999.0.0")
        self.rejected(409, "update", {})  # already running
        self.install.assert_called_once()

    def owner_cookie(self):
        data = dict(username="owner", password="owner-password", invite_code="TEST", setup_token="offline-test")
        headers = {"Content-Type": "application/json", "Origin": self.dashboard}
        with urlopen(Request(self.dashboard + "/auth/setup", json.dumps(data).encode(), headers), timeout=5) as r:
            return r.headers["Set-Cookie"].split(";")[0]

    def test_trigger_with_browser_session(self):
        cookie = self.owner_cookie()
        self.rejected(401, "update", {}, token="", cookie="foreman=other")
        self.api("update", {}, token="", cookie=cookie)
        self.assertTrue(self.started.wait(5))
        self.install.assert_called_once()

    def test_signed_out_dashboard_cannot_update(self):
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN=""))
        self.rejected(401, "update/check", token="")
        self.rejected(401, "update", {}, token="")
        self.install.assert_not_called()

    def test_nothing_to_install(self):
        self.release("v" + __version__)
        self.rejected(409, "update", {})
        self.rejected(404, "update/unknown")
        self.install.assert_not_called()


class InstallTests(ServerTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(updater, "ROOT", self.tmp))
        self.enterContext(patch.object(updater, "repository", return_value="team/project"))
        self.command = self.enterContext(patch("blasto_node.updater.subprocess.run"))
        self.command.return_value = SimpleNamespace(stdout="999.0.0\n")
        self.marker = self.tmp / "update-state/updated"
        self.installed = MagicMock()
        self.updates = updater.SelfUpdater(self.marker, self.installed)

    def test_pip(self):
        self.updates.install("v999.0.0")
        self.assertEqual(self.command.call_args_list[0].args[0],
                         updater.pip_command("team/project", "v999.0.0"))
        self.installed.assert_called_once_with()
        self.assertEqual(self.updates.status()["state"], "restarting")
        # The restarted process reports the outcome once.
        self.assertEqual(updater.SelfUpdater(self.marker, None).status()["state"], "succeeded")
        self.assertEqual(updater.SelfUpdater(self.marker, None).status()["state"], "idle")

    def test_git_checkout(self):
        (self.tmp / ".git").mkdir(exist_ok=True)
        self.updates.install("v999.0.0")
        self.assertEqual(self.command.call_args_list[0].args[0], ["git", "-C", str(self.tmp), "pull", "--ff-only"])
        self.installed.assert_called_once_with()

    def test_failure_keeps_running(self):
        self.command.side_effect = subprocess.CalledProcessError(1, ["git", SECRET])
        self.updates.install("v999.0.0")
        status = self.updates.status()
        self.assertEqual(status["state"], "failed")
        self.assertNotIn(SECRET, json.dumps(status))
        self.command.side_effect = None
        self.command.return_value.stdout = __version__
        self.updates.install("v999.0.0")
        self.assertIn("Still at", self.updates.status()["message"])
        self.installed.assert_not_called()
        self.assertFalse(self.marker.exists())


class RestartTests(ServerTestCase):
    def test_ui_command_restarts_after_shutdown(self):
        runner = self.runner({"fake": agent("pass")})
        httpd = server(runner, port=0)
        httpd.restarting = True
        # Called by serve_forever once it is running. shutdown() needs another thread.
        stop = threading.Thread(target=httpd.shutdown)
        httpd.service_actions = lambda: stop.ident or stop.start()
        args = Namespace(command="ui", host="127.0.0.1", port=0)
        with patch.object(cli.ui, "server", return_value=httpd):
            self.assertEqual(cli._dispatch(args, runner), updater.RESTART)
        stop.join()
        self.assertEqual(httpd.fileno(), -1)  # the port is free for the new process

    def test_restart_keeps_arguments(self):
        with patch("blasto_node.updater.os.execv") as execv, \
                patch.object(sys, "orig_argv", ["python", "-m", "blasto_node", "ui", "--port", "9"]):
            updater.restart()
        execv.assert_called_once_with(
            sys.executable, [sys.executable, "-m", "blasto_node", "ui", "--port", "9"])


class VersionTests(unittest.TestCase):
    def test_order(self):
        parse = updater.parse_version
        self.assertGreater(parse("v0.10.0"), parse("0.9.9"))
        self.assertEqual(parse("1.2"), parse("v1.2.0"))
        for text in ("nightly", "1.0-rc1", "v1 --pre", ""):
            self.assertIsNone(parse(text))

    def test_cloudflare(self):
        source = (CLOUDFLARE / "update.ts").read_text()
        self.assertEqual(re.search(r'VERSION = "(.*?)"', source)[1], __version__)
        # Authorization comes before every update route.
        handler = source[source.index("async handle("):]
        self.assertLess(handler.index("if (!admin)"), handler.index("/api/update"))
        self.assertIn("CORE_RELEASES_TOKEN", source)
        self.assertNotIn("res = await github(path)", source)

    def test_dashboard(self):
        for item in ("Update Control Plane", "updateBadge", "updateHint", "update/status"):
            self.assertIn(item, HTML)


if __name__ == "__main__":
    unittest.main()
