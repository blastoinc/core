import json
import os
from dataclasses import asdict
from unittest.mock import patch

import test_fleet
from test_runner import RepoTestCase, agent
from test_ui import serve

from agent_foreman import JobRecord, Task
from agent_foreman import reviews
from agent_foreman.sources import digest
from agent_foreman.ui import server


class FingerprintTests(RepoTestCase):
    def test_legacy_local_job_keeps_review_until_result_changes(self):
        store = self.runner({"fake": agent("pass")}).state
        store.save(JobRecord("memo", "S", "local work", status="review"))
        job = asdict(store.load("memo"))
        stamp = (store.job_dir("memo") / "job.json").stat().st_mtime_ns
        old = {k: v for k, v in job.items() if k not in ("resolved", "merge_status", "merge_commit")}
        legacy = digest(json.dumps(["default", stamp, old], sort_keys=True))
        saved = dict(cleared=True, trashed=False, folder="Team", labels=["QA"], version="saved")
        entries = {"memo": dict(result=legacy, review=saved)}
        self.assertEqual(reviews.present(job, "default", entries, store)["review"], saved)
        job["patch_path"] = "new.patch"
        self.assertFalse(reviews.present(job, "default", entries, store)["review"]["cleared"])


class ReviewTests(RepoTestCase):
    api = test_fleet.FleetTests.api
    rejected = test_fleet.FleetTests.rejected

    def setUp(self):
        super().setUp()
        self.enterContext(patch.dict(os.environ, FOREMAN_API_TOKEN="offline-test"))
        self.local = self.runner({"fake": agent("pass")})
        self.local.state.save(JobRecord("memo", "S", "local work", status="review"))
        self.url = serve(self, server(self.local, port=0))

    def complete(self, task_id, project="default"):
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id="worker", providers=["codex"], repo="org/api",
                                       labels=["linux"]), token)
        self.api("tasks/submit?project=" + project, dict(id=task_id, spec="patch", labels=["linux"]))
        lease = self.api("nodes/worker/claim", {}, token)
        self.api("nodes/worker/complete", dict(lease_id=lease["lease_id"], status="completed",
                                             patch="+new line"), token)
        return token

    def item(self, task_id, project="default"):
        review = self.api(f"jobs/{task_id}?project={project}")["review"]
        self.assertIsInstance(review["version"], str)
        self.assertTrue(review["version"])
        return dict(task_id=task_id, version=review["version"])

    def update(self, action, *ids, project="default", **values):
        items = [self.item(key, project) for key in ids]
        result = self.api("review?project=" + project, dict(action=action, items=items, **values))
        self.assertTrue(result["ok"])
        self.assertEqual(result["count"], len(ids))
        self.assertEqual(result["items"], [self.item(key, project) for key in ids])
        return result["items"]

    def test_undo_never_overwrites_another_reviewers_edit(self):
        self.complete("code")
        approved = self.update("approve", "code", "memo")
        restored = self.api("review", dict(action="reopen", items=approved))["items"]
        self.assertFalse(self.api("jobs/code")["review"]["cleared"])
        trashed = self.api("review", dict(action="trash", items=restored))["items"]
        self.update("restore", "memo")
        self.rejected(409, "review", dict(action="restore", items=trashed))
        self.assertTrue(self.api("jobs/code")["review"]["trashed"])

    def test_bulk_review_survives_restart_and_preserves_results(self):
        self.complete("code")
        report = self.local.state.job_dir("memo") / "report.md"
        report.write_text("research")
        before = self.api("state")["counts"]
        ids = ("memo", "code")
        self.update("move", *ids, value=" Release ")
        for label in ("urgent", " urgent ", "QA"):
            self.update("add_label", *ids, value=label)
        self.update("remove_label", *ids, value="QA")
        self.update("approve", *ids)
        self.update("trash", *ids)

        self.url = serve(self, server(self.local, port=0))
        state = self.api("state")
        self.assertEqual(state["counts"], before)
        self.assertEqual({j["task_id"]: j["status"] for j in state["jobs"]},
                         {"memo": "review", "code": "completed"})
        for job in state["jobs"]:
            review = self.api("jobs/" + job["task_id"])["review"]
            self.assertEqual(review, job["review"])
            self.assertTrue(review["cleared"] and review["trashed"])
            self.assertEqual((review["folder"], review["labels"]), ("Release", ["urgent"]))
        self.assertEqual(self.api("jobs/code")["labels"], ["linux"])
        self.assertEqual(self.api("jobs/code")["patch"], "+new line")
        self.assertEqual(self.api("jobs/memo")["report"], "research")
        task = Task("next", "use memo", depends_on=["memo"])
        self.assertEqual(self.local.pending([task]), [task])

        self.update("restore", *ids)
        self.update("reopen", *ids)
        self.update("move", *ids, value="")
        for job in self.api("state")["jobs"]:
            review = job["review"]
            self.assertFalse(review["cleared"] or review["trashed"] or review["folder"])
            self.assertEqual(review["labels"], ["urgent"])

    def test_bulk_conflicts_do_not_partially_apply(self):
        token = self.complete("code")
        first, stale = self.item("memo"), self.item("code")
        self.update("move", "code", value="Later")
        self.rejected(409, "review", dict(action="approve", items=[first, stale]))
        self.assertEqual(self.item("memo"), first)
        self.update("approve", "code")
        self.local.state.save(JobRecord("active", "S", "running", status="running"))
        self.rejected(401, "review", dict(action="approve", items=[first]), token)
        for other in (self.item("code"), dict(first, task_id="active"), dict(first, task_id="gone")):
            self.rejected(409, "review", dict(action="approve", items=[first, other]))
            self.assertEqual(self.item("memo"), first)
        self.update("trash", "code")
        for action in ("approve", "reopen", "trash", "move", "add_label", "remove_label"):
            values = {"value": "test"} if action in ("move", "add_label", "remove_label") else {}
            self.rejected(409, "review", dict(action=action, items=[self.item("code")], **values))
        self.rejected(409, "review", dict(action="restore", items=[first]))
        self.update("trash", "memo")
        self.update("restore", "code", "memo")
        self.assertTrue(self.api("jobs/code")["review"]["cleared"])
        self.assertFalse(self.api("jobs/memo")["review"]["cleared"])

    def test_invalid_requests(self):
        item = self.item("memo")
        for items in ([], [item, item], ["memo"], [{"task_id": "memo"}]):
            self.rejected(400, "review", dict(action="approve", items=items))
        for action, value in (("delete", ""), ("move", 1), ("move", "a\nb"),
                              ("add_label", " "), ("remove_label", "x" * 49)):
            self.rejected(400, "review", dict(action=action, items=[item], value=value))
        self.assertEqual(self.item("memo"), item)

    def test_projects_and_replaced_results_are_independent(self):
        self.api("projects", dict(id="demo", name="Demo", repos=["org/api"]))
        self.complete("memo", "demo")
        self.rejected(409, "review?project=demo", dict(action="approve", items=[self.item("memo")]))
        self.update("approve", "memo", project="demo")
        self.assertTrue(self.api("jobs/memo?project=demo")["review"]["cleared"])
        self.assertFalse(self.api("jobs/memo")["review"]["cleared"])
        self.update("approve", "memo")
        self.update("trash", "memo")
        self.local.state.save(JobRecord("memo", "S", "new result", status="review"))
        review = self.api("jobs/memo")["review"]
        self.assertFalse(review["cleared"] or review["trashed"])

    def test_matching_fleet_job_takes_precedence(self):
        self.update("approve", "memo")
        self.complete("memo")
        job, = self.api("state")["jobs"]
        self.assertEqual(job["status"], "completed")
        self.assertFalse(job["review"]["cleared"])
        self.assertEqual(job["review"], self.api("jobs/memo")["review"])
