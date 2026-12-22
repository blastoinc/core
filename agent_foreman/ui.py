"""Local dashboard. Only expose it to trusted clients."""

import json
import os
import re
import time
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, human
from .events import recent
from .fleet import Conflict, Denied, Fleet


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


def snapshot(runner):
    jobs = runner.state.all()
    counts = Counter(j.status for j in jobs)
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
        "jobs": [asdict(j) for j in jobs],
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
                if path == "/api/state" and result:
                    local = snapshot(runner)
                    local["project"] = result["project"]
                    if result["project"] != "default":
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
            match = re.fullmatch(r"/api/jobs/([a-zA-Z0-9][\w.-]*)", path, re.ASCII)
            if match and (job := runner.state.load(match[1])):
                directory = runner.state.job_dir(job.task_id)
                return self.send(dict(**asdict(job), **artifacts(directory), events=recent(directory)))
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
:root{color-scheme:light;--bg:#f7f6f2;--card:#fffefa;--ink:#302d29;--muted:#716e68;--line:#dedbd4;--accent:#ad4828;--good:#10734f;--bad:#bc3438}
:root.dark{color-scheme:dark;--bg:#1f1e1d;--card:#282725;--ink:#eeeae3;--muted:#b2aba1;--line:#45413d;--accent:#f29a75;--good:#70dbab;--bad:#ff9393}
*{box-sizing:border-box}body{margin:0;color:var(--ink);background:var(--bg);font:15px/1.55 system-ui;overflow-wrap:anywhere}
header,nav,article,aside,dialog{background:var(--card);color:inherit;border:1px solid var(--line);padding:18px;border-radius:14px;min-width:0}
header,.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header{border-radius:0;padding:12px 3vw}strong{font-size:19px;margin-right:auto}
button,input,select,textarea{background:var(--card);color:inherit;border:1px solid var(--line);padding:9px 13px;border-radius:9px;font:inherit;max-width:100%}
button,summary{cursor:pointer}button:hover,.selected{color:var(--accent);border-color:var(--accent)}.primary{background:#ac4628;color:white;border-color:transparent}.primary:hover{color:white;filter:brightness(1.13)}
textarea{width:100%;min-height:115px;resize:vertical}small,summary{color:var(--muted)}h2{font-size:19px;margin:0 0 12px}h3{font-size:16px}
.layout{display:grid;grid-template-columns:210px minmax(0,1fr);gap:22px;max-width:1520px;margin:24px auto;padding:0 3vw}
nav{align-self:start;padding:10px;position:sticky;top:12px}nav button,aside button{display:block;width:100%;text-align:left;margin-bottom:4px;border-color:transparent}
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
.caution{border-left:4px solid var(--accent);background:var(--bg);padding:14px;border-radius:8px}
#projects{max-width:220px}#settings code{padding:4px}a{color:var(--accent)}
#pullRequest:not(:empty){border-left:3px solid var(--line);padding-left:12px;margin:12px 0}
#pullRequest p{margin:5px 0}#pullRequest input{flex:1;min-width:150px}
#pullRequest .row:not(:first-child){margin-top:8px}[data-status=open]{color:var(--good)}[data-status=closed]{color:var(--muted)}
[data-status=merged]{color:#7742ac}.dark [data-status=merged]{color:#cba4ff}
@media(max-width:760px){#metrics,#nodes{grid-template-columns:minmax(0,1fr)}}
#menu,[hidden]{display:none!important}#error{padding:0 3vw}#quick{border-left:4px solid var(--accent)}#quick button{float:right}
@media(max-width:850px){.layout{display:block}#menu{display:block!important}nav{display:none;position:fixed;top:68px;left:10px;z-index:2;box-shadow:0 20px 60px #0003}nav.open{display:block}}
@media(max-width:620px){main{display:block}aside{max-height:240px;overflow:auto}header{gap:5px}strong{font-size:16px}button{padding:8px}#version{display:none}}
</style>
<header><button id="menu" aria-label="Menu">☰</button><strong>Agent Foreman</strong>
<select id="projects" aria-label="Project Switcher"><option disabled>Project Switcher</option></select><span hidden id="github" class="row"></span>
<button id="create">+ New Project</button><small id="version"></small><button id="theme">Light / Dark</button><button class="primary" id="toggle">Start</button></header>
<div id="error" role="alert"></div>
<div class="layout"><nav id="nav">
<button class="selected">Workers</button><button>Needs Your Input <span class="badge" id="badge">0</span></button>
<button>Ready for Review</button><button>AI Usage &amp; Load</button><button>Machines</button><button>Settings</button></nav>
<div>
<article id="quick"><button id="dismiss">Dismiss</button><h2>Quick Start</h2>
<ol><li>Connect GitHub in Settings or paste your spec or repo URL below.</li>
<li>Click Add Machine in Machines and paste one command on your laptop or VM.</li>
<li>Click Start if paused and answer questions in Needs Your Input.</li></ol></article>
<section id="submit"><article><h2>New work</h2>
<textarea id="spec" placeholder="Paste Markdown, a spec URL or a JSON array of tasks"></textarea>
<div class="row"><select aria-label="Type of work" id="kind"><option value="code">Code change</option><option value="research">Research memo</option><option value="plan">Plan</option></select>
<small id="target">Current checkout</small><button id="send" class="primary">Queue work</button></div></article></section>
<section id="work"><main><aside><h2 id="listTitle">Workers</h2><div id="jobs"></div></aside>
<article><h2 id="title">Select a job</h2><div id="pullRequest"></div><div id="thinking" hidden>● Thinking...</div><pre id="promptText"></pre>
<form hidden><p id="question"></p><div id="options"></div><input required placeholder="Your answer"><button>Answer</button></form>
<form hidden id="appendForm"><textarea id="appendText" required aria-label="Additional instructions" placeholder="Add instructions before this task starts"></textarea><button>Append to task</button></form>
<h3>Live activity</h3><div id="activity"></div><div id="artifact"></div></article></main></section>
<section hidden id="review"><article><button id="pulls">Inspect pull requests</button><div id="prs"></div></article></section>
<section hidden id="usage"><h2>AI Usage &amp; Load</h2><div id="metrics"></div></section>
<section hidden id="machines"><article class="row"><strong>Worker Fleet</strong><button class="primary" id="join">Add Machine</button>
<button id="container">Add Cloudflare Container Worker</button></article>
<p id="hint" role="status"></p><div id="nodes"></div></section>
<section hidden id="settings">
<article><h2>Provider sign-in</h2><div class="row"><button id="orLogin">Sign in with OpenRouter</button>
<span id="orStatus"></span><button hidden id="orDisconnect">Disconnect</button></div>
<p>Use the official CLIs on persistent machines · <code>codex login</code> · <code>claude login</code> · <code>gemini</code></p></article>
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
<details id="advanced"><summary>Advanced JSON</summary><textarea id="json" rows="16"></textarea></details>
<p><button class="primary" id="save">Save settings</button> <small id="saved"></small></p></article></section>
</div></div>
<dialog id="modal"><h2>Add Machine</h2>Install agent-foreman, open your repository and sign in with <pre>codex login</pre>or<pre>claude auth login</pre>
Run this once-only secret command in that checkout. Keep it private.<pre id="command"></pre><button id="copy">Copy command</button> <button id="close">Done</button></dialog>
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
<script>
const $=id=>document.getElementById(id), form=document.querySelector('form'), input=form.querySelector('input')
const project=new URLSearchParams(location.search).get('project')||'default'
const repoKey=project==='default'?'repo':'repo:'+project
let current, lastRefresh=0, lastJob=''
let token=sessionStorage.foreman||'', selected='', page=0, paused=false, asked='', cfg, repo=localStorage[repoKey]||''
const labels={running:'Working',waiting:'Queued',needs_human:'Waiting for You',review:'Ready for Review',completed:'Ready for Review',blocked:'Blocked',
  validated:'Validated',pr:'Pull request open',merged:'Merged',closed:'Closed without merge',pushed:'Fix pushed'}
const prLabels={open:'Open',merged:'Merged',closed:'Closed without merge'}
const prState=j=>j.merge_status||({pr:'open',merged:'merged',closed:'closed'})[j.status]
const parsePull=value=>/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value)
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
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
  if(r.status===409)throw Error('Not saved. The task already started, or that name or ID is taken.')
  if(!r.ok)throw Error('Request failed ('+r.status+'). Check your settings and credentials.')
  $('error').textContent=''
  return path==='events'?r.body:r.json()
}
Array.from($('nav').children).forEach((b,i)=>b.onclick=async()=>{
  page=i;selected='';lastJob='';$('nav').classList.remove('open')
  for(const x of $('nav').children)x.classList.toggle('selected',x===b)
  for(const [key,on] of Object.entries({submit:i===0,work:i<3,review:i===2,usage:i===3,machines:i===4,settings:i===5}))$(key).hidden=!on
  $('listTitle').textContent=['Workers','Needs Your Input','Ready for Review'][i]||''
  if(i===5)await settings()
  await refresh()
})
function pullAction(row,label,action){
  const button=add(row,'button',label)
  button.onclick=async()=>{
    button.disabled=true
    row.querySelector('[role=alert]')?.remove()
    try{await action()}
    catch(error){
      const message=add(row,'span',error.message)
      message.className='minus';message.setAttribute('role','alert')
    }finally{button.disabled=false}
  }
  return button
}
function mergeButton(row,target,number,sha){
  pullAction(row,'Merge #'+number,async()=>{
    if(!confirm('Merge '+target+'#'+number+' at '+sha.slice(0,8)+'?'))return
    const result=await api('github/pulls/merge',{repo:target,number,sha})
    if(result.merged!==true)throw Error('GitHub did not confirm the merge. Refresh the pull request.')
    $('pull-'+target+'#'+number)?.remove()
    await refresh()
  })
}
function showPull(j){
  const box=$('pullRequest'), task_id=j.task_id
  box.replaceChildren()
  const editable=j.id && (j.kind||'code')==='code' && ['review','completed'].includes(j.status)
  async function link(repo,number){
    await api('github/pulls/link',{task_id,repo,number})
    await refresh()
  }
  if(!j.pr){
    if(!editable)return
    const target=j.repo||repo
    const row=add(box,'div','');row.className='row'
    const field=add(row,'input','')
    field.placeholder=target?'PR number for '+target+' or GitHub URL':'GitHub pull request URL'
    field.setAttribute('aria-label',field.placeholder)
    const button=pullAction(row,'Link pull request',async()=>{
      const value=field.value.trim(), match=parsePull(value)
      const number=Number(match?.[2]||/^#?([1-9]\d*)$/.exec(value)?.[1])
      if(!Number.isSafeInteger(number)||(!target&&!match))throw Error('Enter a GitHub pull request URL or a PR number for the selected repository.')
      if(match && j.repo && match[1].toLowerCase()!==j.repo.toLowerCase())throw Error('Choose a pull request in '+j.repo+'.')
      await link(j.repo||match?.[1]||target,number)
    })
    field.onkeydown=e=>{if(e.key==='Enter')button.click()}
    return
  }
  const pr=parsePull(j.pr), state=prState(j)
  const row=add(box,'div','');row.className='row'
  const badge=add(row,'span',prLabels[state]||'Status unknown');badge.className='badge';badge.dataset.status=state
  if(pr){
    const a=add(row,'a',pr[1]+'#'+pr[2]+' ↗')
    a.href=pr[0];a.target='_blank';a.rel='noopener noreferrer'
  }else add(row,'span',j.pr)
  if(j.pr_title)add(box,'p',j.pr_title)
  const headLabel=editable?'Head ':'Tested head '
  const refs=[j.branch,j.pr_head && headLabel+j.pr_head.slice(0,8),j.merge_commit && 'Merge commit '+j.merge_commit.slice(0,8)]
  if(refs.some(Boolean))add(box,'small',refs.filter(Boolean).join(' · '))
  if(!editable||!pr)return
  const actions=add(box,'div','');actions.className='row'
  const target=pr[1], number=Number(pr[2])
  if(state==='open' && j.pr_head)mergeButton(actions,target,number,j.pr_head)
  if(state!=='merged')pullAction(actions,'Refresh status',()=>link(target,number))
  pullAction(actions,'Unlink',async()=>{
    if(confirm('Unlink '+target+'#'+number+' from '+task_id+'?'))await link(target,null)
  })
}
async function inspect(id){
  selected=id
  if(!id){
    lastJob=""
    $('title').textContent='No jobs here yet'
    for(const key of ['pullRequest','activity','artifact','promptText'])$(key).replaceChildren()
    form.hidden=$('appendForm').hidden=$('thinking').hidden=true
    return
  }
  const j=await api('jobs/'+id)
  if(selected!==id)return
  const serialized=JSON.stringify(j)
  if(serialized===lastJob)return
  lastJob=serialized
  $('title').textContent=[id,j.repo,!j.pr && (labels[j.status]||j.status)].filter(Boolean).join(' · ')
  showPull(j)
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
  const out=$('artifact');out.replaceChildren()
  if(typeof j.pr_url==='string'&&j.pr_url.startsWith('https://github.com/'))
    add(out,'a','View PR').href=j.pr_url
  if(j.pr_error)add(out,'pre',j.pr_error).className='minus'
  if(j.patch){
    const diff=add(out,'pre','')
    for(const line of j.patch.split('\n'))add(diff,'span',line+'\n').className=({'+':'plus','-':'minus','@':'hunk'})[line[0]]||''
  }
  if(j.report)for(const l of j.report.split('\n'))add(out,/^#/.test(l)?'h3':/^[-*] /.test(l)?'li':'p',l.replace(/^(#+|[-*]) /,''))
  if(j.tasks)add(out,'pre',j.tasks)
  form.hidden=j.status!=='needs_human'
  const q=j.human_question||{}
  if(!form.hidden && asked!==id+q.asked_at){
    asked=id+q.asked_at;input.value=''
    $('question').textContent=(q.question||'')+' '+(q.context||'')
    $('options').replaceChildren()
    for(const o of q.options||[]){const b=add($('options'),'button',o);b.type='button';b.onclick=()=>input.value=o}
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
  const names=Object.keys(config.providers).filter(n=>['openrouter','openai_compatible'].includes(config.providers[n].type||n))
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
  if(location.hash==='#settings')$('nav').lastElementChild.click()
}
async function refresh(){
  const s=await api('state')
  lastRefresh=Date.now()
  paused=s.paused
  $('version').textContent=s.counts.running+' working · '+s.counts.waiting+' queued'
  $('badge').textContent=s.counts.needs_human
  $('toggle').textContent=paused?'Start':'Pause'
  if(page===4){
    $('nodes').replaceChildren()
    for(const n of s.nodes){
      const a=add($('nodes'),'article','')
      add(a,'strong',n.node_id+' · '+n.status)
      add(a,'p',[n.managed?'Cloudflare Container':n.hostname,n.version,n.repo,...n.labels||[],...n.providers||[]].filter(Boolean).join(' · '))
      add(a,'p',n.active_leases.length+'/'+n.max_concurrency+' active · '+n.active_leases.map(l=>(l.project||'default')+'/'+l.task_id).join(', '))
      if(!n.revoked)add(a,'button','Revoke').onclick=async()=>{if(confirm('Release jobs and revoke this machine?')){await api('nodes/'+n.node_id+'/revoke',{});refresh()}}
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
  const jobs=s.jobs.filter(j=>!page||(page===1?j.status==='needs_human':j.pr||['completed','review','validated','pr'].includes(j.status)))
  const finished=j=>['merged','closed'].includes(prState(j))
  if(page===2)jobs.sort((a,b)=>finished(a)-finished(b))
  $('jobs').replaceChildren()
  if(!jobs.some(j=>j.task_id===selected))selected=jobs[0]?.task_id||''
  let history=false
  for(const j of jobs){
    if(page===2 && !history && finished(j)){
      add($('jobs'),'h3','Merged or closed')
      history=true
    }
    const b=add($('jobs'),'button',j.task_id)
    if(j.task_id===selected)b.className='selected'
    add(b,'div',j.node_id||j.provider||j.stream)
    const number=parsePull(j.pr)?.[2], state=prState(j)
    const label=j.pr?'PR'+(number?' #'+number:'')+' · '+(prLabels[state]||'Status unknown'):labels[j.status]||j.status
    const badge=add(b,'span',label);badge.className='badge';badge.dataset.status=state||j.status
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
$('send').onclick=async()=>{
  const spec=$('spec').value.trim()
  let body={spec,kind:$('kind').value,repo}
  if(spec.startsWith('[')||spec.startsWith('{')){
    try{const v=JSON.parse(spec);body={tasks:Array.isArray(v)?v:v.tasks||[v],repo}}catch{}
  }
  await api('tasks/submit',body);$('spec').value='';refresh()
}
$('join').onclick=async()=>{$('command').textContent=(await api('nodes/tokens',{})).join_command;$('modal').showModal()}
$('copy').onclick=()=>navigator.clipboard.writeText($('command').textContent)
$('close').onclick=()=>$('modal').close()
$('modal').onclose=()=>$('command').textContent=''
const presets=[
  ['Codex CLI','codex',{options:{stream_json:true}}],
  ['Claude Code CLI','claude',{options:{stream_json:true}}],
  ['Gemini CLI','gemini_cli',{}],
  ['OpenRouter Free','openrouter_free',{type:'openrouter',model:'qwen/qwen3-coder:free',options:{api_key_env:'OPENROUTER_API_KEY'}}],
  ['OpenRouter Paid','openrouter_paid',{type:'openrouter',model:'openai/gpt-4o-mini',options:{api_key_env:'OPENROUTER_API_KEY'}}],
  ['Ollama Local','ollama',{model:'qwen2.5-coder:7b'}],
  ['OpenAI-Compatible','openai_compatible',{model:'gpt-4o-mini',options:{base_url:'https://api.openai.com/v1',api_key_env:'OPENAI_API_KEY'}}]
]
for(const [label,name,spec] of presets){
  add($('presets'),'button',label).onclick=()=>{
    if($('advanced').open)cfg=JSON.parse($('json').value)
    if(!cfg.providers[name]){
      cfg.providers[name]=structuredClone(spec)
      $('preferred').add(new Option(name,name))
      if(cfg.default_providers?.length)(cfg.default_fallback??=[]).push(name)
    }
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
  $('autoPr').checked=!!cfg.coordinator?.auto_pr
  $('paid').checked=!!cfg.allow_paid_fallback
  $('included').checked=cliProviders().every(p=>p.included_only!==false)
  const status=await api('openrouter/status')
  $('orStatus').textContent=status.connected?'Connected · '+status.key_masked:''
  $('orLogin').hidden=status.connected
  $('orDisconnect').hidden=!status.connected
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
  await api('config',cfg,'PUT');settings()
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
    const a=add($('prs'),'p','')
    a.id='pull-'+targetRepo+'#'+p.number
    add(a,'a',p.title+' · '+p.head.sha.slice(0,8)+' ').href=p.html_url
    mergeButton(a,targetRepo,p.number,p.head.sha)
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
