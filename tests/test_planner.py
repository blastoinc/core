import json
from pathlib import Path

from test_runner import agent
from test_sources import ServerTestCase

from agent_foreman import Task, load_tasks
from agent_foreman.planner import load_specs, write_tasks


class PlannerTests(ServerTestCase):
    def test_sources(self):
        (self.tmp / "a.md").write_text("rough")
        (self.tmp / "b.markdown").write_text("messy")
        self.assertEqual(load_specs(self.tmp / "a.md"), "rough")
        self.assertEqual(load_specs(self.tmp), "# a.md\nrough\n\n# b.markdown\nmessy")
        self.pages["/spec"] = "remote"
        self.assertEqual(load_specs(self.url + "/spec"), "remote")

    def test_cli(self):
        spec, out = self.tmp / "spec.md", self.tmp / "out.json"
        spec.write_text("rough spec")
        proposal = json.dumps([dict(id="X", kind="research", title="Explore APIs", prompt="explore"),
                               ["APP", "Implement export. Add tests."]])
        config = self.config({"a": agent("exit(1)"), "b": agent(f"print({proposal!r})")},
                             planner_provider="b")
        path = self.tmp / "queue.json"
        path.write_text(json.dumps(config))
        args = ["plan-specs", str(spec), "-c", str(path), "--out", str(out)]
        self.assertIn("rough spec", self.cli(*args)[1])
        self.assertFalse(out.exists())
        self.assertEqual(self.cli(*args, "--execute")[0], 0)
        self.assertEqual([t.kind for t in load_tasks(out)], ["research", "code"])
        self.assertEqual([t["title"] for t in json.loads(out.read_text())], ["Explore APIs", "Implement export"])

    def test_validation(self):
        for bad in ("[]", '[{"kind":"plan","prompt":"loop"}]', '["bad"]', "oops"):
            with self.assertRaises(ValueError):
                write_tasks(bad, self.tmp / "out.json")

    def test_report(self):
        for key, code, expected in (("a", "print('memo')", "memo\n"),
                                    ("b", "open('report.md','w').write('findings')", "findings")):
            runner = self.runner({"a": agent(code)})
            [job] = runner.run([Task(key, "look", kind="research")], execute=True)
            self.assertEqual(Path(job.report_path).read_text(), expected)
            self.assertIsNone(job.patch_path)
