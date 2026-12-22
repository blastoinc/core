"""Local dashboard. Only expose it to trusted clients."""

import json
import os
import re
import time
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, auth, human, reviews
from .events import recent
from .fleet import Conflict, Denied, Fleet, LocalJob


def format_quota_reset(iso_str, now=None):
    try:
        reset = datetime.fromisoformat(iso_str)
    except (TypeError, ValueError):
        return iso_str or ""
    reset = reset.replace(tzinfo=reset.tzinfo or timezone.utc)
    now = now or datetime.now(timezone.utc)
    seconds = (reset - now.replace(tzinfo=now.tzinfo or timezone.utc)).total_seconds()
    if seconds <= 0:
        return "Reset due"
    minutes = int(seconds // 60)
    hours = minutes // 60
    left = f"{hours // 24}d {hours % 24}h" if hours >= 24 else f"{hours}h {minutes % 60}m"
    return f"{left} left · resets {reset:%b} {reset.day}, {reset.hour % 12 or 12}:{reset:%M %p}"


def control(runner, action, max_jobs=None):
    root = runner.state.root
    stop, paused = root / "STOP", root / "PAUSED"
    if action == "pause":
        root.mkdir(parents=True, exist_ok=True)
        paused.touch()
        stop.touch()
    elif action == "resume":
        stop.unlink(missing_ok=True)
        paused.unlink(missing_ok=True)
    elif action == "max_jobs" and type(max_jobs) is int and max_jobs > 0:
        runner.config.max_jobs = max_jobs
    else:
        raise ValueError("invalid action")


def snapshot(runner, exclude=()):
    jobs = runner.state.all()
    visible = [j for j in jobs if j.task_id not in exclude]
    counts = Counter(j.status for j in visible)
    active = Counter(j.provider for j in jobs if j.status == "running")
    providers = {}
    for name, provider in runner.config.providers.items():
        until = runner.router.states[name].unavailable_until
        path = runner.state.root / "cooldowns" / f"{name}.json"
        cooldown = max(0, until - time.monotonic())
        if path.exists():
            cooldown = max(cooldown, json.loads(path.read_text())["until"] - time.time())
        providers[name] = {
            "active": active[name],
            "max_concurrency": provider.max_concurrency,
            "cooldown_s": round(cooldown, 1),
        }
    metrics = runner.router.metrics()
    for n, m in metrics.items():
        attempts = [(i, a) for j in jobs for i, a in enumerate(j.attempts) if a["provider"] == n]
        if len(attempts) > m["completed"] + m["failed"]:
            ok = sum(a["outcome"] == "ok" for _, a in attempts)
            m.update(
                completed=ok,
                failed=len(attempts) - ok,
                fallbacks=sum(i > 0 for i, _ in attempts),
                rate_limits=sum(a["outcome"] in ("rate_limited", "quota_exceeded") for _, a in attempts),
                avg_duration_s=sum(a["duration_s"] for _, a in attempts) / len(attempts),
            )
        m.update(active_jobs=active[n], cooldown_remaining_s=providers[n]["cooldown_s"])
    return {
        "provider_metrics": metrics,
        "version": __version__,
        "providers": providers,
        "max_jobs": runner.config.max_jobs,
        "paused": (runner.state.root / "STOP").exists(),
        "jobs": [asdict(j) for j in visible],
        "counts": {key: counts[key] for key in ("waiting", "running", "review", "needs_human", "blocked")},
    }


def artifacts(directory, limit=-1):
    result = {}
    for key, file in (("patch", "change.patch"), ("report", "report.md"), ("tasks", "tasks.json")):
        path = directory / file
        if path.is_file():
            with path.open(encoding="utf-8", errors="replace") as source:
                result[key] = source.read(limit)
    return result


def server(runner, host="127.0.0.1", port=8765, lease_ttl=120):
    fleet = Fleet(runner.state.root, lease_ttl)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # the live inspector polls frequently

        def send(self, body, mime="application/json", code=200, cookie=""):
            data = (body if isinstance(body, str) else json.dumps(body)).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            if cookie:
                self.send_header("Set-Cookie", cookie)
            if code == 302:
                self.send_header("Location", body)
                self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(data)

        def route(self, data=None):
            path = self.path.split("?")[0]
            cookies = self.headers.get("Cookie", "")
            if self.command != "GET" and cookies and self.headers.get("Sec-Fetch-Site") == "cross-site":
                self.send({}, code=403)
                return True
            if path == "/":
                mode = fleet.sign_in(cookies)
                # The dashboard page holds no data. ?auth=token opens it for API token users.
                by_token = "auth=token" in self.path.partition("?")[2].split("&")
                self.send(LOGIN.replace("__MODE__", mode) if mode and not by_token else HTML, "text/html")
                return True
            try:
                result = fleet.handle(
                    self.command,
                    self.path,
                    data or {},
                    self.headers.get("Authorization", ""),
                    os.getenv("FOREMAN_PUBLIC_URL", "https://localhost"),
                    cookies,
                )
                if isinstance(result, tuple):
                    code, body, cookie = result
                    self.send(body, code=code, cookie=cookie)
                    return True
                if isinstance(result, LocalJob):
                    record = runner.state.load(result.task_id)
                    if not record:
                        return False
                    directory = runner.state.job_dir(record.task_id)
                    job = reviews.present(asdict(record), "default", result.reviews, runner.state)
                    result = dict(job, **artifacts(directory), events=recent(directory))
                if path == "/api/state" and result:
                    # Like the detail endpoint, prefer fleet results for duplicate IDs.
                    pid = result["project"]
                    exclude = {j["task_id"] for j in result["jobs"]} if pid == "default" else ()
                    local = snapshot(runner, exclude)
                    local["project"] = pid
                    if pid == "default":
                        local["jobs"] = [
                            reviews.present(j, pid, result["reviews"], runner.state) for j in local["jobs"]
                        ]
                    else:
                        local["jobs"] = []
                        local["counts"] = dict.fromkeys(local["counts"], 0)
                    local["jobs"].extend(result["jobs"])
                    local["provider_metrics"].update(result["provider_metrics"])
                    for j in result["jobs"]:
                        local["counts"][j["status"]] = local["counts"].get(j["status"], 0) + 1
                    result = dict(local, nodes=result["nodes"])
                if result is None:
                    return False
                self.send(result)
            except Denied:
                self.send({}, code=401)
            except Conflict:
                self.send({}, code=409)
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                self.send({"error": "Invalid request or upstream failure"}, code=400)
            return True

        def do_GET(self):
            if self.route():
                return
            path = self.path.split("?")[0]
            if path == "/api/events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                try:
                    while True:
                        data = "update"
                        self.wfile.write(f"data: {data}\n\n".encode())
                        self.wfile.flush()
                        time.sleep(1)
                except OSError:
                    return
            self.send_error(404)

        def do_POST(self):
            try:
                size = int(self.headers.get("Content-Length", 0))
                if not 0 <= size <= 16000000 or (
                    size and self.headers.get_content_type() != "application/json"
                ):
                    raise ValueError("expected JSON")
                data = json.loads(self.rfile.read(size) or b"{}")
                if not isinstance(data, dict):
                    raise TypeError("expected an object")
                if self.route(data):
                    return
                if self.command == "PUT":
                    return self.send_error(404)
                path = self.path.partition("?")[0]
                if path == "/api/control" and data.get("action") in ("pause", "resume"):
                    control(runner, data["action"])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/answer", path):
                    human.answer(runner.state, match[1], data.get("answer"))
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/append", path):
                    human.append(runner.state, match[1], data.get("text"))
                else:
                    return self.send_error(404)
                self.send({"ok": True})
            except human.NotQueued as exc:
                self.send({"error": str(exc)}, code=409)
            except (TypeError, ValueError) as exc:
                self.send({"error": str(exc)}, code=400)

        do_PUT = do_POST

    return ThreadingHTTPServer((host, port), Handler)


LOGIN = """<!doctype html><html lang="en" data-mode="__MODE__"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Agent Foreman</title>
<style>:root{color-scheme:light dark}body{background:Canvas;color:CanvasText;text-align:center;max-width:380px;margin:20vh auto;padding:0 20px;font:16px/1.5 system-ui}
a,button,input{box-sizing:border-box;display:block;width:100%;padding:13px 20px;margin:12px 0;border:1px solid #8886;border-radius:10px;font:inherit}
a,#link{background:#ad4828;color:white;text-decoration:none}button,summary{cursor:pointer}details{margin-top:24px}label{text-align:left}[hidden]{display:none!important}</style>
<h1>Agent Foreman</h1><a id="github" href="/auth/github/login">Sign in with GitHub</a>
<p id="note" role="status"></p>
<details id="more"><summary>Use the API token</summary><form id="form">
<label>API token<input id="key" type="password" autocomplete="off" required></label>
<button id="link">Link a GitHub account</button>
<button id="use" type="button">Continue with API token</button>
<button id="reset" type="button">Reset GitHub sign-in</button></form></details>
<script>
const $=id=>document.getElementById(id), mode=document.documentElement.dataset.mode
function dashboard(){
  const query=new URLSearchParams(location.search)
  query.set('auth','token')
  location.replace('/?'+query+location.hash)
}
if(sessionStorage.foreman)dashboard()
$('github').hidden=mode==='setup'||mode==='token'
$('link').hidden=mode==='env'||mode==='token'
$('reset').hidden=mode!=='ready'
$('more').open=mode==='setup'||mode==='token'
if(mode==='setup'){
  $('link').textContent='Sign in with GitHub'
  $('note').textContent='First time here? Enter your API token once to set up GitHub sign-in. GitHub will ask you to create a small app that can only identify you.'
}
if(mode==='token')$('note').textContent='Set FOREMAN_PUBLIC_URL on the server to enable GitHub sign-in.'
if(location.hash==='#unlinked'){
  $('note').textContent='That GitHub account is not linked yet. Enter the API token once to link it.'
  $('more').open=true
}
async function send(action){
  const headers={Authorization:'Bearer '+$('key').value,'Content-Type':'application/json'}
  const r=await fetch('/auth/github/'+action,{method:'POST',headers})
  if(!r.ok)throw Error({401:'That API token was not accepted.',503:'Set FOREMAN_API_TOKEN on the server first.'}[r.status]||'Request failed ('+r.status+').')
  return r.json()
}
function use(){
  if(!$('form').reportValidity())return
  sessionStorage.foreman=$('key').value
  dashboard()
}
$('use').onclick=use
$('reset').onclick=async()=>{
  if(!$('form').reportValidity()||!confirm('Unlink every GitHub account and set up sign-in again?'))return
  try{await send('reset');location.replace('/')}catch(e){$('note').textContent=e.message}
}
$('form').onsubmit=async e=>{
  e.preventDefault()
  if($('link').hidden)return use()
  try{
    const next=await send('setup')
    if(next.url)return location.assign(next.url)
    const form=document.createElement('form'), field=document.createElement('input')
    form.method='post';form.action=next.action;form.hidden=true
    field.name='manifest';field.value=JSON.stringify(next.manifest)
    form.append(field);document.body.append(form);form.submit()
  }catch(e){$('note').textContent=e.message}
}
</script></html>"""


HTML = r"""<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Foreman</title>
<style>
:root{color-scheme:light;--bg:#f7f6f2;--card:#fffefa;--ink:#302d29;--muted:#716e68;--line:#dedbd4;--accent:#ad4828;--blue:#315d99;--good:#10734f;--bad:#bc3438}
:root.dark{color-scheme:dark;--bg:#1f1e1d;--card:#282725;--ink:#eeeae3;--muted:#b2aba1;--line:#45413d;--accent:#f29a75;--blue:#a0cafa;--good:#70dbab;--bad:#ff9393}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--bg);font:15px/1.55 system-ui;overflow-wrap:anywhere}
header,nav,article,aside,dialog{background:var(--card);color:inherit;border:1px solid var(--line);padding:18px;border-radius:14px;min-width:0}
header,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header{border-radius:0;padding:12px 3vw}strong{font-size:19px;margin-right:auto}
button,input,select,textarea{background:var(--card);color:inherit;border:1px solid var(--line);padding:9px 13px;border-radius:9px;font:inherit;max-width:100%}
button,summary{cursor:pointer}button:hover,.selected{color:var(--accent);border-color:var(--accent)}.primary{background:#ac4628;color:white;border-color:transparent}.primary:hover{color:white;filter:brightness(1.13)}
#send{min-width:132px}#send:disabled{cursor:default;filter:none;background:var(--line);color:var(--muted)}
#send[aria-busy=true]{cursor:progress;background:#ac4628;color:white}
#send[aria-busy=true]::before{content:"";display:inline-block;width:.8em;height:.8em;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;margin-right:7px;vertical-align:-.12em}
@media(prefers-reduced-motion:no-preference){#send[aria-busy=true]::before{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(1turn)}}}
#queueStatus{font-weight:600}
textarea{width:100%;min-height:115px;resize:vertical}small,summary{color:var(--muted)}h2{font-size:19px;margin:0 0 12px}h3{font-size:16px}
.layout{display:grid;grid-template-columns:210px minmax(0,1fr);gap:22px;max-width:1520px;margin:24px auto;padding:0 3vw}
nav{align-self:start;padding:10px;position:sticky;top:12px}nav button,aside button{display:block;width:100%;text-align:left;margin-bottom:4px;border-color:transparent}
#jobs button{font-weight:600}#jobs small,#title small{display:block;font-size:13px;font-weight:400}
main{display:grid;grid-template-columns:minmax(190px,29%) minmax(0,1fr);gap:14px}article,aside{margin-bottom:14px}
pre,code{background:var(--bg);white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border-radius:9px;font:13px/1.6 monospace}
pre{max-height:52vh;overflow:auto}details{padding:7px 0;border-bottom:1px solid var(--line)}.plus,[data-status=review]{color:var(--good)}.minus,#error,[data-status=blocked]{color:var(--bad)}
.hunk,[data-status=needs_human],#thinking{color:var(--accent)}.badge{font-size:12px;border-radius:20px;padding:3px 9px;background:var(--bg)}
#thinking{animation:pulse 1.5s infinite alternate}@keyframes pulse{to{opacity:.4}}
dialog{width:min(540px,94vw)}dialog::backdrop{background:#14110d88}.track{height:7px;border-radius:12px;background:var(--line);overflow:hidden;margin:6px 0 12px}
.fill{height:100%;border-radius:inherit;transition:width .35s}.quota{display:block;font-size:22px;margin-top:14px}
#metrics,#nodes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
#metrics article,#nodes article{margin:0}.badge{font-weight:600;border:1px solid var(--line)}
#metrics p{margin:14px 0 6px}button,select,input:not([type=checkbox]){min-height:44px}
dialog form,dialog label{display:grid;gap:10px}dialog input{width:100%}
#taskModel,#providerModel,#workersAi input{flex:1;min-width:min(260px,100%)}
.caution{border-left:4px solid var(--accent);background:var(--bg);padding:14px;border-radius:8px}
#projects{max-width:220px}#settings code{padding:4px}a{color:var(--accent)}
#submit .row+.row{margin-top:10px}
@media(max-width:760px){#metrics,#nodes{grid-template-columns:minmax(0,1fr)}}
#menu,[hidden]{display:none!important}#error{padding:0 3vw}#quick{border-left:4px solid var(--accent)}#quick button{float:right}
@media(max-width:850px){.layout{display:block}#menu{display:block!important}nav{display:none;position:fixed;top:68px;left:10px;z-index:2;box-shadow:0 20px 60px #0003}nav.open{display:block}}
@media(max-width:620px){main{display:block}aside{max-height:240px;overflow:auto}header{gap:5px}strong{font-size:16px}button{padding:8px}#version{display:none}}
.icon{width:17px;height:17px;flex:none;vertical-align:-3px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#inbox{padding:0 18px 14px}#inbox button,#reviewActions button{display:inline-flex;align-items:center;justify-content:center;gap:7px;font-weight:550}
#reviewTabs{gap:2px;flex-wrap:nowrap}#reviewTabs button{border:0;border-bottom:3px solid transparent;border-radius:0;padding:16px 13px;color:var(--muted)}
#reviewTabs [aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
#reviewTabs [aria-pressed=true] .badge{background:var(--accent);border-color:var(--accent);color:var(--card)}
#approveAll{margin:6px 0 6px auto;color:var(--accent)}#reviewFilters{border-top:1px solid var(--line);padding-top:14px}
#reviewFilters select{flex:1 1 140px;min-width:0}#reviewFilters label{flex:3 1 200px;position:relative}
#reviewFilters .icon{position:absolute;left:13px;top:14px;color:var(--muted)}#search{padding-left:38px;width:100%}
#batch{padding-top:14px}#batch strong{font-size:15px}#reviewActions{gap:7px}#reviewActions button{padding:7px 11px}
#reviewActions .approve{background:var(--good);color:var(--card);border-color:transparent}
button:disabled{opacity:.55;cursor:default}
#reviewNotice{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);width:max-content;max-width:94vw;z-index:1;
  margin:0;background:var(--ink);color:var(--card);box-shadow:0 4px 18px #0002;border-radius:12px;padding:12px 18px}
#undo{margin-left:12px;background:transparent;color:inherit;padding:0;min-height:30px;border:0;text-decoration:underline}
.reviewing{grid-template-columns:minmax(276px,35%) minmax(0,1fr);align-items:start}
.reviewing aside{padding:0;overflow:hidden;max-height:none}.reviewing #jobs{max-height:72vh;overflow:auto}
#selection,.reviewRow{display:flex;align-items:center;gap:10px;padding:12px 15px}
#selection{justify-content:space-between;font-size:14px}#selection label{display:flex;align-items:center;gap:10px;cursor:pointer}
.reviewing input[type=checkbox]{margin:0;accent-color:var(--accent);width:17px;height:17px;flex:none;cursor:pointer}
.reviewRow{border-top:1px solid var(--line);align-items:start;padding-block:0}
.reviewRow input[type=checkbox]{margin-top:16px}.reviewRow button{padding:12px 0;margin:0;min-width:0;border:0;background:none}
.reviewRow:has([aria-current=true]){box-shadow:inset 3px 0 var(--accent);background:color-mix(in srgb,var(--accent) 7%,var(--card))}
.reviewRow b{font-size:14px}.reviewRow [aria-current=true] b{color:var(--accent)}
.reviewRow small{margin-left:auto}.snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:14px;margin:3px 0}
.tags{display:flex;flex-wrap:wrap;gap:5px 8px;align-items:center;font-size:12px;color:var(--muted);margin-top:8px}
.tags .icon{width:14px;height:14px}.tag{border-radius:5px;padding:1px 7px;color:var(--tag);background:color-mix(in srgb,var(--tag) 10%,var(--card));font-weight:600}
.reviewing #title{margin:0 auto 0 0}.reviewing #promptText{background:none;padding:0;font:inherit;max-height:22vh}
#shortcuts{display:block;padding:9px 15px;border-top:1px solid var(--line)}
#single{margin-bottom:16px}#reviewStatus[data-status=cleared]{color:var(--good)}
.reviewing #artifact{border-top:1px solid var(--line)}.reviewing #artifact:empty{display:none}
#emptyReview{text-align:center;padding:48px 16px}#emptyReview p{margin:0;color:var(--muted)}
#reviewDialog h2,#reviewDialog p{margin:0}#reviewDialog form{gap:16px}#reviewDialog .row{justify-content:flex-end}
#choices{max-height:35vh;overflow:auto}#choices .row{padding:6px 0;border-top:1px solid var(--line)}
#choices span{margin-right:auto;flex:1}#choices button{min-height:36px;padding:5px 10px}
@media(max-width:720px){
  .reviewing{display:block}.reviewing #jobs{max-height:35vh}#inbox{padding:0 12px 12px}
  #reviewTabs{width:100%;justify-content:space-between}#reviewTabs button{padding:13px 5px;font-size:14px}
  #reviewTabs .icon,#shortcuts{display:none}#approveAll{width:100%;margin:0}#reviewFilters label{flex-basis:100%}
  #reviewFilters select{flex-basis:110px}#reviewActions button{padding:7px;font-size:14px}
}
</style>
<header><button id="menu" aria-label="Menu">☰</button><strong>Agent Foreman</strong>
<select id="projects" aria-label="Project Switcher"><option disabled>Project Switcher</option></select><span hidden id="github" class="row"></span>
<button id="create">+ New Project</button><small id="version"></small><button id="theme">Light / Dark</button><button class="primary" id="toggle">Start</button></header>
<div id="error" role="alert"></div>
<div class="layout"><nav id="nav">
<button class="selected">Workers</button><button>Needs Your Input <span class="badge" id="badge">0</span></button>
<button>Ready for Review <span class="badge" id="reviewBadge">0</span></button><button>AI Usage &amp; Load</button><button>Machines</button><button>Settings</button></nav>
<div>
<article id="quick"><button id="dismiss">Dismiss</button><h2>Quick Start</h2>
<ol><li>Connect GitHub in Settings or paste your spec or repo URL below.</li>
<li>Click Add Machine in Machines and paste one command on your laptop or VM.</li>
<li>Click Start if paused and answer questions in Needs Your Input.</li></ol></article>
<section id="submit"><article><h2>New work</h2>
<textarea id="spec" placeholder="Paste Markdown, a spec URL or a JSON array of tasks"></textarea>
<div class="row"><label>Depends on <input id="dependsOn" list="taskIds" placeholder="Task IDs, comma-separated" size="26"></label>
<datalist id="taskIds"></datalist>
<label><input type="checkbox" id="serial"> Run JSON tasks in order</label></div>
<div class="row"><select aria-label="Type of work" id="kind"><option value="code">Code change</option><option value="research">Research memo</option><option value="plan">Plan</option></select>
<select id="taskProvider" aria-label="Task provider"><option value="">Automatic routing</option></select>
<input hidden id="taskModel" aria-label="Task model" list="taskModels" placeholder="Model ID"><datalist id="taskModels"></datalist>
<small id="target">Current checkout</small><button id="send" class="primary" disabled>Queue work</button>
<span id="queueStatus" role="status"></span></div>
<small hidden id="paidHint">Enable Allow paid fallback in Settings and choose a provider that permits paid usage.</small></article></section>
<article id="inbox" hidden>
<div class="row"><div class="row" id="reviewTabs" role="group" aria-label="Review status">
<button data-view="ready" data-icon="inbox" aria-pressed="true">Ready <span class="badge" id="readyCount"></span></button>
<button data-view="cleared" data-icon="cleared" aria-pressed="false">Cleared <span class="badge" id="clearedCount"></span></button>
<button data-view="trash" data-icon="trash" aria-pressed="false">Trash <span class="badge" id="trashCount"></span></button>
</div><button id="approveAll" data-icon="checks" hidden><span></span></button></div>
<div class="row" id="reviewFilters">
<label data-icon="search"><input id="search" type="search" aria-label="Search work" placeholder="Search work, IDs or repos"></label>
<select id="folderFilter" aria-label="Filter by folder"></select><select id="labelFilter" aria-label="Filter by label"></select>
<button id="resetFilters" hidden>Reset filters</button></div>
<div class="row" id="batch" hidden><strong id="batchCount"></strong><button id="deselect">Deselect</button></div>
<p id="reviewNotice" role="status" hidden><span></span><button id="undo">Undo</button></p></article>
<article id="emptyReview" hidden><h2></h2><p></p></article>
<section id="work"><main id="panes"><aside><h2 id="listTitle">Workers</h2>
<div id="selection" hidden><label><input type="checkbox" id="selectAll"> Select all</label><small id="resultCount"></small></div>
<div id="jobs"></div><small id="shortcuts" hidden>J / K to navigate · X to select</small></aside>
<article><div class="row"><h2 id="title">Select a job</h2><span class="badge" id="reviewStatus" hidden></span></div>
<small id="reviewMeta" hidden></small>
<div id="thinking" hidden>● Thinking...</div><pre id="promptText"></pre>
<div id="single" hidden><div class="row" id="reviewActions">
<button data-action="approve" data-icon="check" class="approve" title="Mark as cleared in this dashboard">Approve</button>
<button data-action="reopen" data-icon="restore">Reopen</button>
<button data-action="restore" data-icon="restore">Restore</button>
<button data-action="move" data-icon="folder">Move</button>
<button data-action="labels" data-icon="label">Labels</button>
<button data-action="trash" data-icon="trash" class="minus">Trash</button>
</div></div>
<form id="answerForm" hidden><p id="question"></p><div id="options"></div><input required placeholder="Your answer"><button>Answer</button></form>
<form hidden id="appendForm"><textarea id="appendText" required aria-label="Additional instructions" placeholder="Add instructions before this task starts"></textarea><button>Append to task</button></form>
<h3 id="activityTitle">Live activity</h3><div id="activity"></div><div id="artifact"></div></article></main></section>
<section hidden id="review"><article><button id="pulls">Inspect pull requests</button><div id="prs"></div></article></section>
<section hidden id="usage"><h2>AI Usage &amp; Load</h2><div id="metrics"></div></section>
<section hidden id="machines"><article class="row"><strong>Worker Fleet</strong><button class="primary" id="join">Add Machine</button>
<button id="addServer">Add Model Server</button>
<button id="container">Add Cloudflare Container Worker</button></article>
<p id="hint" role="status"></p><div id="nodes"></div></section>
<section hidden id="settings">
<article><h2>Provider sign-in</h2><div class="row"><button id="orLogin">Sign in with OpenRouter</button>
<span id="orStatus"></span><button hidden id="orDisconnect">Disconnect</button></div>
<p>Use the official CLIs on persistent machines · <code>codex login</code> · <code>claude login</code> · <code>gemini</code></p></article>
<article><h2>Cloudflare Workers AI</h2>
<form class="row" id="workersAi">
<input required id="accountId" pattern="[A-Za-z0-9_\-]{1,128}" aria-label="Cloudflare Account ID" placeholder="Cloudflare Account ID">
<input required id="aiToken" type="password" autocomplete="off" aria-label="Workers AI API token" placeholder="API token">
<button>Connect</button><span role="status" id="aiStatus"></span><button type="button" hidden id="aiDisconnect">Disconnect</button></form>
<small>Serverless inference. Add the Workers AI preset below, choose a model and enable Allow paid fallback to use it.</small></article>
<article><h2>GitHub</h2><p id="connection"></p><div class="row"><button id="oauth" hidden>Sign in with GitHub</button><button id="logout">Sign out</button>
<input id="pat" type="password" autocomplete="off" placeholder="Personal access token"><button id="connect">Connect</button><button id="disconnect">Disconnect</button>
<select id="repo"><option value="">Current checkout</option></select></div></article>
<article><h2>Project</h2><div class="row"><label>Max active tasks <input id="projectCap" type="number" min="1" step="1" placeholder="No limit"></label>
<button id="saveProject">Save project</button> <small id="projectSaved"></small></div>
<p>Limits how many of this project's fleet tasks run at once across all machines. Leave blank for no limit.</p></article>
<article><h2>Global AI Config</h2><div class="row">
<label>Routing <select id="policy"><option value="round_robin">Take turns</option><option value="least_busy">Least busy</option><option value="weighted">Weighted</option></select></label>
<label>Parallel jobs <input type="number" id="cap" min="1" max="1024"></label>
<label>Prefer <select id="preferred"></select></label>
<label><input type="checkbox" id="included"> Subscription CLI only</label>
<label><input type="checkbox" id="paid"> Allow paid fallback</label>
<label><input type="checkbox" id="autoPr"> Auto-open GitHub PRs (auto_pr)</label></div>
<p>Add provider preset</p><div class="row" id="presets"></div>
<h3>Default model by provider</h3>
<div class="row"><select id="modelProvider" aria-label="Provider to configure"></select>
<input id="providerModel" aria-label="Default model" list="providerModels" placeholder="CLI default or custom model ID"><datalist id="providerModels"></datalist></div>
<small>Pick a model or type a custom ID. The Model Server Nodes preset routes to an available server offering that model.</small>
<details id="advanced"><summary>Advanced JSON</summary><textarea id="json" rows="16"></textarea></details>
<p><button class="primary" id="save">Save settings</button> <small id="saved"></small></p></article></section>
</div></div>
<dialog id="modal"><h2>Add Machine</h2>Install agent-foreman, open your repository and sign in with <pre>codex login</pre>or<pre>claude auth login</pre>
Use Copy command to include the private token. Run the command once in that checkout.<pre id="command"></pre><button id="copy">Copy command</button> <button id="close">Done</button></dialog>
<dialog id="serverDialog"><h2>Add Model Server</h2>
<form id="serverForm">
<label>Setup<select id="serverMode"><option>CLI</option><option>Docker</option><option value="external">External URL</option></select></label>
<small id="serverNote"></small>
<label>Node ID<input required id="serverId" placeholder="gpu-1" pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"></label>
<label>Backend<select id="backend"><option value="ollama">Ollama</option><option value="vllm">vLLM</option>
<option value="llamacpp">llama.cpp</option><option value="openai_compatible">OpenAI-compatible</option></select></label>
<label>Endpoint URL reachable by workers<input required type="url" id="endpoint" placeholder="http://gpu.example.org:11434"></label>
<label id="externalModels">Models<input id="models" required placeholder="qwen2.5-coder:7b, llama3"></label>
<label>Max concurrency<input required id="serverCapacity" min="1" type="number" value="1"></label>
<label>Labels<input id="serverLabels" placeholder="gpu, local"></label>
<div class="row"><button class="primary" id="serverAction"></button><button type="button" onclick="this.closest('dialog').close()">Cancel</button></div></form>
<div hidden id="serverPreset"><p>Run this command in Bash. Copy the private node token separately and paste it at the hidden prompt.</p>
<pre id="serverCommand"></pre>
<div class="row"><button id="copyPreset">Copy command</button><button id="copyToken">Copy node token</button>
<button onclick="this.closest('dialog').close()">Done</button></div></div></dialog>
<dialog id="newProject"><h2>New Project</h2><form id="projectForm">
<label>Name<input id="projectName" required></label><label>Project ID<input id="pid" required pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"></label>
<label>Repositories · primary first<input id="repos" required placeholder="owner/api, owner/web"></label>
<label>Tasks URL (optional)<input id="tasksUrl" type="url"></label>
<label>Max active tasks (optional)<input id="newProjectCap" type="number" min="1" step="1" placeholder="No limit"></label>
<div class="row"><button class="primary">Create project</button><button type="button" onclick="this.closest('dialog').close()">Cancel</button></div></form></dialog>
<dialog id="cloud"><h2>Add Cloudflare Container Worker</h2>
<p class="caution">Cloudflare Containers are ephemeral and spin down when idle. They work best with API keys or OpenRouter. If you're using subscription logins without an API key (like ChatGPT Codex or Claude CLI) or need persistent local files/caches, connect a persistent Mac or Linux machine instead.</p>
<form id="cloudForm"><label>Worker name<input id="nodeName" required placeholder="cloud-1"></label>
<label>Parallel jobs<input id="capacity" type="number" min="1" required value="1"></label>
<label>API providers from Settings<input id="cloudProviders" list="apiProviders" required placeholder="openrouter_free, openai_compatible"></label>
<datalist id="apiProviders"></datalist>
<small>Save provider presets in Settings first. Connect OpenRouter or set API keys in Cloudflare secrets. Uses the project's primary public repository.</small>
<label>Labels<input id="nodeLabels" placeholder="linux, cloud"></label>
<div class="row"><button class="primary">Add worker</button><button type="button" onclick="this.closest('dialog').close()">Cancel</button></div></form></dialog>
<dialog id="reviewDialog" aria-labelledby="actionTitle"><form id="reviewForm">
<h2 id="actionTitle"></h2><p id="actionSummary"></p>
<div id="choices"></div><label id="nameLabel"><span></span><input id="reviewName" required autocomplete="off"></label>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="primary" id="applyAction"></button></div>
</form></dialog>
<script>
const $=id=>document.getElementById(id), form=$('answerForm'), input=form.querySelector('input')
const project=new URLSearchParams(location.search).get('project')||'default'
const repoKey=project==='default'?'repo':'repo:'+project
let current, lastRefresh=0, lastJob='', refreshId=0, inspectId=0
let token=sessionStorage.foreman||'', selected='', page=0, paused=false, asked='', cfg, repo=localStorage[repoKey]||''
const labels={running:'Working',waiting:'Queued',needs_human:'Waiting for You',review:'Ready for Review',completed:'Ready for Review',blocked:'Blocked'}
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
function showJobTitle(el,j,...details){
  const title=j.title||j.task_id
  el.textContent=title
  add(el,'small',[title!==j.task_id&&j.task_id,...details].filter(Boolean).join(' · '))
}
function theme(dark){document.documentElement.classList.toggle('dark',dark);$('theme').textContent=dark?'☀ Light':'☾ Dark'}
theme(localStorage.theme?localStorage.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches)
$('theme').onclick=()=>{theme(!document.documentElement.classList.contains('dark'));localStorage.theme=document.documentElement.className||'light'}
$('quick').hidden=!!localStorage.dismiss
$('dismiss').onclick=()=>{localStorage.dismiss='1';$('quick').hidden=true}
$('menu').onclick=()=>$('nav').classList.toggle('open')
async function api(path,data,method=data?'POST':'GET'){
  const url=new URL('/api/'+path,location.origin)
  url.searchParams.set('project',project)
  const headers={'Content-Type':'application/json'}
  if(token)headers.Authorization='Bearer '+token
  const r=await fetch(url,{headers,method,body:JSON.stringify(data)})
  if(r.status===401){
    token='';sessionStorage.removeItem('foreman')
    const me=await (await fetch('/api/auth/me')).json()
    if(!me.sign_in)throw Error('Set FOREMAN_API_TOKEN on the server to use this feature.')
    location.replace(project==='default'?'/':'/?project='+encodeURIComponent(project))
    await new Promise(()=>{})
  }
  if(r.status===409 && path==='review')throw Object.assign(Error('Work changed. Nothing was updated. Check your selection and try again.'),{status:r.status})
  if(r.status===409)throw Object.assign(Error('Not saved. The task already started, or that name or ID is taken.'),{status:r.status})
  if(!r.ok)throw Object.assign(Error('Request failed ('+r.status+'). Check your settings and credentials.'),{status:r.status})
  $('error').textContent=''
  return path==='events'?r.body:r.json()
}
Array.from($('nav').children).forEach((b,i)=>b.onclick=async()=>{
  page=i;selected='';lastJob='';$('nav').classList.remove('open')
  checked.clear();lastList='';shown=[];inspected=null
  $('quick').hidden=i===2||!!localStorage.dismiss
  $('panes').classList.toggle('reviewing',i===2)
  $('listTitle').hidden=i===2
  $('selection').hidden=$('shortcuts').hidden=$('inbox').hidden=i!==2
  $('emptyReview').hidden=$('single').hidden=$('reviewMeta').hidden=$('reviewStatus').hidden=$('batch').hidden=true
  if(i===2){view='ready';clearFilters();$('approveAll').hidden=$('reviewNotice').hidden=true}
  for(const x of $('nav').children)x.classList.toggle('selected',x===b)
  for(const [key,on] of Object.entries({submit:i===0,work:i<2,review:i===2,usage:i===3,machines:i===4,settings:i===5}))$(key).hidden=!on
  $('listTitle').textContent=['Workers','Needs Your Input','Ready for Review'][i]||''
  if(i===5)await settings()
  await refresh()
})
async function inspect(id){
  const request=++inspectId
  if(id!==selected||!id){
    inspected=null
    $('single').hidden=$('reviewMeta').hidden=$('reviewStatus').hidden=true
    lastJob=''
    for(const key of ['activity','artifact','promptText'])$(key).replaceChildren()
    $('title').textContent=id||'No jobs here yet'
    form.hidden=$('appendForm').hidden=$('thinking').hidden=$('activityTitle').hidden=true
  }
  selected=id
  if(!id)return
  const j=await api('jobs/'+id)
  if(request!==inspectId||selected!==id)return
  if(page===2 && (!j.review||reviewView(j)!==view))return
  const serialized=JSON.stringify(j)
  if(serialized===lastJob)return
  lastJob=serialized
  const reviewing=page===2
  showJobTitle($('title'),j,j.repo,!reviewing&&statusText(j))
  if(reviewing){
    inspected=j
    $('reviewStatus').hidden=false
    $('reviewStatus').dataset.status=view
    $('reviewStatus').textContent=view==='trash'?'From '+(j.review.cleared?'Cleared':'Ready'):statusText(j)
    $('reviewMeta').textContent=[j.node_id||j.stream,j.result_provider||j.provider,j.model||j.requested_model].filter(Boolean).join(' · ')
    $('reviewMeta').hidden=!$('reviewMeta').textContent
    selectionChanged()
  }
  $('thinking').hidden=j.status!=='running'
  $('promptText').textContent=(j.depends_on?.length?'Depends on '+j.depends_on.join(', ')+'\n\n':'')+j.prompt+(j.additions||[]).map(a=>'\n\nAdded: '+a.text).join('')
  $('appendForm').hidden=j.status!=='waiting'
  if($('appendForm').dataset.job!==id){$('appendForm').dataset.job=id;$('appendText').value=''}
  const log=$('activity'), open=Array.from(log.children,x=>x.open)
  log.replaceChildren()
  for(const [i,e] of (j.events||[]).entries()){
    if(['thinking','command','tool_call','file_edit'].includes(e.type)){
      const row=add(log,'details',''), thought=e.type==='thinking'
      add(row,'summary',thought?'Thinking':'Tool / Command · '+String(e.data?.input?.file_path||e.data?.input?.command||e.summary).slice(0,110))
      add(row,'pre',thought?e.summary:JSON.stringify(e.data,null,2))
      row.open=open[i]||false
    }else add(log,'p',e.summary)
  }
  if(j.error)add(log,'pre',j.error).className='minus'
  $('activityTitle').hidden=reviewing&&!log.childElementCount
  $('activityTitle').textContent=reviewing?'Activity':'Live activity'
  const out=$('artifact');out.replaceChildren()
  if(reviewing)$('activityTitle').before(out)
  else log.after(out)
  if(typeof j.pr_url==='string'&&j.pr_url.startsWith('https://github.com/'))
    add(out,'a','View PR').href=j.pr_url
  if(j.pr_error)add(out,'pre',j.pr_error).className='minus'
  if(j.patch){
    if(reviewing)add(out,'h3','Patch')
    const diff=add(out,'pre','')
    for(const line of j.patch.split('\n'))add(diff,'span',line+'\n').className=({'+':'plus','-':'minus','@':'hunk'})[line[0]]||''
  }
  if(j.report)for(const l of j.report.split('\n'))add(out,/^#/.test(l)?'h3':/^[-*] /.test(l)?'li':'p',l.replace(/^(#+|[-*]) /,''))
  if(j.tasks){
    if(reviewing)add(out,'h3','Plan')
    add(out,'pre',j.tasks)
  }
  if(reviewing&&!out.childElementCount)add(out,'p','No patch, memo or plan attached.')
  form.hidden=j.status!=='needs_human'
  const q=j.human_question||{}
  if(!form.hidden && asked!==id+q.asked_at){
    asked=id+q.asked_at;input.value=''
    $('question').textContent=(q.question||'')+' '+(q.context||'')
    $('options').replaceChildren()
    for(const o of q.options||[]){const b=add($('options'),'button',o);b.type='button';b.onclick=()=>input.value=o}
  }
}
// Review decisions are independent of the worker's execution status.
let view='ready', reviewJobs=[], shown=[], inspected=null, lastList='', saving=false, noticeTimer
const checked=new Map()
const reviewView=j=>j.review.trashed?'trash':j.review.cleared?'cleared':'ready'
const statusText=j=>j.review?.cleared?'Cleared':labels[j.status]||j.status
const itemCount=n=>n+(n===1?' item':' items')
const icons={
  inbox:'M3 13l4-9h10l4 9v7H3z M3 13h5l2 3h4l2-3h5',
  check:'M4 12l5 5L20 6',checks:'M1 12l5 5L17 6 M11 16l2 2L23 8',
  cleared:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M7 12l3 3 7-7',
  restore:'M3 10a9 9 0 1 1 2 8 M3 4v6h6',
  folder:'M2 5h8l2 3h10v12H2z',
  label:'M3 3h9l10 10-9 9L3 12z M8 7a1 1 0 1 0 0 2 1 1 0 1 0 0-2',
  trash:'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6'
}
function icon(el,name){
  const ns='http://www.w3.org/2000/svg'
  const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path')
  svg.setAttribute('class','icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true')
  path.setAttribute('d',icons[name]);svg.append(path);el.prepend(svg)
}
for(const el of document.querySelectorAll('[data-icon]'))icon(el,el.dataset.icon)
function reviewNotice(text,undo){
  clearTimeout(noticeTimer)
  const el=$('reviewNotice')
  el.querySelector('span').textContent=text
  $('undo').hidden=!undo
  $('undo').onclick=undo||null
  el.hidden=false
  noticeTimer=setTimeout(()=>el.hidden=true,8000)
}
function clearFilters(){
  for(const key of ['search','folderFilter','labelFilter'])$(key).value=''
}
function refilter(){
  checked.clear()
  shown=[]
  $('jobs').scrollTop=0
  renderInbox()
}
for(const tab of $('reviewTabs').children)tab.onclick=()=>{
  view=tab.dataset.view
  $('reviewNotice').hidden=true
  refilter()
}
$('search').oninput=$('folderFilter').onchange=$('labelFilter').onchange=refilter
$('resetFilters').onclick=()=>{clearFilters();refilter()}
function filterOptions(select,all,none,values){
  // Keep an active filter even when the last matching item moves out of it.
  const current=select.value
  if(current)values.push(current)
  const names=[...new Set(values.filter(v=>v.trim()))].sort()
  const key=JSON.stringify(names)
  if(select.dataset.options===key)return
  select.dataset.options=key
  select.replaceChildren(new Option(all,''),new Option(none,' '),
    ...names.map(n=>new Option(n===none||n===all?'“'+n+'”':n,n)))
  select.value=current
}
function renderInbox(){
  for(const tab of $('reviewTabs').children){
    const key=tab.dataset.view
    tab.setAttribute('aria-pressed',key===view)
    $(key+'Count').textContent=reviewJobs.filter(j=>reviewView(j)===key).length
  }
  filterOptions($('folderFilter'),'All folders','Unfiled',reviewJobs.map(j=>j.review.folder))
  filterOptions($('labelFilter'),'All labels','Unlabeled',reviewJobs.flatMap(j=>j.review.labels))
  const query=$('search').value.trim().toLowerCase(),folder=$('folderFilter').value,label=$('labelFilter').value
  const filtered=!!(query||folder||label)
  $('resetFilters').hidden=!filtered
  const previous=shown.findIndex(j=>j.task_id===selected)
  shown=reviewJobs.filter(j=>{
    const r=j.review
    if(reviewView(j)!==view||folder&&r.folder!==folder.trim())return false
    if(label===' '?r.labels.length:label&&!r.labels.includes(label))return false
    return !query||[j.task_id,j.prompt,j.repo,j.provider,j.result_provider,j.stream,r.folder,...r.labels]
      .some(v=>v?.toLowerCase().includes(query))
  })
  const count=shown.length
  $('work').hidden=!count
  $('emptyReview').hidden=!!count
  if(!count){
    const [title,description]=filtered?['No matching work','Try a different search or reset your filters.']:{
      ready:['All caught up','New patches, memos and plans will appear here.'],
      cleared:['No cleared work yet','Approve work in Ready to move it here.'],
      trash:['Trash is empty','Work you move to Trash can be restored here.']
    }[view]
    $('emptyReview').querySelector('h2').textContent=title
    $('emptyReview').querySelector('p').textContent=description
  }
  $('resultCount').textContent=itemCount(count)
  $('approveAll').querySelector('span').textContent=(filtered?'Approve matches':'Approve all')+' ('+count+')'
  // A live refresh must never expand a selection or select a replacement result.
  const versions=new Map(shown.map(j=>[j.task_id,j.review.version]))
  for(const [id,version] of checked)if(versions.get(id)!==version)checked.delete(id)
  const key=JSON.stringify([...versions])
  if(lastList!==key){
    lastList=key
    $('jobs').replaceChildren()
    for(const j of shown)reviewRow(j)
  }
  const next=versions.has(selected)?selected:shown[Math.min(Math.max(0,previous),count-1)]?.task_id
  return openReview(next||'')
}
function reviewRow(j){
  const row=add($('jobs'),'div',''),check=add(row,'input',''),button=add(row,'button','')
  row.className='reviewRow'
  check.type='checkbox';check.setAttribute('aria-label','Select '+j.task_id)
  check.onchange=()=>{
    if(check.checked)checked.set(j.task_id,j.review.version)
    else checked.delete(j.task_id)
    selectionChanged()
  }
  button.onclick=()=>openReview(j.task_id)
  const heading=add(button,'div','')
  heading.className='row';add(heading,'b',j.task_id)
  add(heading,'small',({research:'Memo',plan:'Plan',code:'Code'})[j.kind]||j.kind||'')
  add(button,'span',j.prompt).className='snippet'
  const {folder,labels}=j.review
  if(!folder&&!labels.length)return
  const tags=add(button,'div','');tags.className='tags'
  if(folder)icon(add(tags,'span',' '+folder),'folder')
  for(const name of labels){
    const tag=add(tags,'span',name);tag.className='tag'
    tag.style.setProperty('--tag',['var(--good)','var(--accent)','var(--blue)'][name.charCodeAt(0)%3])
  }
}
function openReview(id){
  const changed=selected!==id
  const pending=inspect(id)
  selectionChanged()
  if(changed){
    const list=$('jobs'),row=list.querySelector('[aria-current=true]')?.parentElement
    if(row){
      const bounds=list.getBoundingClientRect(),rect=row.getBoundingClientRect()
      if(rect.top<bounds.top)list.scrollTop+=rect.top-bounds.top
      if(rect.bottom>bounds.bottom)list.scrollTop+=rect.bottom-bounds.bottom
    }
  }
  return pending
}
function selectionChanged(){
  const count=checked.size
  for(const [i,row] of Array.from($('jobs').children).entries()){
    const id=shown[i].task_id
    row.firstElementChild.checked=checked.has(id)
    row.lastElementChild.setAttribute('aria-current',id===selected)
  }
  $('selectAll').checked=!!count&&count===shown.length
  $('selectAll').indeterminate=count>0&&count<shown.length
  $('approveAll').hidden=view!=='ready'||!shown.length||!!count
  $('approveAll').disabled=saving
  $('batch').hidden=!count
  $('batchCount').textContent=count===1?'1 selected · '+checked.keys().next().value:count+' selected'
  $('single').hidden=!!count||!inspected||!shown.some(j=>j.task_id===selected&&j.review.version===inspected.review.version)
  const actions=$('reviewActions'),target=count?$('batch'):$('single')
  if(actions.parentElement!==target)target.append(actions)
  const allowed=view==='trash'?['restore']:[view==='ready'?'approve':'reopen','move','labels','trash']
  for(const button of actions.children){
    button.hidden=!allowed.includes(button.dataset.action)
    button.disabled=saving
  }
}
$('selectAll').onchange=()=>{
  checked.clear()
  if($('selectAll').checked)for(const j of shown)checked.set(j.task_id,j.review.version)
  selectionChanged()
}
$('deselect').onclick=()=>{checked.clear();selectionChanged()}
document.addEventListener('keydown',e=>{
  if(page!==2||e.ctrlKey||e.metaKey||e.altKey||e.target.matches('input,select,textarea')||document.querySelector('dialog[open]'))return
  const i=shown.findIndex(j=>j.task_id===selected)
  if(i<0)return
  if(e.key==='x')$('jobs').children[i].firstElementChild.click()
  const next=e.key==='j'?shown[i+1]:e.key==='k'?shown[i-1]:null
  if(next)openReview(next.task_id)
})
// Capture the exact items and versions when an action opens, even during live updates.
$('approveAll').onclick=()=>reviewAction('approve',shown,true)
for(const button of $('reviewActions').children)button.onclick=()=>{
  const targets=checked.size?shown.filter(j=>checked.has(j.task_id)):[inspected]
  reviewAction(button.dataset.action,targets)
}
function reviewAction(action,targets,all=false){
  if(saving||!targets.length)return
  const items=targets.map(j=>({task_id:j.task_id,version:j.review.version}))
  const count=itemCount(items.length)
  const move=action==='move',labels=action==='labels',naming=move||labels
  if(!naming&&!all&&items.length===1&&items[0].task_id===selected)return saveReview(action,items)

  const titles={approve:'Approve',reopen:'Reopen',restore:'Restore',trash:'Move to Trash',move:'Move to folder',labels:'Manage labels'}
  const hints={
    approve:'Approval moves work to Cleared. Patches and pull requests stay unchanged.',
    reopen:'These items will return to Ready for review.',
    restore:'These items will return to their previous review status and folder.',
    trash:'You can restore these items from Trash.'
  }
  const preview=items.slice(0,5).map(i=>i.task_id).join(', ')+(items.length>5?' and '+(items.length-5)+' more':'')
  $('actionTitle').textContent=titles[action]+' · '+count
  $('actionSummary').textContent=(hints[action]||'')+' '+preview
  $('applyAction').textContent=move?'Create and move':labels?'Add label':titles[action]
  const input=$('reviewName'),choices=$('choices')
  input.value='';input.disabled=!naming;input.setCustomValidity('')
  input.oninput=()=>input.setCustomValidity('')
  $('nameLabel').hidden=!naming
  $('nameLabel').querySelector('span').textContent=move?'New folder':'New label'
  choices.replaceChildren()
  if(naming){
    const names=new Set(reviewJobs.flatMap(j=>move?[j.review.folder]:j.review.labels))
    if(move)names.add('')
    for(const name of [...names].sort()){
      const row=add(choices,'div','')
      row.className='row'
      const used=targets.filter(j=>move?j.review.folder===name:j.review.labels.includes(name)).length
      const caption=move&&name==='Unfiled'?'“Unfiled”':name||'Unfiled'
      add(row,'span',caption+(used?' · '+used+' of '+items.length:''))
      function choice(text,command){
        const b=add(row,'button',text)
        b.type='button';b.onclick=()=>saveReview(command,items,name)
      }
      if(used<items.length)choice(move?'Move here':'Add',move?'move':'add_label')
      if(labels&&used)choice('Remove','remove_label')
    }
  }
  choices.hidden=!choices.childElementCount
  $('reviewForm').onsubmit=e=>{
    e.preventDefault()
    const value=input.value.trim()
    if(naming&&(!value||[...value].length>48||/\p{Cc}/u.test(value))){
      input.setCustomValidity('Enter a name of 1 to 48 characters.');input.reportValidity();return
    }
    saveReview(labels?'add_label':action,items,naming?value:undefined)
  }
  $('reviewDialog').showModal()
  if(naming)input.focus()
}
async function saveReview(action,items,value,undoing=false){
  if(saving)return
  saving=true
  $('reviewNotice').hidden=true
  $('reviewDialog').close()
  selectionChanged()
  try{
    const {items:updated}=await api('review',{action,items,value})
    // Keep visible checkboxes for a follow-up move or label. Never adopt
    // a concurrent edit's version for the selection or the Undo button.
    for(const {task_id,version} of updated)if(checked.has(task_id))checked.set(task_id,version)
    const inverse={approve:'reopen',reopen:'approve',trash:'restore',restore:'trash'}[action]
    const result={approve:'moved to Cleared',reopen:'reopened',trash:'moved to Trash',restore:'restored',
      move:value?'moved to '+value:'unfiled',add_label:'labeled '+value,remove_label:'updated · removed '+value}
    reviewNotice(itemCount(items.length)+' '+result[action],
      inverse&&!undoing?()=>saveReview(inverse,updated,undefined,true):null)
  }catch(e){reviewNotice(e.message)}
  finally{
    saving=false
    await refresh()
  }
}
function formatQuotaReset(value, now=Date.now()){
  if(!value)return ''
  if(!/^\d{4}-\d\d-\d\d(?:T| |$)/.test(value))return value
  const date=new Date(value)
  if(isNaN(date))return value
  if(date<=now)return 'Reset due'
  const minutes=Math.floor((date-now)/60000), hours=Math.floor(minutes/60)
  const left=hours>=24?Math.floor(hours/24)+'d '+hours%24+'h':hours+'h '+minutes%60+'m'
  return left+' left · resets '+date.toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})
}
function meter(parent,pct,color){
  const track=add(parent,'div',''), fill=add(track,'div','')
  track.className='track'
  fill.className='fill'
  fill.style.width=Math.min(100,Math.max(0,pct))+'%'
  fill.style.background=color
}
const list=value=>value.split(',').map(x=>x.trim()).filter(Boolean)
function optionalNumber(el){
  if(!el.reportValidity())throw Error('Enter a whole number of at least 1, or leave it blank')
  return el.value?Number(el.value):null
}
function switchProject(id){
  location.assign('/?project='+encodeURIComponent(id))
}
$('projects').onchange=e=>switchProject(e.target.value)
$('create').onclick=()=>$('newProject').showModal()
$('projectForm').onsubmit=async e=>{
  e.preventDefault()
  const repos=list($('repos').value)
  const p=await api('projects',{id:$('pid').value,name:$('projectName').value,repos,primary_repo:repos[0],tasks_url:$('tasksUrl').value||null,
    max_active_tasks:optionalNumber($('newProjectCap'))})
  switchProject(p.id)
}
$('container').onclick=async()=>{
  const {config}=await api('config')
  const names=Object.keys(config.providers).filter(n=>['openrouter','openai_compatible','workers_ai','model_server'].includes(config.providers[n].type||n))
  $('apiProviders').replaceChildren(...names.map(n=>new Option(n,n)))
  $('cloudProviders').value=names[0]||'openrouter'
  $('cloud').showModal()
}
$('cloudForm').onsubmit=async e=>{
  e.preventDefault()
  const result=await api('nodes/container',{name:$('nodeName').value,labels:list($('nodeLabels').value),
    max_concurrency:Number($('capacity').value),providers:list($('cloudProviders').value)})
  $('cloud').close()
  $('hint').textContent=result.hint||'Starting '+result.node.node_id
  refresh()
}
function copyButton(id,text){
  const button=$(id), label=button.textContent
  button.onclick=async()=>{
    await navigator.clipboard.writeText(text)
    button.textContent='Copied'
    setTimeout(()=>button.textContent=label,1500)
  }
}
$('addServer').onclick=()=>{
  $('serverForm').reset()
  $('serverMode').onchange()
  $('serverDialog').showModal()
}
$('serverMode').onchange=()=>{
  const mode=$('serverMode').value, external=mode==='external'
  $('externalModels').hidden=$('models').disabled=!external
  $('serverAction').textContent=external?'Register external URL':'Create '+mode+' preset'
  $('serverNote').textContent=external?'List the models served at this URL, separated by commas. Workers connect directly.':
    'Start the backend first. The reporting agent discovers its models and sends heartbeats. Workers connect directly.'
}
const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'"
$('serverForm').onsubmit=async e=>{
  e.preventDefault()
  $('serverDialog').querySelector('.minus')?.remove()
  const endpoint=new URL($('endpoint').value), mode=$('serverMode').value
  if(!['http:','https:'].includes(endpoint.protocol)||/[@?#]/.test(endpoint.href)||endpoint.port==='0')
    throw Error('Use an HTTP or HTTPS URL without credentials, query or fragment.')
  const node={node_id:$('serverId').value,backend:$('backend').value,endpoint_url:endpoint.href,
    max_concurrency:Number($('serverCapacity').value),labels:list($('serverLabels').value)}
  if(mode==='external'){
    await api('nodes/model-server',{...node,models:list($('models').value)})
    $('serverDialog').close()
    return refresh()
  }
  const {control_plane,token}=await api('nodes/tokens',{role:'model_server'})
  if(!$('serverDialog').open)return
  const command=mode==='CLI'?'agent-foreman model-server':
    'docker run --rm -e FOREMAN_NODE_TOKEN python:3.12-slim sh -c '+
    quote('pip install -q https://github.com/blasto333/agent-foreman/archive/refs/heads/main.zip && exec agent-foreman model-server "$@"')+' sh'
  $('serverCommand').textContent="(read -rsp 'Node token: ' FOREMAN_NODE_TOKEN && export FOREMAN_NODE_TOKEN && "+
    command+' --control-plane '+quote(control_plane)+' --node-id '+quote(node.node_id)+' --backend '+node.backend+
    ' --endpoint-url '+quote(node.endpoint_url)+' --max-concurrency '+node.max_concurrency+' --labels='+quote(node.labels.join(','))+')'
  copyButton('copyPreset',$('serverCommand').textContent)
  copyButton('copyToken',token)
  $('serverForm').hidden=true
  $('serverPreset').hidden=false
}
$('serverDialog').onclose=()=>{
  $('serverForm').hidden=false
  $('serverPreset').hidden=true
  $('copyToken').onclick=null
  $('serverDialog').querySelector('.minus')?.remove()
}
async function aiStatus(){
  const status=await api('workers-ai/status')
  $('accountId').value=status.account_id||''
  $('aiStatus').textContent=status.connected?'Connected · ****':'Disconnected'
  $('aiDisconnect').hidden=!status.connected
}
$('workersAi').onsubmit=async e=>{
  e.preventDefault()
  const token=$('aiToken').value
  $('aiToken').value=''
  await api('workers-ai/connect',{account_id:$('accountId').value.trim(),token})
  await aiStatus()
}
$('aiDisconnect').onclick=async()=>{await api('workers-ai/disconnect',{});await aiStatus()}
$('orLogin').onclick=async()=>location.assign((await api('openrouter/oauth/start?json')).url)
$('orDisconnect').onclick=async()=>{await api('openrouter/disconnect',{});settings()}
$('logout').onclick=async()=>{await fetch('/auth/logout',{method:'POST'});sessionStorage.removeItem('foreman');location.reload()}
function showRepo(){
  $('target').textContent=repo||'Current checkout'
  const repos=current?.repos.length?current.repos:repo?[repo]:[]
  $('github').hidden=!repos.length
  $('github').replaceChildren()
  for(const r of repos){
    const a=add($('github'),'a',(repos.length>1?r:'GitHub')+' ↗')
    a.href='https://github.com/'+r
    a.target='_blank'
    a.rel='noopener noreferrer'
    a.title='Open '+r+' on GitHub in a new window'
  }
}
async function start(){
  const {projects,active_project}=await api('projects')
  for(const p of projects)$('projects').add(new Option(p.name,p.id))
  $('projects').value=active_project
  current=projects.find(p=>p.id===active_project)
  if(current.repos.length&&!current.repos.includes(repo))repo=current.primary_repo
  showRepo()
  $('spec').value=current.tasks_url||''
  if(token||(await api('auth/me')).authenticated)taskProviders((await api('config')).config)
  updateQueueButton()
  if(location.hash==='#settings')$('nav').lastElementChild.click()
}
async function refresh(){
  const request=++refreshId, s=await api('state')
  if(request!==refreshId||(page===2&&saving))return
  lastRefresh=Date.now()
  paused=s.paused
  $('version').textContent=s.counts.running+' working · '+s.counts.waiting+' queued'
  $('badge').textContent=s.counts.needs_human
  reviewJobs=s.jobs.filter(j=>j.review)
  $('reviewBadge').textContent=reviewJobs.filter(j=>reviewView(j)==='ready').length
  $('toggle').textContent=paused?'Start':'Pause'
  const models=[...new Set(s.nodes.filter(n=>n.role==='model_server'&&n.status==='online').flatMap(n=>n.models))]
  if(JSON.stringify(serverModels)!==JSON.stringify(models)){
    serverModels=models
    if(taskConfig)modelChoices('taskModels',$('taskProvider').value,taskConfig)
    if(cfg)modelChoices('providerModels',$('modelProvider').value,cfg)
  }
  if(page===4){
    $('nodes').replaceChildren()
    for(const n of s.nodes){
      const a=add($('nodes'),'article','')
      const head=add(a,'div',''), server=n.role==='model_server'
      head.className='row'
      add(head,'strong',n.node_id+' · '+n.status+(n.revoked?' · revoked':''))
      add(head,'span',server?'Model Server':'Worker').className='badge'
      if(server){
        add(a,'p',[n.backend,n.external&&'External URL',...n.labels].filter(Boolean).join(' · '))
        add(a,'p',n.models.join(', ')||'No models advertised')
        add(a,'p',n.active_requests+'/'+n.max_concurrency+' active requests')
      }else{
        add(a,'p',[n.managed?'Cloudflare Container':n.hostname,n.version,n.repo,...n.labels||[],...n.providers||[]].filter(Boolean).join(' · '))
        const leases=n.active_leases.map(l=>{
          const path=(l.project||'default')+'/'+l.task_id
          return l.title&&l.title!==l.task_id?l.title+' ('+path+')':path
        })
        add(a,'p',[leases.length+'/'+n.max_concurrency+' active',...leases].join(' · '))
      }
      if(!n.revoked)add(a,'button','Revoke').onclick=async()=>{
        if(confirm(server?'Stop routing requests to this server?':'Release jobs and revoke this machine?')){
          await api('nodes/'+n.node_id+'/revoke',{});refresh()
        }
      }
    }
  }
  if(page===3){
    $('metrics').replaceChildren()
    for(const [name,m] of Object.entries(s.provider_metrics)){
      const a=add($('metrics'),'article','')
      const cost={included:'Included',free:'Free',paid:'Paid'}[m.cost]||'Included'
      const head=add(a,'div','');head.className='row'
      add(head,'strong',name);add(head,'span',cost).className='badge'
      const pct=m.quota_remaining_pct
      if(pct!=null){
        const color=pct>=40?'var(--good)':pct>=15?'#ca8916':'var(--bad)'
        const q=add(a,'b',pct+'% quota remaining');q.className='quota';q.style.color=color
        meter(a,pct,color)
      }else add(a,'p','Quota unavailable')
      add(a,'small',formatQuotaReset(m.quota_reset_at))
      const active=m.active_jobs||0, max=m.max_concurrency||1
      add(a,'p',active+' / '+max+' active')
      meter(a,100*active/max,'var(--muted)')
      add(a,'p',['completed','failed','fallbacks','rate_limits'].map(k=>k.replace('_',' ')+' '+(m[k]||0)).join(' · '))
      add(a,'small',(m.policy||'')+' · weight '+(m.weight||1)+' · avg '+(m.avg_duration_s||0)+'s · cooldown '+Math.ceil(m.cooldown_remaining_s||0)+'s')
    }
  }
  if(page>2)return
  const fleet=new Map(s.jobs.filter(j=>j.id).map(j=>[j.id,j]))
  if(!page)$('taskIds').replaceChildren(...Array.from(fleet,([id,j])=>new Option(j.prompt.slice(0,60),id)))
  if(page===2)return renderInbox()
  const jobs=s.jobs.filter(j=>!j.review?.trashed&&(!page||j.status==='needs_human'))
  $('jobs').replaceChildren()
  if(!jobs.some(j=>j.task_id===selected))selected=jobs[0]?.task_id||''
  for(const j of jobs){
    const b=add($('jobs'),'button','')
    showJobTitle(b,j,j.node_id||j.provider||j.stream)
    if(j.task_id===selected)b.className='selected'
    const badge=add(b,'span',statusText(j));badge.className='badge';badge.dataset.status=j.status
    if(j.id&&j.status==='waiting'){
      const unmet=j.depends_on?.filter(id=>!['review','completed'].includes(fleet.get(id)?.status))
      if(unmet?.length)add(b,'div','Waiting for '+unmet.join(', '))
    }
    b.onclick=()=>inspect(j.task_id)
  }
  await inspect(selected)
}
$('toggle').onclick=async()=>{await api('control',{action:paused?'resume':'pause'});refresh()}
form.onsubmit=async e=>{e.preventDefault();await api('jobs/'+selected+'/answer',{answer:input.value});asked='';refresh()}
$('appendForm').onsubmit=async e=>{
  e.preventDefault()
  const id=$('appendForm').dataset.job, box=$('appendText'), text=box.value
  box.value=''
  try{await api('jobs/'+id+'/append',{text})}
  catch(error){if($('appendForm').dataset.job===id)box.value=text;throw error}
  refresh()
}
const draft=$('spec'), send=$('send'), queueStatus=$('queueStatus')
function updateQueueButton(){
  send.disabled=draft.readOnly||!draft.value.trim()
  send.setAttribute('aria-busy',draft.readOnly)
  send.textContent=draft.readOnly?'Queueing…':'Queue work'
}
draft.oninput=()=>{queueStatus.textContent='';updateQueueButton()}
send.onclick=async()=>{
  const spec=draft.value.trim()
  if(send.disabled||!spec)return
  let body={spec,kind:$('kind').value,repo}
  if(spec.startsWith('[')||spec.startsWith('{')){
    try{
      const v=JSON.parse(spec)
      body=v.tasks
        ? {tasks:v.tasks,serial:v.serial,depends_on:v.depends_on,repo}
        : {tasks:Array.isArray(v)?v:[v],repo}
    }catch{}
  }
  const ids=list($('dependsOn').value)
  if(ids.length){
    if(body.depends_on!==undefined&&!Array.isArray(body.depends_on))throw Error('Expected an array of task IDs in depends_on.')
    body.depends_on=[...new Set([...(body.depends_on||[]),...ids])]
  }
  if($('taskProvider').value){
    body.provider=$('taskProvider').value
    if($('taskModel').value.trim())body.model=$('taskModel').value.trim()
  }
  if($('serial').checked){
    if(!body.tasks)throw Error('Paste a JSON task array to run tasks in order.')
    body.serial=true
  }
  draft.readOnly=$('kind').disabled=true
  updateQueueButton()
  queueStatus.textContent=''
  try{
    const {task_ids}=await api('tasks/submit',body)
    queueStatus.className='plus'
    queueStatus.textContent='✓ '+task_ids.length+(task_ids.length===1?' task queued':' tasks queued')
    draft.value=$('dependsOn').value=''
    $('serial').checked=false
  }catch(error){
    queueStatus.className='minus'
    const messages={
      400:'Could not queue work. Check the task details and repository.',
      401:'Could not queue work. Check your admin token.',
      409:'Duplicate task ID. Check Workers or choose a different ID.'
    }
    queueStatus.textContent=messages[error.status]||'Could not confirm submission. Check Workers before retrying.'
    return
  }finally{
    draft.readOnly=$('kind').disabled=false
    updateQueueButton()
  }
  refresh()
}
$('join').onclick=async()=>{
  const {join_command,token}=await api('nodes/tokens',{role:'worker'})
  $('command').textContent=join_command.replace(token,'****')
  copyButton('copy',join_command)
  $('modal').showModal()
}
$('close').onclick=()=>$('modal').close()
$('modal').onclose=()=>{$('command').textContent='';$('copy').onclick=null}
const workersModels=['@cf/qwen/qwen2.5-coder-32b-instruct','@cf/meta/llama-3.3-70b-instruct-fp8-fast']
const presets=[
  ['Codex CLI','codex',{options:{stream_json:true}}],
  ['Claude Code CLI','claude',{options:{stream_json:true}}],
  ['Gemini CLI','gemini_cli',{}],
  ['Grok CLI','grok',{}],
  ['Cloudflare Workers AI','workers_ai',{model:workersModels[0]}],
  ['Model Server Nodes','model_server',{model:'qwen2.5-coder:7b'}],
  ['OpenRouter Free','openrouter_free',{type:'openrouter',model:'qwen/qwen3-coder:free',options:{api_key_env:'OPENROUTER_API_KEY'}}],
  ['OpenRouter Paid','openrouter_paid',{type:'openrouter',model:'openai/gpt-4o-mini',options:{api_key_env:'OPENROUTER_API_KEY'}}],
  ['Ollama Local','ollama',{model:'qwen2.5-coder:7b'}],
  ['OpenAI-Compatible','openai_compatible',{model:'gpt-4o-mini',options:{base_url:'https://api.openai.com/v1',api_key_env:'OPENAI_API_KEY'}}]
]
let taskConfig, serverModels=[]
function providerOptions(config){
  return Object.keys(config.providers).map(name=>{
    const label=presets.find(([,id])=>id===name)?.[0]||name
    return new Option(label,name)
  })
}
function modelChoices(id,name,config){
  const p=config.providers[name]
  if(!p)return
  const type=p.type||name
  const choices=type==='workers_ai'?workersModels:type==='model_server'?serverModels:
    presets.filter(([,key,s])=>(s.type||key)===type).map(([,,s])=>s.model)
  const models=new Set([p.model,...choices].filter(Boolean))
  $(id).replaceChildren(...Array.from(models,m=>new Option(m,m)))
}
function taskProviders(config){
  taskConfig=config
  const select=$('taskProvider'), name=select.value
  select.replaceChildren(new Option('Automatic routing',''),...providerOptions(config))
  if(Object.hasOwn(config.providers,name))select.value=name
  select.onchange()
}
$('taskProvider').onchange=()=>{
  const name=$('taskProvider').value, input=$('taskModel')
  input.hidden=!name
  input.value=''
  input.placeholder=taskConfig.providers[name]?.model||'Default or custom model ID'
  modelChoices('taskModels',name,taskConfig)
  input.oninput()
}
$('taskModel').oninput=()=>{
  const name=$('taskProvider').value, p=taskConfig.providers[name], type=p?.type||name
  const model=$('taskModel').value.trim()
  const paid=p?.cost?p.cost==='paid':['workers_ai','openai_compatible'].includes(type)||
    (type==='openrouter'&&!p.model?.endsWith(':free'))
  const override=type==='openrouter'&&model&&model!==p.model&&!model.endsWith(':free')
  $('send').disabled=(paid||override)&&(!taskConfig.allow_paid_fallback||p.included_only)
  $('paidHint').hidden=!$('send').disabled
}
$('modelProvider').onchange=()=>{
  const name=$('modelProvider').value
  $('providerModel').value=cfg.providers[name].model||''
  modelChoices('providerModels',name,cfg)
}
$('providerModel').oninput=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  const p=cfg.providers[$('modelProvider').value], value=$('providerModel').value.trim()
  if(value)p.model=value
  else delete p.model
  $('json').value=JSON.stringify(cfg,null,2)
}
for(const [label,name,spec] of presets){
  add($('presets'),'button',label).onclick=()=>{
    if($('advanced').open)cfg=JSON.parse($('json').value)
    if(!cfg.providers[name]){
      cfg.providers[name]=structuredClone(spec)
      if(name==='model_server'&&serverModels.length)cfg.providers[name].model=serverModels[0]
      $('preferred').add(new Option(name,name))
      if(cfg.default_providers?.length)(cfg.default_fallback??=[]).push(name)
    }
    $('modelProvider').replaceChildren(...providerOptions(cfg))
    $('modelProvider').value=name
    $('modelProvider').onchange()
    $('json').value=JSON.stringify(cfg,null,2)
    $('saved').textContent=name+' configured · Save settings to apply'
  }
}
function cliProviders(){
  return Object.entries(cfg.providers).filter(([n,p])=>['codex','claude','gemini_cli','grok'].includes(p.type||n)).map(([,p])=>p)
}
$('paid').onchange=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  cfg.allow_paid_fallback=$('paid').checked
  $('json').value=JSON.stringify(cfg,null,2)
}
$('saveProject').onclick=async()=>{
  current=await api('projects/'+project,{max_active_tasks:optionalNumber($('projectCap'))},'PUT')
  $('projectSaved').textContent='Saved'
}
async function settings(){
  const {projects}=await api('projects')
  current=projects.find(p=>p.id===project)
  $('projectCap').value=current.max_active_tasks??'';$('projectSaved').textContent=''
  const doc=await api('config');cfg=doc.config
  $('json').value=JSON.stringify(cfg,null,2);$('advanced').open=false
  $('policy').value=cfg.policy||'round_robin';$('cap').value=cfg.max_jobs||4
  $('saved').textContent='Version '+doc.config_version
  $('preferred').replaceChildren(new Option('All providers',''))
  for(const name in cfg.providers)$('preferred').add(new Option(name,name))
  $('preferred').value=cfg.default_providers?.length===1?cfg.default_providers[0]:''
  const selectedProvider=$('modelProvider').value||$('preferred').value
  $('modelProvider').replaceChildren(...providerOptions(cfg))
  if(Object.hasOwn(cfg.providers,selectedProvider))$('modelProvider').value=selectedProvider
  $('modelProvider').onchange()
  $('autoPr').checked=!!cfg.coordinator?.auto_pr
  $('paid').checked=!!cfg.allow_paid_fallback
  $('included').checked=cliProviders().every(p=>p.included_only!==false)
  const status=await api('openrouter/status')
  $('orStatus').textContent=status.connected?'Connected · '+status.key_masked:''
  $('orLogin').hidden=status.connected
  $('orDisconnect').hidden=!status.connected
  await aiStatus()
  const g=await api('github/status')
  $('connection').textContent=g.connected?g.login+' · '+g.token_masked:'Disconnected'
  $('oauth').hidden=!g.oauth_configured
  $('oauth').dataset.browser=g.browser_login?'yes':''
  $('repo').replaceChildren(new Option('Current checkout',''))
  if(current?.repos.length)$('repo').replaceChildren(...current.repos.map(r=>new Option(r,r)))
  else if(g.connected)for(const r of await api('github/repos'))$('repo').add(new Option(r.full_name,r.full_name))
  $('repo').value=repo
}
$('save').onclick=async()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  else{
    cfg.coordinator={...cfg.coordinator,auto_pr:$('autoPr').checked}
    cfg.allow_paid_fallback=$('paid').checked
    cfg.max_jobs=Number($('cap').value);cfg.policy=$('policy').value
    if($('preferred').value)cfg.default_providers=[$('preferred').value];else if(cfg.default_providers?.length===1)delete cfg.default_providers
    if($('included').checked!==cliProviders().every(p=>p.included_only!==false))for(const p of cliProviders())p.included_only=$('included').checked
  }
  taskProviders((await api('config',cfg,'PUT')).config)
  settings()
}
$('connect').onclick=async()=>{const token=$('pat').value;$('pat').value='';await api('github/connect',{token});settings()}
$('disconnect').onclick=async()=>{await api('github/disconnect',{});repo=localStorage[repoKey]=current?.primary_repo||'';showRepo();settings()}
$('oauth').onclick=async()=>location.assign($('oauth').dataset.browser?'/auth/github/login':(await api('github/oauth/start')).url)
showRepo()
$('repo').onchange=()=>{repo=localStorage[repoKey]=$('repo').value;showRepo()}
$('pulls').onclick=async()=>{
  if(!repo)throw Error('Choose a repository in Settings')
  $('prs').replaceChildren()
  const targetRepo=repo
  for(const p of await api('github/pulls?repo='+encodeURIComponent(targetRepo))){
    const a=add($('prs'),'p','');add(a,'a',p.title+' · '+p.head.sha.slice(0,8)+' ').href=p.html_url
    add(a,'button','Merge #'+p.number).onclick=async()=>{if(confirm('Merge '+p.title+'?')){await api('github/pulls/merge',{repo:targetRepo,number:p.number,sha:p.head.sha});a.remove()}}
  }
}
window.onunhandledrejection=e=>{
  $('error').textContent=e.reason
  const dialog=document.querySelector('dialog[open]')
  if(dialog){
    const error=dialog.querySelector('.minus')||add(dialog,'p','')
    error.className='minus';error.textContent=e.reason
  }
}
async function live(){
  try{
    await refresh()
    const reader=(await api('events')).pipeThrough(new TextDecoderStream()).getReader()
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      if(value.includes('data:'))await refresh()
    }
  }catch(e){$('error').textContent=e+' · reconnecting'}
  setTimeout(live,3000)
}
setInterval(()=>{if(Date.now()-lastRefresh>5000)refresh()},5000)
start().finally(live)
</script></html>
"""
