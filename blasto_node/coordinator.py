"""One scheduling pass. Open PRs are revisited on subsequent passes."""

import json
import os
import re
import subprocess
from collections import defaultdict

from . import human
from .events import event_sink, final_text
from .models import Task, load_tasks, with_additions
from .providers.base import execution_env
from .runner import GitError, _git
from .sources import digest


class Coordinator:
    def __init__(self, runner):
        self.runner = runner
        self.state = runner.state
        self.config = runner.config.coordinator

    def expand(self, tasks):
        expanded = list(tasks)
        for task in tasks:
            record = self.state.load(task.id)
            path = self.state.job_dir(task.id) / "tasks.json"
            # Deleting a finished plan does not delete the tasks it already produced.
            if task.kind == "plan" and record and (
                record.status == "review" or (record.status == "deleted" and path.exists())
            ):
                expanded.extend(load_tasks(path))
        if len({t.id for t in expanded}) != len(expanded):
            raise ValueError("duplicate task id across plans")
        return expanded

    def run(self, tasks, *, execute=False):
        expanded = self.expand(tasks)
        if not execute:
            return self.runner.run(expanded)
        attempted = set()
        while True:
            jobs = self.runner.run([task for task in expanded if task.id not in attempted], execute=True)
            if not any(job.kind == "plan" and job.status == "review" for job in jobs):
                break
            # New children may satisfy dependencies of tasks in the original list.
            attempted.update(job.task_id for job in jobs)
            expanded = self.expand(tasks)
        self.advance(expanded)
        return self.state.all()

    def advance(self, tasks):
        if (self.state.root / "STOP").exists():
            return
        streams = defaultdict(list)
        prs = defaultdict(list)
        for task in tasks:
            job = self.state.load(task.id)
            if not job or not job.patch_path:
                continue
            if job.status == "pr":
                prs[job.pr].append(job)
            elif job.status in ("review", "validated"):
                streams[job.stream].append(job)
        for pr, jobs in prs.items():
            self.check_pr(pr, jobs)
        for jobs in streams.values():
            if self.config.auto_pr or any(j.status == "review" for j in jobs):
                self.bundle(jobs, self.runner.resolve_ref())

    def command(self, argv, cwd, env=None):
        token_env = (self.runner.config.control_plane or {}).get("token_env")
        env = execution_env({**os.environ, **(env or {})}, token_env)
        return subprocess.run(argv, cwd=cwd, env=env, shell=isinstance(argv, str), check=True,
                              capture_output=True, text=True, timeout=self.runner.config.timeout_s).stdout.strip()

    def gh(self, *args):
        secrets = self.runner.local_secrets()
        env = {k: v for k, v in secrets.env.items() if k in ("GH_TOKEN", "GITHUB_TOKEN")}
        return secrets.clean(self.command(["gh", "pr", *args], self.runner.repo, env))

    def permitted(self, action, task_id, **payload):
        """Respect the same pause and budget gates for explicitly configured local automation."""
        from .fleet import Fleet
        from .trust import Reject

        def reserve(policy):
            if action == "model.infer":
                policy.reserve_run({"task_id": task_id}, action, payload)
            else:
                policy.action(dict(action=action, task_id=task_id, payload=payload), "commit", direct=True)

        try:
            Fleet(self.state.root).policy_transaction("owner", "worker", reserve)
            return True
        except Reject:
            return False

    def review(self, job, sha):
        name = self.config.reviewer_provider
        if not name:
            return True
        if not self.runner.config.permits(name):
            self.mark([job], "blocked", "Paid reviewer disabled")
            return False
        if not self.permitted("model.infer", job.task_id, provider=name):
            return False
        prompt = ("Review git diff --cached. Reply APPROVE alone to pass or explain rejection. "
                  "For clarification write needs_human.json with question and options.\n"
                  + with_additions(job.prompt, job.additions))
        if job.human_answer:
            prompt += f"\nQuestion: {job.human_question['question']}\nAnswer: {job.human_answer['answer']}"
        with self.runner._worktree(sha) as tree:
            _git(tree, "apply", "--index", job.patch_path)
            secrets = self.runner.local_secrets()
            emit = event_sink(self.state.job_dir(job.task_id), job.task_id, name, secrets.values)
            emit("status", "reviewing patch")
            result = self.runner.run_provider(self.runner.providers[name], "review", prompt, tree, emit, secrets)
            text = secrets.clean(final_text(result.stdout))
            (self.state.job_dir(job.task_id) / "review.txt").write_text(text)
            if question := human.question(tree, text):
                job.status, job.human_question, job.human_answer = "needs_human", secrets.clean(question), None
                self.state.save(job)
                human.notify(self.runner.config.human_notify_command, job, self.state.root)
                return False
            if not result.ok or text.strip() != "APPROVE":
                self.mark([job], "blocked", result.error or text or "review rejected")
                return False
        return True

    def mark(self, jobs, status, error=None):
        for job in jobs:
            job.status, job.error = status, error
            self.state.save(job)

    def bundle(self, jobs, sha, branch=None, pr=None):
        accepted = []
        with self.runner._worktree(sha) as tree:
            for job in jobs:
                try:
                    if not self.review(job, sha):
                        continue
                    _git(tree, "apply", "--index", job.patch_path)
                    accepted.append(job)
                except GitError as exc:
                    self.mark([job], "blocked", str(exc))
            if not accepted:
                return
            if self.config.test_command:
                try:
                    self.command(self.config.test_command, tree)
                except (OSError, subprocess.SubprocessError) as exc:
                    self.mark(accepted, "blocked", f"tests failed: {exc}")
                    return
            if (self.state.root / "STOP").exists():
                return
            if not self.config.auto_pr:
                self.mark(accepted, "validated")
                return
            # Rebuild the index from the reviewed patches, excluding test artifacts.
            _git(tree, "read-tree", sha)
            for job in accepted:
                _git(tree, "apply", "--cached", job.patch_path)
            title = "Blasto " + ", ".join(j.task_id for j in accepted)
            stream = re.sub("[^a-zA-Z0-9_-]", "-", accepted[0].stream)
            branch = branch or f"{self.config.branch_prefix}{stream}-{digest(title + sha)[:10]}"
            _git(tree, "commit", "-m", title)
            head = _git(tree, "rev-parse", "HEAD").decode().strip()
            if not self.permitted("message.send", accepted[0].task_id, branch=branch, head=head):
                return
            _git(tree, "push", "origin", f"HEAD:refs/heads/{branch}")
            if not pr:
                pr = self.gh("create", "--head", branch, "--base", self.config.base_branch,
                             "--title", title, "--body", title)
            for job in accepted:
                job.branch, job.pr, job.pr_head = branch, pr, head
                job.merge_status, job.merge_commit = "open", None
            self.mark(accepted, "pr")
            return head

    def finish_pr(self, pr, jobs, info):
        if info["state"] not in ("MERGED", "CLOSED"):
            return None
        status = info["state"].lower()
        commit = (info.get("mergeCommit") or {}).get("oid") if status == "merged" else None
        # Pushed CI fixes share the PR but are not part of the scheduled task list.
        linked = {j.task_id: j for j in self.state.all() if j.pr and j.pr == pr}
        linked.update((j.task_id, j) for j in jobs)
        for job in linked.values():
            job.merge_status, job.merge_commit = status, commit
            if job.status == "pr":
                job.status, job.error = status, None
            self.state.save(job)
        return commit

    def check_pr(self, pr, jobs):
        fields = "state,headRefOid,statusCheckRollup,reviewDecision,comments,reviews,mergeCommit"
        info = json.loads(self.gh("view", pr, "--json", fields))
        if info["state"] != "OPEN":
            self.finish_pr(pr, jobs, info)
            return
        head = info["headRefOid"]
        if head != jobs[0].pr_head:
            return  # never merge an untested external push
        checks = [c.get("conclusion") or c.get("state") for c in info["statusCheckRollup"]]
        decision = info.get("reviewDecision")
        if decision == "CHANGES_REQUESTED" or any(
            c in ("FAILURE", "ERROR", "TIMED_OUT", "CANCELLED") for c in checks
        ):
            if self.config.fix_on_ci_failure and self.config.auto_pr:
                self.fix(pr, jobs, head, info)
            return
        if (self.config.auto_merge and not (self.state.root / "STOP").exists()
                and checks and all(c == "SUCCESS" for c in checks)
                and decision in (None, "", "APPROVED")
                and self.permitted("github.merge", jobs[0].task_id, pr=pr, head=head)):
            self.gh("merge", pr, "--" + self.config.merge_method, "--match-head-commit", head)
            merged = json.loads(self.gh("view", pr, "--json", "state,mergeCommit"))
            sha = self.finish_pr(pr, jobs, merged)
            if sha and self.config.publish_command and self.permitted("deploy.prod", jobs[0].task_id, sha=sha):
                _git(self.runner.repo, "fetch", "origin", sha)
                with self.runner._worktree(sha) as tree:
                    self.command(self.config.publish_command, tree)

    def fix(self, pr, jobs, head, info):
        task_id = "fix-" + digest(pr + head)[:16]
        previous = self.state.load(task_id)
        prompt = previous.prompt if previous else f"Fix CI or requested changes for {pr}:\n{json.dumps(info)}"
        task = Task(task_id, prompt, jobs[0].stream)
        self.runner.run([task], execute=True, sha=head)
        fix = self.state.load(task_id)
        if fix and fix.status == "review" and fix.patch_path:
            new_head = self.bundle([fix], head, jobs[0].branch, pr)
            if new_head:
                for job in jobs:
                    job.pr_head = new_head
                    self.state.save(job)
                self.mark([fix], "pushed")
