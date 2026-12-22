import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman import JobRecord
from agent_foreman.control_plane import ControlPlane
from agent_foreman.events import event_sink, recent


class SyncTests(RepoTestCase):
    def test_pull_request_survives_sync(self):
        runner = self.runner({"a": agent("pass")}, control_plane=dict(url="https://example.invalid", project="demo"))
        pr = "https://github.com/team/web/pull/42"
        runner.state.save(JobRecord("T", "S", "work", status="merged", pr=pr, merge_commit="result"))
        payload, _ = ControlPlane(runner).batch()
        [job] = payload["state"]["jobs"]
        self.assertEqual((job["pr"], job["merge_status"], job["merge_commit"]), (pr, "merged", "result"))

    def test_sync_and_backoff(self):
        received = []
        replies = [dict(answers=[dict(task_id="T", answer="yes", id="1")],
                        commands=[dict(action="pause"), dict(action="max_jobs", max_jobs=2)]),
                   dict(appends=[dict(task_id="T", text="extra", id="2"), dict(task_id="R", text="late", id="3")],
                        commands=[dict(action="resume")])]

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                received.append((self.headers["Authorization"], data))
                if not replies:
                    return self.send_error(503)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(replies.pop(0)).encode())

            def log_message(self, *args):
                pass

        url = serve(self, ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        runner = self.runner({"a": agent("pass")}, control_plane=dict(url=url, project="demo"))
        runner.state.save(JobRecord("T", "S", "ask", status="needs_human", human_question={"question":"?"}))
        runner.state.save(JobRecord("R", "S", "busy", status="running"))
        event_sink(runner.state.job_dir("T"), "T", "a")("thinking", "example")
        client = ControlPlane(runner)
        self.assertEqual(client.worker, ControlPlane(runner).worker)
        with patch.dict(os.environ, {"AGENT_FOREMAN_TOKEN": "example"}):
            self.assertNotIn("AGENT_FOREMAN_TOKEN", runner.providers["a"].build_env())
            self.assertTrue(client.sync())
            header, payload = received[0]
            self.assertEqual(header, "Bearer example")
            self.assertIn("heartbeat", payload)
            self.assertEqual(next(j for j in payload["state"]["jobs"] if j["task_id"] == "T")["title"], "ask")
            self.assertEqual(payload["events"][0]["type"], "thinking")
            self.assertEqual(runner.config.max_jobs, 2)
            self.assertEqual(runner.state.load("T").human_answer["answer"], "yes")
            self.assertTrue((runner.state.root / "STOP").exists())
            self.assertTrue(client.sync())
            self.assertEqual(received[1][1]["events"], [])
            self.assertEqual(received[1][1]["ack"], ["1"])
            self.assertFalse((runner.state.root / "STOP").exists())
            self.assertEqual(runner.state.load("T").additions[0]["text"], "extra")
            self.assertEqual(runner.state.load("R").additions, [])
            self.assertIn("late", recent(runner.state.job_dir("R"))[-1]["summary"])
            self.assertFalse(client.sync())
            self.assertFalse(client.sync())
            self.assertEqual(len(received), 3)
            self.assertEqual(received[2][1]["ack"], ["2", "3"])
