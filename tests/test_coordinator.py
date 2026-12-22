import json
import sys
from unittest.mock import patch

from test_runner import RepoTestCase, agent

from agent_foreman import CoordinatorConfig, Daemon, JobRecord, Task
from agent_foreman.coordinator import Coordinator

EDIT = "open('app','w').write('new')"


class CoordinatorTests(RepoTestCase):
    def test_serial_tasks_resume_after_validation(self):
        runner = self.runner({"a": agent(EDIT)})
        coordinator = Coordinator(runner)
        first = Task("first", "edit")
        [job] = coordinator.run([first], execute=True)
        self.assertEqual(job.status, "validated")
        follow = Task("follow", "investigate", kind="research", depends_on=["first"])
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
        remote = self.tmp / "origin.git"
        self.git("init", "--bare", str(remote))
        self.git("remote", "add", "origin", str(remote))
        self.git("config", "user.name", "tester")
        self.git("config", "user.email", "test@example.com")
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
        self.assert_repo_untouched()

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
        Daemon(runner, str(source), coordinate=True, max_cycles=2,
               log_file=self.tmp / "daemon.log").run()
        self.assertEqual(runner.state.load("child").status, "validated")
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
