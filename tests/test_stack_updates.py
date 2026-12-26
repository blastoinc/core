"""Updates of an installed stack: what the installer reports, what Core passes on and who may ask."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from test_runner import agent
from test_sources import ServerTestCase
from test_ui import serve

from blasto_node.stack_updates import PATH, StackUpdates
from blasto_node.ui import server

INSTALLED = dict(installed="1.0.0", target="on-premise", undo="")
AGENT = dict(INSTALLED, agent=True, offered="1.1.0", state="idle", step="", problem="", handled="")


class StackUpdateTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000000
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "state" / "stack_updates.json"
        self.stack = StackUpdates(self.path, lambda: self.now)

    def call(self, method, path="", data=None, service=True, lang="en"):
        return self.stack.handle(method, PATH + path, data, service, lang)

    def report(self, **values):
        return self.call("POST", "/report", AGENT | values)[1]

    def view(self):
        return self.call("GET")[1]

    def test_core_without_an_installer(self):
        self.assertEqual(self.call("GET"), (200, dict(known=False)))
        self.assertEqual(self.call("POST", data=dict(action="update")), (200, dict(known=False)))
        for method, path in (("DELETE", ""), ("PUT", ""), ("POST", "/settings"), ("GET", "/report"), ("GET", "/other")):
            self.assertEqual(self.call(method, path)[0], 404)

    def test_only_the_installer_reports(self):
        self.assertEqual(self.call("POST", "/report", AGENT, service=False)[0], 403)
        for wrong in (dict(installed="latest"), dict(target="<b>"), dict(offered="v2"), dict(state="done"), dict(step="rm"),
                      dict(problem="text"), dict(handled="<b>"), dict(installed=None)):
            self.assertEqual(self.call("POST", "/report", AGENT | wrong)[0], 400, wrong)
        self.assertFalse(self.path.exists())

    def test_request_runs_once(self):
        self.report()
        view = self.call("POST", data=dict(action="update"))[1]
        self.assertEqual((view["requested"], view["available"], view["connected"]), ("update", True, True))
        self.assertEqual(self.call("POST", data=dict(action="check"))[0], 409)
        request = self.report()["request"]
        self.assertEqual(request["action"], "update")
        self.assertIsNone(self.report(state="updating", step="core", handled=request["id"])["request"])
        self.assertEqual(self.call("POST", data=dict(action="undo"))[0], 409)
        self.report(installed="1.1.0", undo="1.0.0", handled=request["id"])
        code, refused = self.call("POST", data=dict(action="update"), lang="es")
        self.assertEqual((code, refused["error"]), (409, "Ya tiene la versión más reciente."))
        self.assertEqual(self.call("POST", data=dict(action="undo"))[1]["requested"], "undo")
        self.assertEqual(self.call("POST", data=dict(action="remove"))[0], 400)

    def test_old_requests_and_silent_computers(self):
        self.report()
        self.call("POST", data=dict(action="update"))
        self.now += 721
        self.assertFalse(self.view()["connected"])
        self.assertEqual(self.call("POST", data=dict(action="update"))[0], 409)
        self.now += 2880
        self.assertIsNone(self.report()["request"])
        self.assertEqual(self.view()["requested"], "")

    def test_automatic_is_off_until_somebody_turns_it_on(self):
        self.assertFalse(self.report()["automatic"])
        self.assertEqual(self.call("PUT", "/settings", dict(automatic="yes"))[0], 400)
        self.assertTrue(self.call("PUT", "/settings", dict(automatic=True))[1]["automatic"])
        self.call("POST", "/report", INSTALLED)
        view = self.view()
        self.assertEqual((view["automatic"], view["offered"], view["connected"]), (True, "1.1.0", True))
        self.call("POST", "/report", INSTALLED | dict(agent=False))
        self.assertFalse(self.view()["connected"])

    def test_emergency_stop_cancels_requests_and_holds_automatic_updates(self):
        for who in ("owner", "ann"):
            for paused in (True, False):
                self.stack.stops = lambda user: (False, 0)
                self.report()
                self.call("PUT", "/settings", dict(automatic=True))
                self.stack.handle("POST", PATH, dict(action="update"), False, "en", "ann")
                self.now += 10
                self.stack.stops = lambda user, stopped=(paused, self.now - 5): stopped if user == who else (False, 0)
                self.assertEqual(self.report(), dict(request=None, automatic=not (paused and who == "owner")))
        # A request from after the stop is a new decision.
        self.stack.handle("POST", PATH, dict(action="update"), False, "en", "ann")
        self.assertEqual(self.report()["request"]["action"], "update")

    def test_equal_reports_are_not_saved_each_time(self):
        self.report()
        saved = self.path.read_text()
        self.now += 60
        self.report()
        self.assertEqual(self.path.read_text(), saved)
        self.now += 300
        self.report()
        self.assertNotEqual(self.path.read_text(), saved)
        self.assertTrue(StackUpdates(self.path, lambda: self.now).handle("GET", PATH, None, False, "en")[1]["connected"])


class StackRouteTests(ServerTestCase):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, BLASTO_INVITE_CODES="TEST", CORE_API_TOKEN="offline-test"))
        self.dashboard = serve(self, server(self.runner({"fake": agent("pass")}), port=0))

    def api(self, method, path="", data=None, token="offline-test", base=PATH):
        headers = {"Content-Type": "application/json"} | ({"Authorization": "Bearer " + token} if token else {})
        body = None if data is None else json.dumps(data).encode()
        try:
            with urlopen(Request(f"{self.dashboard}{base}{path}", body, headers, method=method), timeout=5) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            with error:
                return error.code, json.load(error)

    def test_routes(self):
        self.assertEqual(self.api("GET", token="")[0], 401)
        self.assertEqual(self.api("POST", "/report", AGENT, token="wrong")[0], 401)
        self.assertEqual(self.api("GET"), (200, dict(known=False)))
        self.assertEqual(self.api("POST", "/report", AGENT), (200, dict(request=None, automatic=False)))
        self.assertTrue(self.api("PUT", "/settings", dict(automatic=True))[1]["automatic"])
        self.assertEqual(self.api("POST", data=dict(action="update"))[1]["requested"], "update")
        self.assertEqual(self.api("POST", "/report", AGENT)[1]["request"]["action"], "update")

    def test_emergency_stop(self):
        self.api("POST", "/report", AGENT)
        self.api("PUT", "/settings", dict(automatic=True))
        self.api("POST", data=dict(action="update"))
        self.assertEqual(self.api("POST", "/kill-switch/pause", dict(scope="tenant"), base="/api/trust")[0], 200)
        self.assertEqual(self.api("POST", data=dict(action="update"))[0], 409)
        self.assertEqual(self.api("PUT", "/settings", dict(automatic=True))[0], 409)
        self.assertEqual(self.api("POST", "/kill-switch/resume", dict(scope="tenant", reason="checked"), base="/api/trust")[0], 200)
        # The computer never asked during the stop, and still the request is gone.
        self.assertEqual(self.api("POST", "/report", AGENT)[1], dict(request=None, automatic=True))


if __name__ == "__main__":
    unittest.main()
