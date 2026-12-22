import contextlib
import io
import json
import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from test_daemon import DaemonTestCase
from test_runner import agent

from agent_foreman import sources
from agent_foreman.cli import main
from agent_foreman.models import load_config, load_tasks

SECRET = "s3cret-token"


class ServerTestCase(DaemonTestCase):
    def setUp(self):
        super().setUp()
        env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_TOKEN", "GH_TOKEN")}
        patch = mock.patch.dict(os.environ, {**env, "NO_PROXY": "*", "no_proxy": "*"}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.pages = {}  # path -> body, or an int for an error status, or a redirect target
        self.requests = []  # (path, headers, response status)
        self.url = self.serve()

    def serve(self):
        case = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                page = case.pages.get(self.path.partition("?")[0], 404)
                body, headers = b"", {}
                if isinstance(page, int):
                    status = page
                elif page.startswith("http"):
                    status, headers = 302, {"Location": page}
                else:
                    etag = f'"{sources.digest(page)}"'
                    status = 304 if self.headers["If-None-Match"] == etag else 200
                    headers = {"ETag": etag}
                    body = page.encode() if status == 200 else b""
                case.requests.append((self.path, self.headers, status))
                self.send_response(status)
                for item in {"Content-Length": str(len(body)), **headers}.items():
                    if status != 304 or item[0] != "Content-Length":
                        self.send_header(*item)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def statuses(self):
        return [status for _, _, status in self.requests]

    def cli(self, *args):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = main(args)
        return code, output.getvalue()


class UrlTests(ServerTestCase):
    def test_normalize_url(self):
        raw = "https://raw.githubusercontent.com/OWNER/REPO/main/specs/tasks.json"
        for url in (
            "https://github.com/OWNER/REPO/blob/main/specs/tasks.json",
            "http://github.com/OWNER/REPO/blob/main/specs/tasks.json?plain=1#L3",
            "https://github.com/OWNER/REPO/raw/main/specs/tasks.json",
            raw,
        ):
            self.assertEqual(sources.normalize_url(url), raw)
        for url in ("https://example.com/a/b/blob/main/x", "https://github.com/OWNER/REPO"):
            self.assertEqual(sources.normalize_url(url), url)

    def test_token_is_only_sent_to_github_over_https(self):
        def header(url):
            return sources._request(sources.normalize_url(url)).get_header("Authorization")

        github = "https://github.com/OWNER/REPO/blob/main/t.json"
        self.assertIsNone(header(github))
        with mock.patch.dict(os.environ, GITHUB_TOKEN="machine"):
            self.assertEqual(sources._request(github, github_token=SECRET).get_header("Authorization"),
                             f"Bearer {SECRET}")
            self.assertIsNone(sources._request("https://example.com/x", github_token=SECRET)
                              .get_header("Authorization"))
        for name in ("GH_TOKEN", "GITHUB_TOKEN"):
            with mock.patch.dict(os.environ, {name: f"{SECRET}\n"}):
                for url in (github, "https://raw.githubusercontent.com/OWNER/REPO/main/t.json"):
                    self.assertEqual(header(url), f"Bearer {SECRET}")
                for url in (
                    "http://raw.githubusercontent.com/OWNER/REPO/main/t.json",
                    "https://github.com.example.com/x",
                    "https://github.com@example.com/x",
                    "https://example.com/github.com",
                    f"{self.url}/x",
                ):
                    self.assertIsNone(header(url), url)

    def test_token_is_not_forwarded_by_redirects(self):
        other = self.serve()
        self.pages = {"/from": f"{other}/to", "/to": "[]"}
        with mock.patch.object(sources, "_github_token", return_value=SECRET):
            self.assertEqual(load_tasks(f"{self.url}/from"), [])
        sent = [(path, headers["Authorization"]) for path, headers, _ in self.requests]
        self.assertEqual(sent, [("/from", f"Bearer {SECRET}"), ("/to", None)])

    def test_errors_do_not_reveal_credentials(self):
        host = self.url.removeprefix("http://")
        for url in (f"{self.url}/x?token={SECRET}", f"{self.url}/a b?token={SECRET}",
                    f"http://user:{SECRET}@{host}/x"):
            with self.assertRaises(sources.SourceError) as caught:
                sources.fetch(url)
            self.assertNotIn(SECRET, str(caught.exception))
        # http.client quotes an invalid header value in its error.
        with (mock.patch.object(sources, "_github_token", return_value=f"{SECRET}\nx"),
              self.assertRaises(sources.SourceError) as caught):
            sources.fetch(f"{self.url}/x")
        self.assertNotIn(SECRET, str(caught.exception))


class CliUrlTests(ServerTestCase):
    def publish(self, *prompts):
        self.pages["/tasks.json"] = json.dumps([{"id": p, "prompt": p} for p in prompts])
        self.pages["/queue.json"] = json.dumps(self.config({"a": agent("open('new', 'w')")}))
        return ("-c", f"{self.url}/queue.json", "-t", f"{self.url}/tasks.json")

    def test_plan_and_run(self):
        args = self.publish("T1")
        self.assertEqual(list(load_config(f"{self.url}/queue.json").providers), ["a"])
        for command in ("plan", "run"):
            code, output = self.cli(command, *args)
            self.assertEqual(code, 0, output)
            self.assertIn("T1", output)
        self.assertFalse(self.state.exists())  # previews do not even write the cache

        code, output = self.cli("run", "--execute", *args)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.status(), {"T1": "review"})

    def test_positional_and_config_sources(self):
        self.publish("T1")
        self.pages["/other.json"] = '[{"id": "OTHER", "prompt": "x"}]'
        config = json.loads(self.pages["/queue.json"])
        self.pages["/queue.json"] = json.dumps({**config, "tasks": f"{self.url}/tasks.json"})
        args = ("plan", "-c", f"{self.url}/queue.json")
        self.assertIn("T1", self.cli(*args)[1])
        self.assertIn("OTHER", self.cli(*args, f"{self.url}/other.json")[1])

    def test_cache_fallback_and_etag(self):
        args = self.publish("T1")
        self.cli("run", "--execute", *args)
        self.requests.clear()
        self.cli("plan", *args)
        self.assertEqual(self.statuses(), [200, 304])  # the config is always fetched

        self.pages["/tasks.json"] = 503
        code, output = self.cli("run", "--execute", *args)
        self.assertEqual(code, 0, output)
        self.assertIn("using the cached copy", output)
        [cache] = (self.state / "sources").iterdir()
        cache.write_text("{}")  # a damaged cache is ignored
        code, output = self.cli("plan", *args)
        self.assertEqual(code, 2)
        self.assertIn("503", output)


class WatchUrlTests(ServerTestCase):
    def publish(self, *prompts):
        self.pages["/tasks.json"] = json.dumps([{"id": p, "prompt": p} for p in prompts])

    def test_unchanged_url_is_polled_with_304(self):
        self.publish("T1")
        self.daemon(source=f"{self.url}/tasks.json", max_cycles=5).run()
        self.assertEqual(self.statuses(), [200, 304, 304, 304, 304])
        self.assertEqual((self.prompts(), self.archives()), (["T1"], []))

    def test_rolls_over_when_the_content_changes(self):
        self.publish("T1")

        def finished():
            if self.status() == {"T1": "review"}:
                self.publish("T2")
            return self.status() == {"T2": "review"}

        self.run_until(self.daemon(source=f"{self.url}/tasks.json"), finished)
        [archive] = self.archives()
        self.assertEqual(self.status(archive), {"T1": "review"})
        self.assertEqual(self.prompts(), ["T1", "T2"])
        self.assertEqual(self.statuses().count(200), 2)  # the cache survived the rollover

    def test_outage_uses_the_cache_and_recovers(self):
        self.publish("T1")
        source = f"{self.url}/tasks.json?token={SECRET}"
        self.daemon(source=source, quota_gate=lambda p, t: False, max_cycles=1).run()
        self.pages["/tasks.json"] = 500

        def finished():
            if self.status() == {"T1": "review"} and self.statuses().count(500) >= 2:
                self.publish("T2")
            return self.status() == {"T2": "review"}

        self.run_until(self.daemon(source=source), finished)
        log = self.log.read_text()
        self.assertIn("using the cached copy", log)
        self.assertNotIn(SECRET, log)

    def test_unusable_content_is_not_cached(self):
        self.publish("T1")
        source = f"{self.url}/tasks.json"
        self.daemon(source=source, max_cycles=1).run()
        self.pages["/tasks.json"] = "<html>try again later</html>"
        self.daemon(source=source, max_cycles=2).run()
        self.assertEqual((self.prompts(), self.archives()), (["T1"], []))
        [cache] = (self.state / "sources").iterdir()
        self.assertIn("T1", json.loads(cache.read_text())["text"])


if __name__ == "__main__":
    unittest.main()
