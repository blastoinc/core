"""Repository-scoped VCS operations. Only POST prs/<number>/merge can merge."""
import json
import os
import re
from urllib.parse import quote, unquote
from urllib.request import Request, urlopen

from .models import check_repo

PROVIDERS = ("github", "bitbucket", "origin")
PRODUCTS = ("core", "vibe", "bots", "blasto")
HOSTS = {"github.com": "github", "bitbucket.org": "bitbucket",
         "origin.cursor.com": "origin", "origin.grok.com": "origin"}
STRATEGIES = {"merge": "merge_commit", "squash": "squash", "rebase": "fast_forward"}


def repository(repo, provider=None):
    detected = None
    if repo.startswith("origin://"):
        detected, repo = "origin", repo[9:]
    elif match := re.fullmatch(r"(?:(?:https?|ssh)://)?(?:git@)?([^/:]+\.[^/:]+)[:/](.+/.+)", repo):
        detected, repo = HOSTS[match[1].lower()], match[2]
    repo = repo.rstrip("/").removesuffix(".git")
    check_repo(repo)
    provider = provider or detected or "github"
    if provider not in PROVIDERS or detected and provider != detected:
        raise ValueError("Invalid provider")
    return dict(provider=provider, repo=repo)


def detect_provider(repo, provider=None):
    return repository(repo, provider)["provider"]


def required(data, key):
    value = data[key]
    if not isinstance(value, str) or not value.strip():
        raise ValueError(key)
    return value


def request(method, url, token, payload=None):
    headers = {"Accept": "application/json", "Content-Type": "application/json", "User-Agent": "agent-foreman"}
    req = Request(url, json.dumps(payload).encode() if payload is not None else None, headers, method=method)
    req.add_unredirected_header("Authorization", "Bearer " + token)
    with urlopen(req, timeout=15) as response:
        return json.loads(response.read() or b'{"ok":true}')


def execute(provider, repo, token, method, path, data):
    check_repo(repo)
    bb = provider == "bitbucket"
    origin = provider == "origin"
    root = {
        "github": "https://api.github.com/repos",
        "bitbucket": "https://api.bitbucket.org/2.0/repositories",
        "origin": os.getenv("ORIGIN_API_URL", "https://api.origin.cursor.com/v1").rstrip("/") + "/origin/repos",
    }[provider]
    if not root.startswith("https://") or not token:
        raise ValueError("Invalid VCS configuration")

    def call(route, body=None, verb=method):
        return request(verb, f"{root}/{repo}/{route}", token, body)

    def listing(route, key):
        result = call(route)
        return result if isinstance(result, list) else result["values" if bb else key]

    pulls = "pullrequests" if bb else "pulls"
    runs = "pipelines" if bb else "actions/runs"
    if path == "prs":
        if method == "GET":
            return listing(pulls, "pullRequests")
        if method == "POST":
            title, head, base = (required(data, k) for k in ("title", "head", "base"))
            body = data.get("body", "")
            if bb:
                return call(pulls, dict(title=title, description=body, source={"branch": {"name": head}},
                                        destination={"branch": {"name": base}}))
            return call(pulls, dict(title=title, head=head, base=base, body=body))
    if match := re.fullmatch(r"prs/([1-9][0-9]*)(?:/(reviews|comments|merge-status|merge))?", path):
        number, action = match.groups()
        pr = f"{pulls}/{number}"
        comments = (pr if bb or origin else f"issues/{number}") + "/comments"
        if method == "GET":
            if not action:
                return call(pr)
            if action == "reviews":
                return call(pr)["participants"] if bb else listing(pr + "/reviews", "reviews")
            if action == "comments":
                return listing(comments, "comments")
            if action == "merge-status":
                if bb:
                    result = call(pr + "/mergeability/checks")
                    flags = [check.get("blocking") for check in result.get("values", [])]
                    complete = flags and not result.get("next") and all(flag is False for flag in flags)
                    return dict(mergeable=False if any(flags) else True if complete else None, details=result)
                result = call(pr + ("/mergeability" if origin else ""))
                blocked = result.get("state", "open").lower() != "open" or result.get("draft")
                return dict(mergeable=False if blocked else result.get("mergeable"), details=result)
        if method == "POST":
            if action == "comments":
                body = required(data, "body")
                return call(comments, {"content": {"raw": body}} if bb else {"body": body})
            if action == "reviews":
                event = required(data, "event").upper()
                if event not in ("APPROVE", "REQUEST_CHANGES", "COMMENT"):
                    raise ValueError("Invalid review")
                if bb:
                    if event == "COMMENT":
                        return call(comments, {"content": {"raw": required(data, "body")}})
                    return call(pr + ("/approve" if event == "APPROVE" else "/request-changes"))
                return call(pr + "/reviews", dict(event=event, body=data.get("body", "")))
            if action == "merge":
                strategy = data.get("method", "merge")
                mapped = STRATEGIES[strategy]
                if bb:
                    return call(pr + "/merge", dict(merge_strategy=mapped))
                if origin:
                    payload = dict(mergeMethod=strategy)
                    if data.get("sha"):
                        payload["expectedHeadSha"] = data["sha"]
                    return call(pr + "/merge", payload)
                payload = dict(merge_method=strategy)
                if data.get("sha"):
                    payload["sha"] = data["sha"]
                return call(pr + "/merge", payload, "PUT")
    if method == "GET" and path == "actions":
        return listing(runs, "workflowRuns" if origin else "workflow_runs")
    if method == "POST" and path == "actions/trigger":
        ref = required(data, "ref")
        if bb:
            target = dict(type="pipeline_ref_target", ref_type="branch", ref_name=ref)
            if data.get("workflow"):
                target["selector"] = dict(type="custom", pattern=data["workflow"])
            return call(runs, dict(target=target))
        workflow = required(data, "workflow")
        if not re.fullmatch(r"[\w.-]+", workflow, re.ASCII) or workflow in (".", ".."):
            raise ValueError("Invalid workflow")
        return call(f"actions/workflows/{workflow}/dispatches", dict(ref=ref, inputs=data.get("inputs", {})))
    step = re.fullmatch(r"actions/([a-zA-Z0-9_{}-]+)/steps/([a-zA-Z0-9_{}-]+)(/trigger)?", unquote(path))
    if bb and step:
        route = f"pipelines/{quote(step[1])}/steps/{quote(step[2])}"
        if method == "POST" and step[3]:
            return call(route + "/start")
        if method == "GET" and not step[3]:
            return call(route)
    if match := re.fullmatch(r"actions/([a-zA-Z0-9_{}-]+)/(cancel|steps)", unquote(path)):
        run = runs + "/" + quote(match[1])
        if method == "POST" and match[2] == "cancel":
            return call(run + ("/stopPipeline" if bb else "/cancel"))
        if method == "GET" and match[2] == "steps":
            return listing(run + ("/steps" if bb else "/jobs"), "jobs")
    raise ValueError("Invalid VCS operation")
