import json
import sys

from test_runner import RepoTestCase, agent

from agent_foreman import Task
from agent_foreman.cli import main
from agent_foreman.human import answer, question

ASK = """
import sys
if sys.argv[1] == 'ask':
    open('needs_human.json','w').write('{"question":"Which?","options":["blue"]}')
else:
    open('reply','w').write(sys.argv[1])
"""


class HumanTests(RepoTestCase):
    def test_dependent_waits_for_success_after_answer(self):
        runner = self.runner({"a": agent(ASK)})
        tasks = [Task("ask", "ask"), Task("next", "continue", depends_on=["ask"])]
        [question] = runner.run(tasks, execute=True)
        self.assertEqual(question.status, "needs_human")
        self.assertFalse(runner.pending(tasks))
        answer(runner.state, "ask", "blue")
        self.assertEqual(runner.pending(tasks), [tasks[0]])
        records = runner.run(tasks, execute=True)
        self.assertEqual([(job.task_id, job.status) for job in records],
                         [("ask", "review"), ("next", "review")])

    def test_resume(self):
        dest = self.tmp / "notification"
        hook = [sys.executable, "-c", "import sys;open(sys.argv[1],'w').write(sys.stdin.read())", str(dest)]
        runner = self.runner({"a": agent(ASK)}, human_notify_command=hook, max_jobs=1)
        tasks = [Task("X", "ask"), Task("Y", "other")]
        x, y = runner.run(tasks, execute=True)
        self.assertEqual((x.status, y.status), ("needs_human", "review"))
        self.assertEqual(json.loads(dest.read_text())["question"], "Which?")
        self.assertFalse(runner.pending(tasks))
        config = self.tmp / "config.json"
        config.write_text(json.dumps(self.config({"a": agent(ASK)})))
        self.assertEqual(main(["answer", "X", "blue", "-c", str(config)]), 0)
        self.assertEqual(runner.state.load("X").status, "waiting")
        [job] = runner.run(tasks, execute=True)
        patch = (runner.state.job_dir("X") / "change.patch").read_text()
        self.assertIn("Answer: blue", patch)
        self.assertIn("Question: Which?", patch)
        self.assertIn("answered_at", job.human_answer)
        with self.assertRaises(ValueError):
            answer(runner.state, "X", "again")

    def test_stdout(self):
        marker = 'log\n{"needs_human":{"question":"why?"}}'
        self.assertEqual(question(self.tmp, marker)["question"], "why?")
