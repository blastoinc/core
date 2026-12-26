import io
import json
import sys
from unittest.mock import patch

from test_runner import RepoTestCase, agent

from blasto_node import CoordinatorConfig, Daemon, JobRecord, Task
from blasto_node.cli import main
from blasto_node.coordinator import Coordinator

EDIT = "open('app','w').write('new')"


class CoordinatorTests(RepoTestCase):
    def setUp(self):
        super().setUp()
        remote = self.tmp / "origin.git"
        self.git("init", "--bare", str(remote))
        self.git("remote", "add", "origin", str(remote))
        self.git("config", "user.name", "tester")
        self.git("config", "user.email", "test@example.com")

    def test_serial_tasks_resume_after_validation(self):
        runner = self.runner({"a": agent(EDIT)})
        coordinator = Coordinator(runner)
        first = Task("first", "edit")
        with patch.object(coordinator, "gh", return_value="https://github.com/team/demo/pull/1"):
            [job] = coordinator.run([first], execute=True)
        self.assertEqual(job.status, "pr")
        follow = Task("follow", "investigate", kind="research", depends_on=["first"])
        with patch.object(coordinator, "gh", return_value=json.dumps(dict(state="OPEN", headRefOid=job.pr_head, statusCheckRollup=[]))):
            coordinator.run([first, follow], execute=True)
        self.assertEqual(runner.state.load(follow.id).status, "review")

    def test_safe_defaults(self):
        self.assertFalse(CoordinatorConfig().auto_merge)
        with self.assertRaises(ValueError):
            CoordinatorConfig(auto_merge="false")
        runner = self.runner({"a": agent(EDIT)}, coordinator={"auto_pr": True, "auto_merge": True})
        with patch("subprocess.run") as run:
            Coordinator(runner).run([Task("T", "work")])
            run.assert_not_called()
        self.assertFalse(runner.state.root.exists())

    def test_test_gate_and_review(self):
        for name, result, test in (("reject", "FAIL", "pass"), ("tests", "APPROVE", "exit(1)")):
            runner = self.runner({"a": agent(EDIT), "r": agent(f"print({result!r})")},
                                 state_dir=name, default_providers=["a"],
                                 coordinator=dict(auto_pr=True, reviewer_provider="r",
                                                  test_command=[sys.executable, "-c", test]))
            coordinator = Coordinator(runner)
            with patch.object(coordinator, "gh") as gh:
                [job] = coordinator.run([Task("X", "work")], execute=True)
                self.assertEqual(job.status, "blocked")
                gh.assert_not_called()
            self.assertIn(result, (runner.state.job_dir("X") / "review.txt").read_text())

    def test_plan_to_work(self):
        plan = '[{"id":"child","prompt":"investigate","kind":"research"}]'
        runner = self.runner({"a": agent("print('memo')"), "p": agent(f"print({plan!r})")},
                             planner_provider="p", default_providers=["a"])
        tasks = [Task("plan", "spec", kind="plan"), Task("follow", "follow", depends_on=["child"])]
        Coordinator(runner).run(tasks, execute=True)
        self.assertEqual(runner.state.load("child").kind, "research")
        self.assertEqual(runner.state.load("follow").status, "review")

    def test_pr_fix_merge_publish(self):
        marker = self.tmp / "published"
        code = "import sys;open('app','w').write('fixed' if 'Fix CI' in sys.argv[1] else 'new')"
        config = dict(auto_pr=True, auto_merge=True, test_command="test -s app",
                      publish_command=["touch", str(marker)])
        runner = self.runner({"a": agent(code)}, coordinator=config)
        coordinator = Coordinator(runner)
        tasks = [Task("T", "work")]
        with patch.object(coordinator, "gh", return_value="pr-url") as gh:
            [job] = coordinator.run(tasks, execute=True)
            self.assertEqual(job.status, "pr")
            self.assertEqual((job.pr, job.merge_status, job.merge_commit), ("pr-url", "open", None))
            self.assertEqual(gh.call_args.args[0], "create")
            info = dict(state="OPEN", headRefOid=job.pr_head, statusCheckRollup=[dict(conclusion="FAILURE")])
            gh.return_value = json.dumps(info)
            coordinator.run(tasks, execute=True)
            head = runner.state.load("T").pr_head
            self.assertNotEqual(head, job.pr_head)
            self.assertEqual(self.git("show", head + ":app"), "fixed")
            self.assertFalse(marker.exists())
            info.update(headRefOid=head, statusCheckRollup=[dict(conclusion="SUCCESS")])
            gh.side_effect = [json.dumps(info), "", json.dumps(dict(state="MERGED", mergeCommit=dict(oid=head)))]
            coordinator.run(tasks, execute=True)
            self.assertIn("--squash", gh.call_args_list[-2].args)
            self.assertTrue(marker.exists())
            self.assertEqual(runner.state.load("T").status, "merged")
            original, fix = runner.state.all()
            self.assertEqual(fix.status, "pushed")
            for record in (original, fix):
                self.assertEqual((record.pr, record.merge_status, record.merge_commit), ("pr-url", "merged", head))
        self.assert_repo_untouched()

    def test_external_pr_outcome_updates_all_linked_tasks(self):
        for state, sha in (("MERGED", "squashed"), ("MERGED", None), ("CLOSED", None)):
            with self.subTest(state=state, sha=sha):
                runner = self.runner({"a": agent("pass")})
                coordinator = Coordinator(runner)
                for key in ("first", "second", "other"):
                    runner.state.save(JobRecord(key, "S", "work", status="pr", patch_path="change.patch",
                                                pr="another-pr" if key == "other" else "pr-url", pr_head="tested"))
                result = dict(state=state, headRefOid="external", mergeCommit={"oid": sha} if sha else None)
                with patch.object(coordinator, "gh", return_value=json.dumps(result)) as gh:
                    coordinator.advance([Task("first", "work"), Task("second", "work")])
                    self.assertEqual(gh.call_count, 1)
                for key in ("first", "second"):
                    job = runner.state.load(key)
                    self.assertEqual((job.status, job.merge_status), (state.lower(), state.lower()))
                    self.assertEqual((job.pr, job.pr_head, job.merge_commit), ("pr-url", "tested", sha))
                self.assertEqual(runner.state.load("other").merge_status, "open")

    def test_status_shows_legacy_pr_and_unlinked_artifacts(self):
        providers = {"a": agent("pass")}
        runner = self.runner(providers)
        url = "https://github.com/team/project/pull/123"
        runner.state.write_json(runner.state.job_dir("T") / "job.json",
                                dict(task_id="T", stream="S", prompt="work", status="pr", pr=url))
        runner.state.save(JobRecord("U", "S", "work", status="review", patch_path="change.patch"))
        config = self.tmp / "queue.json"
        config.write_text(json.dumps(self.config(providers)))
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            self.assertEqual(main(["status", "--config", str(config)]), 0)
        self.assertEqual(output.getvalue().splitlines()[1].split()[-2:], ["open", url])
        self.assertIn("change.patch", output.getvalue())

    def test_pause_prevents_review_and_push(self):
        runner = self.runner({"a": agent(EDIT)}, coordinator=dict(auto_pr=True))
        tasks = [Task("T", "work")]
        runner.run(tasks, execute=True)
        (runner.state.root / "STOP").touch()
        with patch("subprocess.run") as run:
            Coordinator(runner).run(tasks, execute=True)
            run.assert_not_called()
        self.assertEqual(runner.state.load("T").status, "review")

    def test_watch_expands_plan_and_validates_bundle(self):

        plan = '[{"id":"child","prompt":"implement"}]'
        runner = self.runner({"a": agent(EDIT), "p": agent(f"print({plan!r})")},
                             planner_provider="p", default_providers=["a"],
                             coordinator=dict(test_command=["test", "-s", "app"]))
        source = self.tmp / "tasks.json"
        source.write_text('[{"id":"spec","kind":"plan","prompt":"split"}]')
        with patch.object(Coordinator, "gh", return_value="https://github.com/team/demo/pull/1"):
            Daemon(runner, str(source), coordinate=True, max_cycles=2,
                   log_file=self.tmp / "daemon.log").run()
        self.assertEqual(runner.state.load("child").status, "pr")
        self.assert_repo_untouched()

    def test_merge_requires_opt_in_and_success_at_tested_head(self):
        runner = self.runner({"a": agent("pass")})
        coordinator = Coordinator(runner)

        job = JobRecord("T", "S", "work", status="pr", pr_head="original")
        for enabled, head, checks in ((False, "original", ["SUCCESS"]), (True, "other", ["SUCCESS"]),
                                      (True, "original", []), (True, "original", ["PENDING"])):
            coordinator.config.auto_merge = enabled
            info = dict(state="OPEN", headRefOid=head, statusCheckRollup=[dict(state=s) for s in checks])
            with patch.object(coordinator, "gh", return_value=json.dumps(info)) as gh:
                coordinator.check_pr("pr", [job])
                self.assertEqual(gh.call_count, 1)
                self.assertEqual(gh.call_args.args[0], "view")
