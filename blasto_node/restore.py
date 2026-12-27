"""Put a GitHub project back to how it was before one merged pull request.

Nothing is rewritten: the older files come back in a new commit on top, through a pull request of their own.
Keep the rules in sync with restoreState, restoreAllowed, restoreBranch, restoreBranchName and restoreNext in cloudflare/blasto/vcs.blasto.
"""

import re
import time
from urllib.error import HTTPError
from urllib.parse import quote


def restore_state(*, merged=False, rebased=False, before="", kept="", now="", order="", later=0):
    """kept: the changes are in the project. undone: the project is as before them. none: neither can be told."""
    if not merged or rebased or not before or before == kept or order not in ("ahead", "identical"):
        return {"state": "none", "later": 0}
    return {"state": "undone" if now == before else "kept", "later": later}


def restore_allowed(state, seen, head):
    """Only the version that the person saw is put back."""
    return state == "kept" and bool(head) and seen == head


def restore_branch(number, head):
    return f"blasto/restore-{number}-{head[:7]}"


def restore_branch_name(name):
    return re.fullmatch(r"blasto/restore-[0-9]+-[0-9a-f]{7}", name) is not None


def restore_next(merged, refused, tries):
    if merged:
        return "done"
    return "again" if refused == "405" and tries < 3 else "open"


class Restorer:
    def __init__(self, repo, number, token, request, conflict, title):
        self.api = f"https://api.github.com/repos/{repo}/"
        self.owner = repo.split("/")[0]
        self.number, self.token, self.request, self.conflict, self.title = number, token, request, conflict, title

    def read(self, path):
        return self.request(self.api + path, self.token)

    def commit(self, sha):
        return self.read("git/commits/" + sha)

    def look(self):
        none = {"view": restore_state(), "head": "", "tree": "", "base": ""}
        pull = self.read(f"pulls/{self.number}")
        base, merge = pull["base"]["ref"], pull.get("merge_commit_sha")
        if pull.get("merged") is not True or not merge:
            return none
        kept, head = self.commit(merge), self.read("git/ref/heads/" + quote(base))["object"]["sha"]
        if not kept["parents"]:
            return none
        parent = kept["parents"][0]["sha"]
        # After a rebase the commit before the last one still belongs to the pull request.
        rebased = len(kept["parents"]) == 1 and pull.get("commits", 1) > 1 and any(
            row["number"] == self.number for row in self.read(f"commits/{parent}/pulls?per_page=100"))
        before, now = self.commit(parent)["tree"]["sha"], self.commit(head)["tree"]["sha"]
        compare = self.read(f"compare/{merge}...{head}?per_page=1")
        view = restore_state(merged=True, rebased=rebased, before=before, kept=kept["tree"]["sha"], now=now,
                             order=compare["status"], later=compare["ahead_by"])
        by = None
        if view["state"] == "undone":
            # The pull request that went back can itself be taken back.
            by = next((row["number"] for row in self.read(f"commits/{head}/pulls?per_page=100")
                       if row.get("merged_at") and restore_branch_name(row["head"]["ref"])), None)
        return {"view": view | {"sha": head, "by": by}, "head": head, "tree": before, "base": base}

    def restore(self, seen):
        found = self.look()
        head, tree = found["head"], found["tree"]
        if not restore_allowed(found["view"]["state"], seen, head):
            raise self.conflict()
        branch = restore_branch(self.number, head)
        sha = self.request(self.api + "git/commits", self.token,
                           {"message": self.title, "tree": tree, "parents": [head]}, "POST")["sha"]
        try:
            self.request(self.api + "git/refs", self.token, {"ref": "refs/heads/" + branch, "sha": sha}, "POST")
        except HTTPError as exc:
            if exc.code != 422:
                raise
            # An earlier try got this far and its answer was lost. Only the same step is continued.
            sha = self.read("git/ref/heads/" + branch)["object"]["sha"]
            earlier = self.commit(sha)
            if earlier["tree"]["sha"] != tree or [row["sha"] for row in earlier["parents"]][:1] != [head]:
                raise self.conflict() from None
        pulls = self.read("pulls?state=open&head=" + quote(f"{self.owner}:{branch}", safe=""))
        pull = pulls[0] if pulls else self.request(self.api + "pulls", self.token, {
            "title": self.title, "body": f"Blasto restore of #{self.number}", "head": branch, "base": found["base"]}, "POST")
        tries, step = 0, "again"
        while step == "again":
            tries += 1
            if tries > 1:
                time.sleep(1)  # GitHub needs a moment before it knows that a new pull request can be merged
            refused, merged = "", {}
            try:
                merged = self.request(f"{self.api}pulls/{pull['number']}/merge", self.token, {"sha": sha}, "PUT")
            except HTTPError as exc:
                refused = str(exc.code)
            step = restore_next(merged.get("merged") is True, refused, tries)
        return {"restored": step == "done", "number": pull["number"], "url": pull["html_url"]}
