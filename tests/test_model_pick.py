import os
import sys
import unittest
from unittest.mock import patch

import test_fleet
from test_runner import ERROR, RepoTestCase
from test_ui import serve

from blasto_node.cli import build_parser
from blasto_node.fleet import Worker, resolve_pick, task_from
from blasto_node.models import Project, QueueConfig, Task
from blasto_node.router import TaskRouter

ECHO = "import pathlib, sys; pathlib.Path('model.txt').write_text(sys.argv[1])"


def modelled(code=ECHO, model="base"):
    command = [sys.executable, "-c", code, "{model}", "{prompt}"]
    return {"type": "command", "command": command, "model": model}


class PickTests(unittest.TestCase):
    def test_validation(self):
        for bad in ({"model": "m"}, {"provider": "../a"}, {"provider": "a", "model": "--flag"},
                    {"provider": "a", "model": "two words"}, {"provider": "a", "model": ""},
                    {"provider": "a", "model": 1}):
            with self.subTest(bad):
                with self.assertRaises(ValueError):
                    Task("t", "x", **bad)
                with self.assertRaises(ValueError):
                    Project("p", "P", ["o/r"], **bad)
        self.assertEqual(Task("t", "x", provider="a", model="org/m:free").pick, "a/org/m:free")
        self.assertIsNone(Task("t", "x").pick)

    def test_precedence(self):
        project = {"provider": "claude", "model": "sonnet"}
        for levels, expected in [
            (({}, {}, project), ("claude", "sonnet")),
            (({"model": "opus"}, {}, project), ("claude", "opus")),
            (({"provider": "codex"}, {}, project), ("codex", None)),
            (({}, {"provider": "codex", "model": "x"}, project), ("codex", "x")),
            (({"provider": "a", "model": "m"}, {"provider": "b", "model": "n"}, project), ("a", "m")),
            (({}, {}, {}), (None, None)),
        ]:
            self.assertEqual(resolve_pick(*levels), expected)

    def test_old_job_with_reported_model(self):
        task = task_from({"id": "t", "prompt": "x", "provider": None, "model": "ran"})
        self.assertIsNone(task.pick)

    def test_old_picked_provider_with_fallback_result(self):
        job = dict(id="t", prompt="x", provider="claude", result_provider="codex", model="ran")
        task = task_from(job)
        self.assertEqual(task.pick, "claude")
        self.assertEqual(job["result_model"], "ran")
        config = QueueConfig.from_dict({"providers": {"claude": {"model": "configured"}}})
        self.assertEqual(config.resolve("claude", task_from(job)).model, "configured")

    def test_router(self):
        config = QueueConfig.from_dict({
            "providers": {"a": {"fallback_order": ["b"]}, "b": {"model": "own"}, "c": {}},
            "routes": [{"providers": ["c"]}],
        })
        router = TaskRouter(config)
        task = Task("t", "x", provider="a", model="m")
        self.assertEqual(router.preview(task), ["a", "b"])
        self.assertEqual(config.resolve("a", task).model, "m")
        self.assertEqual(config.resolve("b", task).model, "own")
        self.assertIsNone(config.providers["a"].model)
        self.assertEqual(router.preview(Task("t", "x")), ["c"])
        self.assertEqual(router.preview(Task("t", "x", provider="gone")), [])
        self.assertIsNone(router.acquire(Task("t", "x", provider="gone")))

    def test_pick_cannot_bypass_paid_guard(self):
        spec = {"type": "openrouter", "model": "demo:free"}
        for allowed, model, expected in [
            (False, "billable", []), (True, "billable", ["or"]), (False, "other:free", ["or"]),
        ]:
            config = QueueConfig.from_dict({"providers": {"or": spec}, "allow_paid_fallback": allowed})
            task = Task("t", "x", provider="or", model=model)
            self.assertEqual(TaskRouter(config).preview(task), expected)


class PickRunTests(RepoTestCase):
    def test_local_plans_use_canonical_picks_without_rewriting_custom_deployments(self):
        runner = self.runner({"codex": {}, "local": modelled()})
        planned = runner.run([Task(provider, "x", provider=provider, model="gpt-4o", speed_mode="fast")
                              for provider in ("codex", "local")])
        self.assertEqual([job.pick for job in planned], ["codex/gpt-6.3-astra", "local/gpt-4o"])
        self.assertEqual([job.resolved["speed_mode"] for job in planned], ["fast", "fast"])

    def test_model_reaches_the_command(self):
        runner = self.runner({"a": modelled(), "b": modelled()})
        picked, default = runner.run(
            [Task("one", "x", provider="b", model="special"), Task("two", "x", provider="b")], execute=True
        )
        self.assertEqual((picked.status, picked.provider, picked.model), ("review", "b", "special"))
        self.assertIn("+special", (runner.state.job_dir("one") / "change.patch").read_text())
        self.assertEqual(default.model, "base")
        self.assertEqual(runner.providers["b"].config.model, "base")

    def test_unknown_provider(self):
        for execute in (False, True):
            with self.assertRaisesRegex(ValueError, "unknown provider nope"):
                self.runner({"a": modelled()}).run([Task("t", "x", provider="nope")], execute=execute)

    def test_blocked_task_reruns_with_another_model(self):
        runner = self.runner({"a": modelled(ERROR)})
        task = Task("t", "x", provider="a", model="bad")
        [record] = runner.run([task], execute=True)
        self.assertEqual(record.status, "blocked")
        self.assertEqual(runner.pending([task]), [])
        changed = Task("t", "x", provider="a", model="good")
        self.assertEqual(runner.pending([changed]), [changed])


class PickFleetTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="offline-test"))
        self.url = serve(self, test_fleet.server(self.runner({"fake": modelled()}), port=0))

    def picks(self, body):
        ids = self.api("tasks/submit?project=demo", body)["task_ids"]
        jobs = [self.api(f"jobs/{i}?project=demo") for i in ids]
        return [(j["provider"], j["model"]) for j in jobs]

    def test_project_and_work_levels(self):
        demo = dict(id="demo", name="Demo", repos=["org/api"])
        self.rejected(400, "projects", demo | {"provider": "missing"})
        self.rejected(400, "projects", demo | {"model": "sonnet"})
        project = self.api("projects", demo | {"provider": "claude", "model": "sonnet"})
        self.assertEqual((project["provider"], project["model"]), ("claude", "sonnet"))
        choice = self.api("projects")["providers"]["claude"]
        self.assertEqual((choice["type"], choice["model"], choice["online"]), ("claude", None, False))

        self.assertEqual(self.picks({"spec": "x"}), [("claude", "sonnet")])
        self.assertEqual(self.picks({"spec": "x", "provider": "codex", "model": "big"}), [("codex", "big")])
        tasks = [{"prompt": "x", "model": "opus"}, {"prompt": "x", "provider": "codex"}, {"prompt": "x"}]
        self.assertEqual(self.picks({"tasks": tasks}), [("claude", "opus"), ("codex", None), ("claude", "sonnet")])
        self.rejected(400, "tasks/submit?project=demo", {"spec": "x", "provider": "missing"})
        self.rejected(400, "tasks/submit", {"spec": "x", "model": "alone"})

        self.rejected(400, "projects/demo", {"provider": "missing"}, "offline-test", "PUT")
        self.api("projects/demo", {"provider": None, "model": None}, method="PUT")
        self.assertEqual(self.picks({"spec": "x"}), [(None, None)])

    def test_retry_keeps_pick_not_reported_model(self):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": "n", "providers": ["claude", "codex"]}, token)
        tasks = [{"id": "auto", "prompt": "x"}, {"id": "own", "prompt": "x", "provider": "claude", "model": "opus"}]
        self.api("tasks/submit", {"tasks": tasks})
        for name, pick in (("auto", (None, None)), ("own", ("claude", "opus"))):
            lease = self.api("nodes/n/claim", {}, token)
            self.assertEqual(lease["task"]["id"], name)
            self.api("nodes/n/complete", dict(lease_id=lease["lease_id"], status="needs_human", provider="codex",
                                              model="ran", human_question="Which?"), token)
            job = self.api("jobs/" + name)
            self.assertEqual((job["provider"], job["model"]), pick)
            self.assertEqual((job["result_provider"], job["result_model"]), ("codex", "ran"))
            self.api(f"jobs/{name}/answer", {"answer": "this"})
            lease = self.api("nodes/n/claim", {}, token)
            self.assertEqual(lease["task"]["id"], name)
            self.api("nodes/n/complete", dict(lease_id=lease["lease_id"], status="review"), token)

    def test_removed_provider_does_not_block_other_claims(self):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", {"node_id": "n", "providers": ["claude", "codex"]}, token)
        self.api("tasks/submit", {"id": "stuck", "prompt": "x", "provider": "claude"})
        self.api("tasks/submit", {"id": "free", "prompt": "x"})
        self.api("config", {"providers": {"codex": {}}}, method="PUT")
        self.assertEqual(self.api("nodes/n/claim", {}, token)["task"]["id"], "free")

    def test_worker_with_only_task_or_project_model(self):
        self.api("config", {"providers": {"ollama": {}}}, method="PUT")
        token = self.api("nodes/tokens", {})["token"]
        args = build_parser().parse_args([
            "worker", "--control-plane", "https://example.org", "--token", token, "--node-id", "n", "--execute",
        ])
        worker = Worker(args)
        worker.api = lambda path, data=None: self.api(path, data, token)
        with patch.dict(os.environ, FOREMAN_PROVIDERS="ollama"):
            worker.reload()
        self.addCleanup(worker.pool.shutdown)
        self.api("tasks/submit", {"prompt": "no model", "provider": "ollama"})
        self.api("projects/default", {"provider": "ollama", "model": "project"}, method="PUT")
        self.api("tasks/submit", {"tasks": [{"prompt": "one"}, {"prompt": "two", "model": "task"}]})
        for model in ("project", "task"):
            lease = worker.api("nodes/n/claim", {})
            task = task_from(lease["task"])
            self.assertEqual(task.model, model)
            self.assertEqual(worker.runner.router.acquire(task), "ollama")
            worker.runner.router.release("ollama", task.stream)
            worker.api("nodes/n/complete", dict(lease_id=lease["lease_id"], status="review"))
        self.assertIsNone(worker.api("nodes/n/claim", {})["task"])


if __name__ == "__main__":
    unittest.main()
