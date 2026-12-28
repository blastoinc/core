import json
import os
import secrets
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.error import HTTPError

from test_runner import EDIT, RepoTestCase, agent
from test_ui import serve

from blasto_node import JobRecord
from blasto_node.cli import build_parser
from blasto_node.fleet import Worker, request_json
from blasto_node.providers.base import TaskSecrets
from blasto_node.pulls import check_pr_url, pr_body
from blasto_node.ui import server

PR = "https://github.com/team/demo/pull/7"


class GitHub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.headers_seen.append(self.headers)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(self.server.pulls).encode())

    def do_POST(self):
        self.server.requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        if self.server.fail:
            self.send_error(422, self.headers["Authorization"])
            return
        self.server.pulls.append({"html_url": PR})
        self.send_response(201)
        self.end_headers()
        self.wfile.write(json.dumps(self.server.pulls[0]).encode())


class AutoPRTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        self.secret = secrets.token_hex()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin", GH_TOKEN="", GITHUB_TOKEN=""))
        self.remote = self.tmp / "team/demo.git"
        self.git("init", "--bare", str(self.remote))
        self.git("remote", "add", "origin", "git@github.com:team/demo.git")
        self.enterContext(patch("blasto_node.pulls.ORIGIN", self.tmp.as_uri()))
        self.github = HTTPServer(("127.0.0.1", 0), GitHub)
        self.github.requests = []
        self.github.headers_seen = []
        self.github.pulls = []
        self.github.fail = False
        self.enterContext(patch("blasto_node.pulls.API", serve(self, self.github)))
        self.base = serve(self, server(self.runner({"fake": agent("pass")}), port=0)) + "/api/"
        self.token = self.api("nodes/tokens", {})["token"]
        self.api("config", {"providers": {"grok": {}}}, method="PUT")

    def api(self, path, data=None, token="admin", method=None):
        return request_json(self.base + path, token, data, method)

    def connect(self):
        self.api("connections", {"provider": "github", "account_label": "tester",
                                 "env": {"GITHUB_TOKEN": self.secret}})

    def worker(self, *flags, **local):
        config = self.tmp / "local.json"
        config.write_text(json.dumps(self.config({"grok": agent(EDIT)}, **local)))
        args = build_parser().parse_args([
            "worker", "--control-plane", "https://example.org", "--token", self.token,
            "--local-config", str(config), "--node-id", "node", "--execute", *flags,
        ])
        worker = Worker(args)
        worker.base = self.base
        worker.reload()
        self.addCleanup(worker.pool.shutdown)
        return worker

    def submit(self, worker):
        self.api("tasks/submit", {"id": "fix", "prompt": "  Fix tests  \nMore details"})
        worker.tick()
        future, _, _ = next(iter(worker.active.values()))
        future.result(timeout=10)
        worker.tick()
        job = self.api("jobs/fix")
        self.assertEqual("review", job["status"])
        self.assertIn("tracked.txt", job["patch"])
        return job

    def test_default_on(self):
        self.connect()
        worker = self.worker()
        self.assertTrue(worker.runner.config.coordinator.auto_pr)
        self.assertFalse(worker.runner.config.coordinator.auto_merge)
        job = self.submit(worker)
        self.assertEqual(PR, job.get("pr_url"), job)
        self.assertTrue(self.git("branch", cwd=self.remote))
        self.assertTrue(self.github.requests)

    def test_publish_and_retry(self):
        self.connect()
        self.api("config", {"providers": {"grok": {}}, "coordinator": {"auto_pr": True}}, method="PUT")
        worker = self.worker()
        with patch("subprocess.run", wraps=subprocess.run) as run:
            job = self.submit(worker)
        self.assertNotIn(self.secret, str([c.args for c in run.call_args_list]))
        self.assertEqual(PR, job.get("pr_url"), job)
        self.assertEqual(PR, self.api("state")["jobs"][0]["pr_url"])
        self.assertEqual("blasto/fix", job["branch"])
        self.assertEqual("changed\n", self.git("show", "blasto/fix:tracked.txt", cwd=self.remote))
        self.assertEqual(self.git("rev-parse", "HEAD"), self.git("rev-parse", "blasto/fix^", cwd=self.remote))
        self.assertIn("Fix tests\n\nBlasto-Task: fix", self.git("log", "-1", "--format=%B", "blasto/fix", cwd=self.remote))
        self.assertIs(self.github.requests[0]["draft"], False)
        self.assertEqual("blasto/fix", self.github.requests[0]["head"])
        self.assertEqual("Fix tests", self.github.requests[0]["title"])
        body = self.github.requests[0]["body"]
        self.assertIn("## Request\n\n> Fix tests  \n> More details", body)
        self.assertIn("## Changed files (3)", body)
        for line in ("- `tracked.txt` (+1 -1)", "- `blob.bin` (binary)", "- `sub/new file.txt` (+"):
            self.assertIn(line, body)
        self.assertIn("Blasto task `fix` · Agent: grok", body)
        headers = self.github.headers_seen[0]
        self.assertEqual("Bearer " + self.secret, headers["Authorization"])
        self.assertEqual("blasto-node/0.2.5", headers["User-Agent"])
        self.api("jobs/fix/delete", {})
        retry = self.submit(worker)
        self.assertEqual(PR, retry.get("pr_url"), retry)
        self.assertEqual(1, len(self.github.requests))
        self.assert_repo_untouched()

    def test_agent_summary(self):
        self.connect()
        self.api("config", {"providers": {"claude": {}}}, method="PUT")
        say = EDIT.replace("sys.argv[1]", "'new'") + """
import json
for text in ("Looking around", "Fixed the tests with " + %r):
    print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}))
print(json.dumps({"type": "result", "result": "Fixed the tests with " + %r}))
""" % (self.secret, self.secret)
        config = self.tmp / "local.json"
        worker = self.worker()
        config.write_text(json.dumps(self.config({"claude": {
            "command": [sys.executable, "-c", say], "options": {"stream_json": True}}})))
        worker.reload()
        self.submit(worker)
        body = self.github.requests[0]["body"]
        self.assertTrue(body.startswith("## Summary\n\nFixed the tests with [REDACTED]\n\n## Request"), body)

    def test_flag_env_and_collision(self):
        os.environ["GH_TOKEN"] = self.secret
        self.git("push", str(self.remote), "HEAD:refs/heads/blasto/fix")
        job = self.submit(self.worker("--auto-pr", coordinator={"auto_pr": False}))
        self.assertEqual("blasto/fix-2", job.get("branch"), job)
        self.assertEqual("original\n", self.git("show", "blasto/fix:tracked.txt", cwd=self.remote))

    def test_failure(self):
        os.environ["GITHUB_TOKEN"] = self.secret
        self.github.fail = True
        job = self.submit(self.worker(coordinator={"auto_pr": True}))
        self.assertIn("422", job["pr_error"])
        self.assertNotIn(self.secret, json.dumps(job))

    def test_push_error_does_not_disclose_token(self):
        os.environ["GH_TOKEN"] = self.secret
        hook = self.remote / "hooks/pre-receive"
        hook.write_text('#!/bin/sh\necho "$CORE_GIT_TOKEN" >&2\nexit 1\n')
        hook.chmod(0o700)
        job = self.submit(self.worker("--auto-pr"))
        self.assertIn("git push failed", job["pr_error"])
        self.assertNotIn(self.secret, json.dumps(job))
        self.assertFalse(self.github.requests)

    def test_skip(self):
        worker = self.worker("--auto-pr")
        record = JobRecord("test", "default", "test", status="review")
        with (patch.object(worker.runner, "run_task", return_value=record),
              patch("blasto_node.fleet.open_pr") as publish,
              patch.object(worker, "api", return_value={"env": {}}) as api):
            for kind in ("research", "plan", "code"):
                with patch("blasto_node.ui.artifacts", return_value={"patch": "" if kind == "code" else "patch"}):
                    job = {"id": kind, "kind": kind, "prompt": "test", "lease_id": "lease"}
                    worker.execute(job, worker.runner, threading.Event())
                    api.assert_called_with("nodes/secrets", {"lease_id": "lease", "task_id": kind})
            publish.assert_not_called()

    def test_job_uses_its_owners_language(self):
        worker = self.worker()
        record = JobRecord("test", "default", "test", status="review")
        for language in ("es", None):
            reply = {"env": {}} | ({"language": language} if language else {})
            with (patch.object(worker.runner, "run_task", return_value=record) as run,
                  patch("blasto_node.ui.artifacts", return_value={"patch": ""}),
                  patch.object(worker, "api", return_value=reply)):
                worker.execute({"id": "say", "kind": "plan", "prompt": "test", "lease_id": "lease"},
                               worker.runner, threading.Event())
            self.assertEqual(run.call_args.kwargs["secrets"].language, language)

    def test_credentials(self):
        path = "nodes/secrets"
        data = {"task_id": "fix"}
        for token in ("", "invalid", "admin", self.token):
            with self.assertRaises(HTTPError) as error:
                self.api(path, data, token)
            self.assertIn(error.exception.code, (401, 403))
        self.worker()
        self.connect()
        with self.assertRaises(HTTPError) as error:
            self.api(path, data, self.token)
        self.assertIn(error.exception.code, (401, 403))
        self.api("tasks/submit", {"id": "fix", "spec": "Fix tests"})
        lease = self.api("nodes/node/claim", {}, self.token)
        data["lease_id"] = lease["lease_id"]
        self.assertEqual(self.secret, self.api(path, data, self.token)["env"]["GITHUB_TOKEN"])
        self.assertNotIn(self.secret, json.dumps(self.api("connections")))
        with self.assertRaises(HTTPError):
            self.api("nodes/github-token", token=self.token)
        self.api("nodes/node/revoke", {})
        with self.assertRaises(HTTPError) as error:
            self.api(path, data, self.token)
        self.assertEqual(401, error.exception.code)

    def test_reject_unsafe_links(self):
        for url in ("javascript:alert(1)", PR.replace("https:", "http:"), PR.replace(".com", ".com.example")):
            with self.assertRaises(ValueError):
                check_pr_url(url)


class PRBodyTests(unittest.TestCase):
    NUMSTAT = b"2\t1\tapp.py\0-\t-\tlogo.png\0"

    def body(self, prompt="Add a footer", said=("Added the footer.",), numstat=NUMSTAT, secrets=None, language=None, **job):
        record = JobRecord("t1", "default", prompt, provider="claude", model="opus")
        credentials = TaskSecrets(secrets or {})
        credentials.language = language
        events = [dict(type="message", provider="claude", summary=text, data={"type": "text"}) for text in said]
        # Another agent's words and the runner's own closing event are not the summary.
        events.insert(0, dict(type="message", provider="codex", summary="Ran out of quota", data={"type": "text"}))
        events.append(dict(type="result", provider="claude", summary="review", data={}))
        return pr_body({"id": "t1", "prompt": prompt, **job}, record, events, numstat, credentials)

    def test_sections_in_both_languages(self):
        self.assertEqual(self.body(said=("Looking", "Added the footer.")), """## Summary

Added the footer.

## Request

> Add a footer

## Changed files (2)

- `app.py` (+2 -1)
- `logo.png` (binary)

---

Blasto task `t1` · Agent: claude, opus""")
        spanish = self.body(language="es")
        for text in ("## Resumen", "## Solicitud", "## Archivos modificados (2)", "(binario)", "Tarea de Blasto `t1` · Agente: claude, opus"):
            self.assertIn(text, spanish)

    def test_missing_parts_are_left_out(self):
        body = self.body(said=())
        self.assertNotIn("Summary", body)
        self.assertTrue(body.startswith("## Request"))
        self.assertNotIn("Request", self.body(prompt="Create a pull request\n{customer report}", intake_id="i1"))

    def test_private_additions_stay_private(self):
        for added in ("\n\n[Attached files: 0b0c]\n\n[Contents of the attached files]\nPRIVATE",
                      "\n\n[Contents of the attached files]\nPRIVATE",
                      "\n\n[More repositories of this session: team/PRIVATE] The current checkout is team/web.",
                      "\n\nThis continues an earlier session. Answer the message above. The rest is background."
                      "\n\nEarlier messages from the user:\nPRIVATE"):
            body = self.body(prompt="Add a footer\n\nMake it blue" + added)
            self.assertIn("> Add a footer\n> \n> Make it blue\n\n## Changed", body)
            self.assertNotIn("PRIVATE", body)

    def test_secrets_are_masked_before_text_is_shortened(self):
        secret = secrets.token_hex(20)
        body = self.body(prompt="x" * 2990 + secret, said=("y" * 5990 + secret,), secrets={"API_KEY": secret})
        self.assertNotIn(secret[:8], body)

    def test_text_is_safe_on_github(self):
        body = self.body(prompt="Ask @octocat about me@example.org", said=("```\n" + "z" * 7000,))
        self.assertNotIn("@octocat", body)
        self.assertIn("me@example.org", body)
        self.assertIn("…\n```\n\n## Request", body)
        many = self.body(numstat=b"".join(b"1\t0\tf%d\0" % n for n in range(60)))
        self.assertIn("## Changed files (60)", many)
        self.assertIn("- `f49` (+1 -0)\n- And 10 more", many)
        self.assertNotIn("`f50`", many)
        self.body(numstat=b"1\t0\tcaf\xe9.txt\0").encode()  # a name in another encoding still makes valid text
