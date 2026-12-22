import json
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

from test_runner import RepoTestCase, agent

from agent_foreman import ProviderConfig, ProviderRegistry, Task
from agent_foreman.events import parse_line, recent


class EventTests(RepoTestCase):
    def test_codex(self):
        provider = ProviderRegistry().create(ProviderConfig("codex", options={"stream_json": True}))
        self.assertIn("--json", provider.build_command("x"))
        for key, kind in (("agent_message", "message"), ("reasoning", "thinking"),
                          ("mcp_tool_call", "tool_call"), ("command_execution", "command"),
                          ("file_change", "file_edit")):
            line = json.dumps(dict(type="item.completed", item=dict(type=key)))
            self.assertEqual(parse_line(line)[0][0], kind)

    def test_claude(self):
        provider = ProviderRegistry().create(ProviderConfig("claude", options={"stream_json": True}))
        self.assertIn("stream-json", provider.build_command("x"))
        blocks = [dict(type="thinking", thinking="summary"), dict(type="tool_use", name="edit")]
        line = json.dumps(dict(type="assistant", message=dict(content=blocks)))
        self.assertEqual([e[0] for e in parse_line(line)], ["thinking", "tool_call"])
        self.assertEqual(parse_line('{"type":"result","result":"ok"}')[0][:2], ("result", "ok"))

    def test_live_and_persisted(self):
        signal = threading.Event()
        cmd = [sys.executable, "-c", "import time;print('live',flush=True);time.sleep(10)", "{prompt}"]
        provider = ProviderRegistry().create(ProviderConfig("grok", command=cmd))
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(provider.run, "x", self.tmp, timeout=3, cancel=signal,
                                 event_sink=lambda *_: signal.set())
            self.assertEqual(future.result(timeout=5).error, "cancelled")
        runner = self.runner({"x": agent("import sys;print('out');print('err', file=sys.stderr)")})
        runner.run([Task("T", "go")], execute=True)
        events = recent(runner.state.job_dir("T"))
        self.assertEqual({e["type"] for e in events}, {"status", "stdout", "stderr", "result"})
        self.assertTrue(all(e["provider"] == "x" and e["task_id"] == "T" for e in events))
