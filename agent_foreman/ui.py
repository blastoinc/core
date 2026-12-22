"""Local dashboard. Only expose it to trusted clients."""

import json
import os
import re
import time
from collections import Counter
from dataclasses import asdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, auth, human, presets, reviews
from .browser import BrowserSessions
from .connections import SecretStore, redact
from .daemon import license_routes
from .events import recent
from .contract import metadata
from .fleet import Conflict, Denied, Fleet, LocalJob, versioned
from .rbac import Refused
from .system_context import BASE, failure
from .updater import SelfUpdater
from .workspaces import WorkspaceManager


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
        "capabilities": ["system_context"],
        "provider_metrics": metrics,
        "version": __version__,
        "providers": providers,
        "max_jobs": runner.config.max_jobs,
        "paused": (runner.state.root / "STOP").exists(),
        "jobs": [asdict(j) for j in visible],
        "counts": {key: counts[key] for key in (
            "waiting", "running", "review", "needs_human", "blocked", "paused", "stopped")},
    }


def artifacts(directory, limit=-1):
    result = {}
    for key, file in (("patch", "change.patch"), ("report", "report.md"), ("tasks", "tasks.json")):
        path = directory / file
        if path.is_file():
            with path.open(encoding="utf-8", errors="replace") as source:
                result[key] = source.read(limit)
    return result


def server(runner, host="127.0.0.1", port=8765, lease_ttl=120, browser_driver=None, workspace_dispatch=None):
    from .control_plane import browser_api, workspace_request  # imports this module

    license_request = license_routes(runner.state.root)
    fleet = Fleet(runner.state.root, lease_ttl)
    sessions = BrowserSessions(runner.state.root, browser_driver)
    workspaces = WorkspaceManager(runner.state.root / "workspaces", workspace_dispatch)

    def stop_for_restart():
        httpd.restarting = True
        httpd.shutdown()

    updates = SelfUpdater(runner.state.root / "updated", stop_for_restart)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # the live inspector polls frequently

        def send(self, body, mime="application/json", code=200, cookie=""):
            if code >= 400 and self.path.startswith(("/api/storage/", "/api/health/", "/api/state/checkpoints", "/api/workers/")):
                body = dict(metadata(), ok=False, error=body.get("error", "Request rejected"))
            if re.match(r"/api/(workers|capabilities|browser/[^?]*)(\?|$)", self.path):
                body = versioned(body, code)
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

        def stream(self, messages):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            try:
                for message in messages:
                    self.wfile.write(f"data: {message}\n\n".encode())
                    self.wfile.flush()
            except OSError:
                pass  # the client left

        def update(self, path, cookies):
            """Handled outside the fleet lock because GitHub may be slow to answer."""
            fleet.authorize(self.headers.get("Authorization", ""), cookies,
                            self.headers.get("Cf-Access-Jwt-Assertion", ""),
                            self.command, path, self.headers.get("X-Foreman-MFA", ""))
            match self.command, path:
                case "GET", "/api/update/check":
                    self.send(updates.check("refresh" in self.path.partition("?")[2]))
                case "GET", "/api/update/status":
                    self.send(updates.status())
                case "POST", "/api/update":
                    if not updates.start():
                        raise Conflict()
                    self.send(updates.status())
                case _:
                    self.send({}, code=404)

        def route(self, data=None):
            path = self.path.split("?")[0]
            cookies = self.headers.get("Cookie", "")
            if self.command != "GET" and cookies and self.headers.get("Sec-Fetch-Site") == "cross-site":
                self.send(failure("forbidden", "Invalid origin") if path.startswith(BASE) else {}, code=403)
                return True
            base = os.getenv("FOREMAN_PUBLIC_URL")
            if base:
                # Browsers serialize origins with a lowercase host and no default port.
                base = base.rstrip("/").lower()
                base = base.removesuffix(":443" if base.startswith("https://") else ":80")
            else:
                base = "http://" + self.headers.get("Host", "")
            try:
                if path.startswith("/api/license/"):
                    authorization = self.headers.get("Authorization", "")
                    fleet.authorize(authorization, cookies, self.headers.get("Cf-Access-Jwt-Assertion", ""),
                                    self.command, path, self.headers.get("X-Foreman-MFA", ""))
                    if self.command != "GET" and not authorization.startswith("Bearer ") and self.headers.get("Origin") != base:
                        self.send({}, code=403)
                        return True
                    state = license_request(self.command, path, data)
                    self.send(state or {}, code=200 if state else 404)
                    return True
                if path == "/api/update" or path.startswith("/api/update/"):
                    self.update(path, cookies)
                    return True
                if path.startswith("/api/browser/"):
                    code, body = browser_api(
                        fleet, sessions, self.command, self.path, data or {}, self.headers.get("Authorization", ""),
                        base, cookies, self.headers.get("Cf-Access-Jwt-Assertion", ""), self.headers.get("Origin"),
                        self.headers.get("X-Foreman-MFA", ""),
                    )
                    if isinstance(body, dict):
                        self.send(body, code=code)
                    else:
                        self.stream(json.dumps(versioned(frame)) for frame in body)
                    return True
                if path == "/api/workspaces" or path.startswith("/api/workspaces/"):
                    fleet.authorize(self.headers.get("Authorization", ""), cookies,
                                    self.headers.get("Cf-Access-Jwt-Assertion", ""), self.command, path,
                                    self.headers.get("X-Foreman-MFA", ""))
                    if (self.command != "GET" and not self.headers.get("Authorization", "").startswith("Bearer ")
                            and self.headers.get("Origin") != base.rstrip("/")):
                        self.send({}, code=403)
                        return True
                    code, body = workspace_request(workspaces, self.command, self.path, data or {})
                    self.send(body, code=code)
                    return True
                result = fleet.handle(
                    self.command,
                    self.path,
                    data or {},
                    self.headers.get("Authorization", ""),
                    base, cookies, self.headers.get("Cf-Access-Jwt-Assertion", ""), self.headers.get("Origin"),
                    self.headers.get("X-Foreman-MFA", ""),
                    self.headers.get("X-Blasto-User-Id", ""),
                )
                if path in ("/", "/security"):
                    self.send(HTML if result == "dashboard" else LOGIN.replace("__MODE__", result), "text/html")
                    return True
                if isinstance(result, tuple):
                    code, body, cookie = result
                    self.send(body, code=code, cookie=cookie)
                    return True
                if isinstance(result, LocalJob):
                    record = runner.state.load(result.task_id)
                    if not record or record.status == "deleted":
                        return False
                    directory = runner.state.job_dir(record.task_id)
                    job = reviews.present(asdict(record), "default", result.reviews, runner.state)
                    detail = dict(job, **artifacts(directory), events=recent(directory))
                    result = redact(detail, SecretStore(runner.state.root).values(), keys=False)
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
                    result = redact(dict(local, nodes=result["nodes"], api_version=result["api_version"],
                                         capabilities=result["capabilities"]), SecretStore(runner.state.root).values(), keys=False)
                if result is None:
                    return False
                self.send(result)
            except Denied:
                self.send({}, code=401)
            except Refused as exc:
                self.send(exc.body, code=exc.code)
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
                def ticks():
                    while True:
                        yield "update"
                        time.sleep(1)

                return self.stream(ticks())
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
                if self.command != "POST":
                    return self.send_error(404)
                path = self.path.partition("?")[0]
                if path == "/api/control" and data.get("action") in ("pause", "resume"):
                    control(runner, data["action"])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/answer", path):
                    human.answer(runner.state, match[1], data.get("answer"))
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/(pause|resume|stop|delete)", path):
                    runner.state.control(match[1], match[2])
                elif match := re.fullmatch(r"/api/jobs/([^/]+)/append", path):
                    human.append(runner.state, match[1], data.get("text"))
                else:
                    return self.send_error(404)
                self.send({"ok": True})
            except human.NotQueued as exc:
                self.send({"error": str(exc)}, code=409)
            except (TypeError, ValueError) as exc:
                if self.path.startswith("/api/updates/"):
                    return self.send({"ok": False, "api_version": "1", "error": {
                        "code": "invalid_request", "message": "Invalid request body"}}, code=400)
                self.send(failure("invalid_request", "Expected JSON object") if self.path.startswith(BASE) else {"error": str(exc)}, code=400)

        do_PUT = do_PATCH = do_DELETE = do_POST

    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.restarting = False
    return httpd


LOGIN = r"""<!doctype html><html lang="en" data-mode="__MODE__"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Blasto Core</title>
<style>
:root{color-scheme:light dark}body{max-width:460px;margin:6vh auto;padding:0 20px;font:16px/1.5 system-ui}
h1{margin:.25em 0}small,code{opacity:.8}code,output{overflow-wrap:anywhere}
label,output,code{display:block;margin:.8em 0}input:not([type=checkbox]),button{display:block;box-sizing:border-box;width:100%;padding:.7em;border:1px solid #8888;border-radius:8px;font:inherit}
button{background:#315ac6;color:white;cursor:pointer;margin:1em 0;font-weight:600}button:disabled{opacity:.5}
section{margin:1.5em 0;border-top:1px solid #8886}a{color:LinkText}#message{position:sticky;top:0;background:Canvas}
[hidden]{display:none!important}
</style><body>
<strong>Blasto Core</strong><h1 id="title"></h1><p role="status" id="message"></p>
<a hidden href="/#settings" id="back">← Dashboard settings</a>
<form id="account" method="post">
<label>Username<input id="username" autocomplete="username" required pattern=".*\S.*"></label>
<label hidden id="signupAddress">Recovery email (optional)<input type="email" autocomplete="email" id="ownerEmail"></label>
<label hidden id="old">Current password<input type="password" id="current" autocomplete="current-password"></label>
<label><span id="passwordLabel">Password</span><input id="password" type="password" required autocomplete="new-password"></label>
<label hidden id="upgrade">Existing Blasto API token<input type="password" id="setupToken" autocomplete="off"></label>
<div id="options" hidden>
<section><label><input type="checkbox" id="gh"> Enable GitHub sign-in</label>
<div id="github" hidden>GitHub OAuth app callback URL<code id="callback"></code>
<label>Client ID<input id="client"></label>
<label>Client secret <small id="masked"></small><input id="secret" type="password" autocomplete="off"></label>
<label>Allowed GitHub username<input id="user"></label></div></section>
<section><label><input type="checkbox" id="cf"> Enable Cloudflare Access</label>
<div id="access" hidden><label>Team domain<input id="domain" placeholder="team.cloudflareaccess.com"></label>
<label>AUD tag<input id="aud"></label><label>Allowed email<input type="email" id="email"></label></div></section>
</div>
<button id="submit"></button></form>
<details hidden id="recovery"><summary>Forgot password or verify email</summary>
<label>Email<input id="recoveryEmail" type="email" autocomplete="email"></label>
<button id="forgot">Send reset code</button> <button id="verifyRequest">Send verification code</button>
<label>One-time code<input id="code" autocomplete="one-time-code"></label>
<button id="confirmEmail">Verify email</button>
<label>New password for reset<input id="replacement" type="password" autocomplete="new-password"></label>
<button id="resetPassword">Reset password</button></details>
<a hidden id="signin" href="/auth/github/login">Sign in with GitHub</a>
<div id="security" hidden><form id="providers" method="post"><button>Save sign-in options</button></form>
<section><h2>Programmatic API token</h2>For CLI clients and automation. Rotating or revoking stops the previous token immediately.
<button id="rotate">Generate token</button><button hidden id="revoke">Revoke token</button><output id="issued"></output></section></div>
<script>
const $=id=>document.getElementById(id), mode=document.documentElement.dataset.mode
const settings=mode==='settings', setup=mode==='setup'||mode==='protected'
$('title').textContent=settings?'Auth & Security':setup?'Set up Blasto Core':'Sign in'
$('submit').textContent=settings?'Update username and password':setup?'Create owner':'Sign in'
$('signin').hidden=mode!=='github'
$('upgrade').hidden=!($('setupToken').required=mode==='protected')
$('old').hidden=!($('current').required=settings)
if(settings)$('passwordLabel').textContent='New password'
if(!settings&&!setup)$('password').autocomplete='current-password'
$('callback').textContent=location.origin+'/auth/github/callback'
$('options').hidden=!settings&&!setup
function toggle(){
  for(const [id,flag] of [['github','gh'],['access','cf']]){
    const off=!$(flag).checked
    $(id).hidden=off
    for(const input of $(id).querySelectorAll('input')){
      input.disabled=off
      input.required=!off&&(input.id!=='secret'||!$('masked').textContent)
    }
  }
}
$('gh').onchange=$('cf').onchange=toggle
toggle()
function options(){
  return {github:$('gh').checked?{id:$('client').value,secret:$('secret').value,user:$('user').value}:null,
    access:$('cf').checked?{domain:$('domain').value,aud:$('aud').value,email:$('email').value}:null}
}
async function request(path,data){
  $('message').textContent=''
  const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  if(res.status===403&&(await res.json().catch(()=>({}))).mfa)throw Error('Verify with two-factor authentication on the dashboard, then come back.')
  if(!res.ok)throw Error(({401:'Check your credentials or sign in again.',403:'Check the current password and site origin.',409:'Settings changed. Reload the page.'})[res.status]||'Check the fields and try again.')
  return res.json()
}
function action(element,fn){
  element[element.tagName==='FORM'?'onsubmit':'onclick']=async e=>{
    e.preventDefault()
    const button=e.submitter||element
    button.disabled=true
    try{await fn()}catch(err){$('message').textContent=err.message}
    finally{button.disabled=false}
  }
}
$('signupAddress').hidden=!setup
if(settings)request('/api/email/status').then(s=>{$('signupAddress').hidden=!!s.email})
$('recovery').hidden=setup
for(const [id,path] of [['forgot','forgot-password'],['verifyRequest','verify-email/request']]){
  action($(id),async()=>{
    await request('/api/auth/'+path,{email:$('recoveryEmail').value})
    $('message').textContent='If eligible, check your email for a code. It expires in 30 minutes.'
  })
}
action($('confirmEmail'),async()=>{
  await request('/api/auth/verify-email/confirm',{token:$('code').value.trim()})
  $('message').textContent='Email verified.'
  $('code').value=''
})
action($('resetPassword'),async()=>{
  await request('/api/auth/reset-password',{token:$('code').value.trim(),password:$('replacement').value})
  location.replace('/')
})
action($('account'),async()=>{
  const data={username:$('username').value,password:$('password').value}
  if(settings)Object.assign(data,{current:$('current').value,email:$('ownerEmail').value})
  if(setup)Object.assign(data,options(),{setup_token:$('setupToken').value,email:$('ownerEmail').value})
  await request(settings?'/api/auth/password':setup?'/auth/setup':'/auth/login',data)
  location.replace(settings?'/#settings':'/'+location.search+location.hash)
})
function tokenStatus(active){
  $('rotate').textContent=active?'Rotate token':'Generate token'
  $('revoke').hidden=!active
}
if(settings){
  $('back').hidden=false
  $('providers').prepend($('options'))
  request('/api/auth/settings').then(({username,github,access,token})=>{
    $('username').value=username
    $('gh').checked=!!github
    if(github){
      $('client').value=github.id
      $('user').value=github.user
      $('masked').textContent='•••• saved · leave blank to keep'
    }
    $('cf').checked=!!access
    if(access)for(const key of ['domain','aud','email'])$(key).value=access[key]
    toggle()
    tokenStatus(token)
    $('security').hidden=false
  }).catch(err=>$('message').textContent=err.message)
  action($('providers'),async()=>{await request('/api/auth/providers',options());location.reload()})
  for(const id of ['rotate','revoke'])action($(id),async()=>{
    const {token}=await request('/api/auth/token',{revoke:id==='revoke'})
    tokenStatus(!!token)
    $('issued').textContent=token?'Copy now. Shown only once. '+token:'Revoked'
  })
}
</script></body></html>
"""


HTML = r"""<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Blasto Core</title>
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
#browserDialog{width:min(1000px,94vw)}#browserFrame{display:block;width:100%;border:1px solid var(--line)}
.caution{border-left:4px solid var(--accent);background:var(--bg);padding:14px;border-radius:8px}
#vault h2{margin:0 auto 0 0}#vaultFilters{margin:16px 0}#connectionSearch{flex:3 1 260px}#category{flex:1 1 180px}
#accounts>div{padding:14px 0;border-top:1px solid var(--line)}
#accounts .identity{flex:1 1 320px;min-width:0}#accounts small{display:block;margin:4px 0 8px}
#accounts button{min-height:36px;padding:6px 10px}#accounts code{font-size:12px}
#connectionForm h2,#connectionForm h3,#connectionForm p{margin:0}
#connectionForm label{gap:4px}#connectionForm .row{display:flex}
#connectionForm input[type=checkbox]{width:auto}#connectionForm .row:last-child{justify-content:flex-end}
#credentials{display:grid;gap:10px}#credentials textarea{min-height:60px;-webkit-text-security:disc}
#repoSettings{margin-bottom:14px}#repoSettings label{min-width:0}
.head h2{margin:0 auto 0 0}.rows{margin:12px 0}.rows>div{padding:14px 0;border-top:1px solid var(--line)}
.rows .identity{flex:1 1 320px;min-width:0}.rows small{display:block;margin:4px 0}.rows button{min-height:36px;padding:6px 10px}
.fields h2,.fields h3,.fields p{margin:0}.fields label{gap:4px}.fields .row{display:flex}.fields input[type=checkbox]{width:auto}
.fields .row:last-child{justify-content:flex-end}#mfaPolicy{display:grid;gap:12px}

.preset{padding:8px 0;border-bottom:1px solid var(--line)}.preset span{flex:1;min-width:0}.preset small{display:block}.preset pre{width:100%}
#projects{max-width:220px}#settings code{padding:4px}a{color:var(--accent)}button:disabled{opacity:.5;cursor:default}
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
<header><button id="menu" aria-label="Menu">☰</button><strong>Blasto Core</strong>
<select id="projects" aria-label="Project Switcher"><option disabled>Project Switcher</option></select><span hidden id="github" class="row"></span>
<button id="create">+ New Project</button><small id="version"></small><a hidden id="updateHint" class="badge" href="#settings"></a><button id="theme">Light / Dark</button><button class="primary" id="toggle">Start</button></header>
<div id="error" role="alert"></div>
<div class="layout"><nav id="nav">
<button class="selected">Workers</button><button>Needs Your Input <span class="badge" id="badge">0</span></button>
<button>Ready for Review <span class="badge" id="reviewBadge">0</span></button><button>AI Usage &amp; Load</button><button>Machines</button><button>Settings</button></nav>
<div>
<article hidden id="guide"><h2>Setup Walkthrough</h2>
<p>Check each step as you review it. Refresh to check connections.</p>
<ol id="guideSteps"></ol>
<p>Optional remote control requires a trusted display worker with owner access. See Blasto Remote in Settings.</p>
<a href="https://github.com/blastoinc/core/blob/main/docs/SETUP.md" target="_blank" rel="noopener">Deployment and pairing guide</a> ·
<a href="/security">Verify email &amp; manage sign-in</a>
<button id="guideMachines">Add a machine</button> <button id="guideSettings">Settings</button>
<button id="guideTest">Send test email</button> <button id="guideRefresh">Refresh</button>
<button id="guideDismiss">Dismiss</button><p role="status" id="guideResult"></p></article>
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
<select aria-label="Work type for routing" id="workType"><option value="auto">Detect work type</option><option value="ui_ux">UI / UX</option><option value="backend_code">Backend code</option><option value="quick_edit">Quick edit</option><option value="review_analysis">Review / analysis</option><option value="chat">Chat</option><option value="voice">Voice</option></select>
<span class="row" id="workPick"></span><small id="target">Current checkout</small><button id="send" class="primary" disabled>Queue work</button>
<span id="queueStatus" role="status"></span></div></article></section>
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
<small id="routing"></small>
<div class="row" id="actions"></div>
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
<button id="container">Add Cloudflare Container Worker</button></article>
<article><div class="row"><h2>Worker Auto-Updates</h2>
<button id="workerCheck">Check updates</button><button id="workerRollout" class="primary">Roll out now</button></div>
<form class="row" id="workerPolicy">
<label>Mode <select id="workerMode"><option>manual</option><option>auto</option><option>pinned</option></select></label>
<label>Channel <select id="workerChannel"><option>stable</option><option>beta</option><option>pinned</option></select></label>
<label>Batch size <input id="workerBatch" type="number" min="1" required></label>
<label><input id="workerRollback" type="checkbox"> Auto-rollback</label>
<button>Save policy</button></form><div id="workerVersions"></div></article>
<p id="hint" role="status"></p><div id="nodes"></div><h2>Browser Sessions</h2><div id="browsers"></div>
<h3>Workspaces</h3><div id="workspaces"></div>
<article><h2>Storage &amp; recovery</h2><p id="storageStatus" role="status"></p>
<details id="storageOptions"><summary>Configure storage</summary>
<div class="row"><label>Database <select id="database"><option value="durable_object">Durable Object / standalone</option>
<option value="d1">D1</option><option value="hyperdrive">Hyperdrive</option></select></label>
<label>SQL dialect <select id="dialect"><option>postgres</option><option>mysql</option></select></label>
<label>Objects <select id="objects"><option>local</option><option>r2</option><option>s3</option><option>azure_blob</option><option>gcs</option></select></label></div>
<p>For S3 or standalone R2, configure credentials on the server and enter the matching endpoint.</p>
<div class="row"><label>Endpoint <input id="endpoint"></label><label>Bucket <input id="bucket"></label>
<label>Region <input id="region"></label><label>Prefix <input id="prefix"></label>
</div><div class="row"><label>Azure account <input id="azureAccount"></label><label>Container <input id="containerName"></label>
<label>GCS project <input id="project_id"></label></div>
<details><summary>Azure / GCS credential variable names (never enter secrets)</summary><div class="row">
<label>sas token env <input id="sas_token_env"></label>
<label>shared key env <input id="shared_key_env"></label>
<label>credential env <input id="credential_env"></label>
<label>hmac access key env <input id="hmac_access_key_env"></label>
<label>hmac secret env <input id="hmac_secret_env"></label>
<label>service account env <input id="service_account_env"></label>
</div></details><div class="row"><button id="testStorage">Test</button><button id="saveStorage">Save storage</button></div></details>
<div id="storageRules"></div><h3>Recent recoveries</h3><div id="recoveries"></div></article></section>
<section hidden id="settings">
<article>
<h2>Blasto Remote</h2>
<p>Start a session, then connect the display worker using the session ID below. Take control to send keys, tap or drag.</p>
<form class="row" id="remoteStart"><input name="worker" placeholder="Worker" value="default" required>
<select name="mode"><option>desktop</option><option>browser</option><option>app</option></select>
<input name="url" type="url" placeholder="Browser URL"><input name="app_name" placeholder="Application">
<button class="primary">Start session</button></form>
<select id="remoteList" aria-label="Remote session"></select>
<div hidden id="remoteTools">
<p>Session ID <code id="remoteCode"></code></p>
<div class="row">
<button data-handoff="takeover">Take control</button>
<button data-handoff="release_to_ai">Return to AI</button>
<button data-handoff="pause_ai">Pause</button>
<button id="remoteClose">Close session</button>
<small id="remoteOwner" role="status"></small>
<select id="remoteWindow" aria-label="Focus window"></select>
<label>Stream <select id="remoteSpeed"><option value="15">Balanced</option><option value="6">Low bandwidth</option><option value="30">Smooth</option></select></label>
<button id="remoteRefresh">Refresh windows</button></div>
<img draggable="false" referrerpolicy="no-referrer" id="remoteView" alt="Waiting for a frame from the worker" tabindex="0" style="display:block;width:100%;height:auto;touch-action:none;margin:12px 0;border-radius:10px;background:#191919;color:white">
<form id="remoteType"><input name="text" required placeholder="Type on remote computer"><button>Send text</button></form>
<select id="remoteLogin" aria-label="Saved login"></select><button id="remoteFill">Fill login</button><button id="remoteOtp">Fill code</button>
</div></article>
<article>
<h2>Blasto Core Secrets</h2>
<form class="row" id="coreVault" autocomplete="off">
<select id="coreKind" name="kind"><option value="login">Login</option><option value="api_key">API key</option><option value="note">Private note</option></select>
<input required name="label" placeholder="Label">
<span class="row" id="coreLogin"><input name="domain" placeholder="Domain"><input name="username" placeholder="Username">
<input type="password" name="password" autocomplete="new-password" placeholder="Password">
<input type="password" name="totp_secret" placeholder="Optional TOTP seed"></span>
<input hidden type="password" name="value" placeholder="Key or note">
<button class="primary">Save secret</button></form>
<div id="coreEntries"></div></article>
<article><h2>1Password Connector</h2>
<p id="opStatus"></p>
<form class="row" id="opSetup" autocomplete="off">
<select name="mode"><option value="connect">Connect Server</option><option value="service_account">Service account</option></select>
<input name="connect_url" type="url" placeholder="Connect or adapter URL">
<input required name="token" type="password" autocomplete="new-password" placeholder="Token">
<button class="primary">Connect to Blasto</button></form>
<button id="opRemove">Disconnect</button></article>

<article><h2>Cloudflare Email Sending</h2>
<button id="guideOpen">Reopen Setup Walkthrough</button>
<p id="mailStatus"></p><input type="email" id="testTo" placeholder="Test recipient" aria-label="Test recipient">
<button id="mailTest">Send test email</button><p role="status" id="mailResult"></p>
<h3>Email notification preferences</h3><div id="mailPrefs"></div>
<p>Security alerts and account recovery emails are always enabled.</p></article>
<article class="row"><a href="/security">Auth &amp; Security</a><button id="logout">Sign out</button></article>
<article id="systemContext">
<div class="row"><h2>System Context</h2><label><input type="checkbox" id="ctxAuto"> Learn from successful jobs</label></div>
<p>Shared across all projects. Pinned entries appear first.</p>
<div class="row"><input type="search" id="ctxSearch" placeholder="Search learned context" aria-label="Search context">
<select id="ctxFilter" aria-label="Filter by category"><option value="">All categories</option></select></div>
<div id="ctxList"></div>
<form class="row" id="ctxForm"><select id="ctxCategory" aria-label="New entry category"></select>
<input id="ctxContent" required placeholder="What should we remember?" aria-label="New context"><button>Add entry</button></form>
<details><summary>Sync with other services</summary>
<p>Enter service base URLs. Sync shares all entries, including forgotten records, with the selected services.</p>
<div class="row"><label>Core URL <input type="url" id="ctx_core_url"></label>
<label>Vibe URL <input type="url" id="ctx_vibe_url"></label>
<label>Bots URL <input type="url" id="ctx_bots_url"></label></div>
<div class="row"><button id="ctxSave">Save URLs</button><button id="ctxSync">Sync now</button></div></details>
<small role="status" id="ctxStatus"></small></article>
<article id="license">
<h2>License &amp; Trial</h2>
<p id="licenseStatus" aria-live="polite"></p>
<div class="row">
<form id="activateLicense"><input type="password" aria-label="License key" placeholder="Blasto Core license key" autocomplete="off" required>
<button>Activate License Key</button></form>
<form id="redeemLicense"><input type="password" aria-label="Blasto Admin code" placeholder="Invite, trial or comp code" autocomplete="off" required>
<button>Redeem Code</button></form>
</div><small id="licenseNote" role="status"></small>
</article>
<article id="vault">
<div class="row"><h2>Connections &amp; Secrets</h2>
<button id="newSecret" disabled>Custom Secret</button><button class="primary" id="newConnection" disabled>Add Connection</button></div>
<small>Workers use the default account for each service when available, otherwise the first account in scope.</small>
<div class="row" id="vaultFilters">
<select id="category" aria-label="Filter by category"><option value="">All categories</option></select>
<input id="connectionSearch" type="search" aria-label="Search connections and secrets" placeholder="Search connections and secrets"></div>
<div id="accounts"></div><small id="vaultStatus" role="status"></small>
</article>
<article><h2>Source control</h2>
<div class="row">
<label>Product <select id="vProduct"><option>core</option><option>vibe</option><option>bots</option><option>blasto</option></select></label>
<label>Provider <select id="vProvider"><option value="">Auto</option><option value="github">GitHub</option><option value="bitbucket">Bitbucket</option><option value="origin">Origin (Cursor/Grok)</option></select></label>
<label>Repository <input id="vRepo" placeholder="URL or blastoinc/core"></label>
<button id="vBind">Save binding</button><button id="vClear">Unbind</button></div>
<small id="vBound">Leave repository blank to use the product binding.</small>
<div class="row"><button id="vPrs">Pull requests</button><button id="vCreate">Open PR</button>
<button id="vRuns">Actions &amp; pipelines</button><button id="vTrigger">Trigger run</button></div>
<div id="vResults"></div><pre id="vDetail" role="status"></pre></article>
<article><h2>Project</h2>
<div class="row" id="repoSettings"><label>GitHub account <select id="githubAccount"></select></label>
<label>Repository <select id="repo"><option value="">Current checkout</option></select></label>
<small id="repoStatus" role="status"></small></div>
<div class="row"><label>Max active tasks <input id="projectCap" type="number" min="1" step="1" placeholder="No limit"></label>
<span class="row" id="projectPick"></span>
<button id="saveProject">Save project model and limit</button> <small id="projectSaved" role="status"></small></div>
<p>Limits how many of this project's fleet tasks run at once across all machines. Leave blank for no limit.</p>
<p>The project model applies to new work unless the task picks its own.</p></article>
<article><h2>Global AI Config</h2><div class="row">
<label>Routing <select id="policy"><option value="round_robin">Take turns</option><option value="least_busy">Least busy</option><option value="weighted">Weighted</option></select></label>
<label>Parallel jobs <input type="number" id="cap" min="1" max="1024"></label>
<label>Prefer <select id="preferred"></select></label>
<label><input type="checkbox" id="included"> Subscription CLI only</label>
<label><input type="checkbox" id="paid"> Allow paid fallback</label>
<label><input type="checkbox" id="autoPick"> Auto-pick model &amp; family by difficulty and usage</label>
<label><input type="checkbox" id="autoPr"> Auto-open GitHub PRs (auto_pr)</label></div>
<p><small>Auto-pick ranks the providers a task may use and sets the model per job. Routes and Prefer still limit the choice. Update every worker before turning it on.</small></p>
<details id="catalog"><summary>Popular Provider Presets</summary><div class="row">
<select id="presetGroup" aria-label="Preset category"><option value="">All</option><option value="subscription_cli">Subscription CLI</option><option value="cloud_api">Cloud API</option><option value="self_hosted">Self-hosted</option></select>
<input id="presetSearch" type="search" aria-label="Search presets" placeholder="Search presets"></div><div id="presets"></div></details>
<details id="advanced"><summary>Advanced JSON</summary><textarea id="json" rows="16"></textarea></details>
<p><button class="primary" id="save">Save settings</button> <small id="saved"></small></p></article>
<article><div class="row head"><h2>Voice AI Models</h2><button class="primary" id="newVoice">Add Voice Model</button></div>
<small>Connected apps read these settings. They use the default model unless they pick another.</small>
<div id="voiceModels" class="rows"></div>
<div class="row"><label><input type="checkbox" id="voiceEnabled"> Start in conversation mode</label>
<label><input type="checkbox" id="voiceRealtime"> Realtime speech</label>
<label><input type="checkbox" id="voiceBargeIn"> Let people interrupt</label>
<label>Fallback voice <input id="voiceDefault" maxlength="100" placeholder="None"></label></div>
<small id="voiceStatus" role="status"></small></article>
<article><div class="row head"><h2>Users &amp; Access (RBAC)</h2><button class="primary" id="newUser">Add User</button></div>
<small>Only the owner signs in here. Other users call the API with their own token, limited by their roles.</small>
<div id="users" class="rows"></div><p id="userStatus" role="status"></p>
<h3>Two-factor authentication (2FA)</h3>
<form id="mfaPolicy"><label>Policy <select id="mfaMode"><option value="optional">Optional</option><option value="required">Required for everyone</option><option value="required_for_roles">Required for some roles</option></select></label>
<div id="mfaRolesRow">Roles that need 2FA<div class="row" id="mfaRoles"></div></div>
<div>Allowed methods<div class="row" id="mfaAllowed"></div></div>
<div>Accept only these when 2FA is required (none selected accepts every allowed method)<div class="row" id="mfaRequired"></div></div>
<div class="row"><button>Save policy</button><small id="policySaved" role="status"></small></div></form></article>
<article><h2>Control Plane <span hidden class="badge" id="updateBadge">Update available</span></h2><p id="updateInfo">Checking for updates...</p>
<div class="row"><button id="updateCheck">Check for updates</button><button class="primary" id="updateStart" disabled>Update Control Plane</button>
<a hidden id="releaseLink" target="_blank" rel="noopener noreferrer">Release notes</a></div><p id="updateStatus" role="status"></p></article></section>
</div></div>
<dialog id="connectionDialog" aria-labelledby="connectionTitle"><form id="connectionForm" autocomplete="off">
<h2 id="connectionTitle">Add Connection</h2>
<label>Service<select id="service"></select></label>
<label id="secretNameLabel">Environment variable<input id="secretName" placeholder="MY_API_KEY" pattern="[A-Za-z_][A-Za-z0-9_]*" spellcheck="false"></label>
<label><span id="labelCaption">Account label</span><input id="accountLabel" maxlength="100"></label>
<label>Project scope<input id="connectionProjects" required list="projectIds" spellcheck="false">
<small>Enter comma-separated project IDs or * for all current and future projects.</small></label>
<datalist id="projectIds"></datalist>
<label class="row" id="defaultLabel"><input id="defaultAccount" type="checkbox">Use as default for this service</label>
<button type="button" id="connectionOAuth" hidden></button>
<h3 id="authMode">API Key / Token</h3>
<small id="oauthReason"></small><small id="serviceHint"></small>
<div id="credentials"></div>
<p class="minus" role="alert" id="connectionError"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">Cancel</button>
<button class="primary" id="saveConnection">Save connection</button></div>
</form></dialog>
<dialog id="modal"><h2>Add Machine</h2>Install the Blasto Core CLI, open your repository and sign in with <pre>codex login</pre>or<pre>claude auth login</pre>
Run this once-only secret command in that checkout. Keep it private.<pre id="command"></pre><button id="copy">Copy command</button> <button id="close">Done</button></dialog>
<dialog id="newProject"><h2>New Project</h2><form id="projectForm">
<label>Name<input id="projectName" required></label><label>Project ID<input id="pid" required pattern="[a-zA-Z0-9][a-zA-Z0-9._\-]*"></label>
<label>Repositories · primary first<input id="repos" required placeholder="owner/api, owner/web"></label>
<label>Tasks URL (optional)<input id="tasksUrl" type="url"></label>
<div>Default model<span class="row" id="createPick"></span></div>
<label>Max active tasks (optional)<input id="newProjectCap" type="number" min="1" step="1" placeholder="No limit"></label>
<div class="row"><button class="primary">Create project</button><button type="button" onclick="this.closest('dialog').close()">Cancel</button></div></form></dialog>
<dialog id="cloud"><h2>Add Cloudflare Container Worker</h2>
<p class="caution">Cloudflare Containers are ephemeral and spin down when idle. They work best with API keys or OpenRouter. If you're using subscription logins without an API key (like ChatGPT Codex or Claude CLI) or need persistent local files/caches, connect a persistent Mac or Linux machine instead.</p>
<form id="cloudForm"><label>Worker name<input id="nodeName" required placeholder="cloud-1"></label>
<label>Parallel jobs<input id="capacity" type="number" min="1" required value="1"></label>
<label>API providers from Settings<input id="cloudProviders" list="apiProviders" required placeholder="openrouter_free, openai_compatible"></label>
<datalist id="apiProviders"></datalist>
<small>Save provider presets and add API keys in Settings under Connections &amp; Secrets first. Uses the project's primary public repository.</small>
<label>Labels<input id="nodeLabels" placeholder="linux, cloud"></label>
<div class="row"><button class="primary">Add worker</button><button type="button" onclick="this.closest('dialog').close()">Cancel</button></div></form></dialog>
<dialog id="browserDialog" aria-labelledby="browserTitle"><h2 id="browserTitle"></h2><p id="browserStatus" role="status"></p>
<img id="browserFrame" alt="Live browser view">
<div id="browserInput"><form id="browserForm"><label>Type into the page<input id="browserText" required autocomplete="off"></label>
<div class="row"><button>Send text</button><button type="button" id="browserEnter">Press Enter</button></div></form></div>
<div class="row"><button class="primary" id="takeover"></button><button type="button" onclick="this.closest('dialog').close()">Close</button></div></dialog>
<dialog id="reviewDialog" aria-labelledby="actionTitle"><form id="reviewForm">
<h2 id="actionTitle"></h2><p id="actionSummary"></p>
<div id="choices"></div><label id="nameLabel"><span></span><input id="reviewName" required autocomplete="off"></label>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="primary" id="applyAction"></button></div>
</form></dialog>
<dialog id="voiceDialog" aria-labelledby="voiceTitle"><form id="voiceForm" class="fields" autocomplete="off">
<h2 id="voiceTitle"></h2>
<label>ID<input id="voiceId" required pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" placeholder="my-voice-model"></label>
<label>Name<input id="voiceLabel" maxlength="100" placeholder="Same as the ID"></label>
<label>Provider<input id="voiceProvider" required list="voiceProviders" pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"></label>
<datalist id="voiceProviders"><option value="openai"></option><option value="gemini_api"></option><option value="xai"></option></datalist>
<label>Model<input id="voiceModel" required maxlength="200" pattern="[^\s\-]\S*"></label>
<label>Family<input id="voiceFamily" maxlength="100" placeholder="Detect from the model"></label>
<label>Speed<select id="voiceSpeed"><option value="">Detect from the model</option><option value="fast">Fast</option><option value="standard">Standard</option><option value="deep">Deep</option></select></label>
<label>Voice<input id="voiceName" maxlength="100" placeholder="Use the fallback voice"></label>
<label class="row"><input type="checkbox" id="voiceModelRealtime"> Supports realtime speech</label>
<p class="minus" role="alert"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="primary">Save voice model</button></div>
</form></dialog>
<dialog id="userDialog" aria-labelledby="userTitle"><form id="userForm" class="fields" autocomplete="off">
<h2 id="userTitle"></h2>
<label>Email<input id="userEmail" type="email" maxlength="254"></label>
<label>Username<input id="userName" maxlength="100"></label>
<label>Display name<input id="userDisplay" maxlength="100"></label>
<label>Core role<select id="userCore"></select></label>
<label>Vibe role<select id="userVibe"></select></label>
<div><h3>Project roles</h3><small>Core owners and admins can open every project.</small><div id="userProjects"></div></div>
<label class="row"><input type="checkbox" id="userActive"> Active</label>
<p class="minus" role="alert"></p>
<div class="row"><button type="button" onclick="this.closest('dialog').close()">Cancel</button><button class="primary">Save user</button></div>
</form></dialog>
<dialog id="methods" aria-labelledby="methodsTitle"><h2 id="methodsTitle"></h2><small id="methodsHint"></small>
<div id="methodList" class="rows"></div><p class="minus" role="alert"></p>
<div class="row"><button id="addMethod" class="primary">Add method</button><button id="verifyMethod">Verify this session</button>
<button onclick="this.closest('dialog').close()">Done</button></div></dialog>
<dialog id="mfaDialog" aria-labelledby="mfaTitle"><form id="mfaForm" class="fields" autocomplete="off">
<h2 id="mfaTitle"></h2><p id="mfaHint"></p>
<div id="mfaNew"><label>Method<select id="mfaType"></select></label>
<label>Name<input id="mfaName" maxlength="100" placeholder="My phone"></label></div>
<div id="mfaSetup">Add this key to your authenticator app, then enter the code it shows.<code id="mfaSecret"></code>
<a id="mfaUri">Open in an authenticator app on this device</a></div>
<label id="mfaCodeLabel">6-digit code<input id="mfaCode" required inputmode="numeric" autocomplete="one-time-code" pattern="\s*(\d\s*){6}"></label>
<p class="minus" role="alert" id="mfaError"></p>
<div class="row"><button type="button" id="mfaCancel"></button><button type="button" id="mfaKey">Use security key or passkey</button>
<button class="primary" id="mfaSubmit"></button></div></form></dialog>
<script>
const $=id=>document.getElementById(id), form=$('answerForm'), input=form.querySelector('input')
const project=new URLSearchParams(location.search).get('project')||'default'
const repoKey=project==='default'?'repo':'repo:'+project
let current, providers={}, lastRefresh=0, lastJob='', refreshId=0, inspectId=0
let selected='', page=0, paused=false, asked='', cfg, repo=localStorage[repoKey]||''
const labels={running:'Working',waiting:'Queued',needs_human:'Waiting for You',review:'Ready for Review',completed:'Ready for Review',blocked:'Blocked',paused:'Paused',stopped:'Stopped'}
const taskActions={waiting:['pause','stop'],running:['pause','stop'],paused:['resume','stop'],stopped:['resume'],needs_human:['stop']}
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
const workTypes={ui_ux:'UI / UX',backend_code:'Backend code',quick_edit:'Quick edit',review_analysis:'Review / analysis',chat:'Chat',voice:'Voice'}
const routeText=r=>r?.model?[r.model,r.family,r.speed,workTypes[r.work_type]].filter(Boolean).join(' · '):''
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
  const r=await fetch(url,{headers,method,body:JSON.stringify(data)})
  if(r.status===401){
    location.replace(project==='default'?'/':'/?project='+encodeURIComponent(project))
    await new Promise(()=>{})
  }
  if(r.status===403||r.status===409&&/^(users|mfa)/.test(path)||r.status===429){
    const {error,mfa}=await r.json().catch(()=>({}))
    if(mfa&&!/\/mfa\b/.test(path)){
      await unlock(mfa)
      return api(path,data,method)
    }
    if(error)throw Object.assign(Error(error),{status:r.status})
  }
  if(r.status===409&&path==='update')throw Object.assign(Error('Already up to date, or an update is running.'),{status:r.status})
  if(r.status===409 && path==='review')throw Object.assign(Error('Work changed. Nothing was updated. Check your selection and try again.'),{status:r.status})
  if(r.status===409&&path.startsWith('browser/'))throw Object.assign(Error('The session is closed, its worker is offline, or someone else has control.'),{status:r.status})
  if(r.status===409)throw Object.assign(Error('Not saved. The task already started, or that name or ID is taken.'),{status:r.status})
  if(!r.ok)throw Object.assign(Error('Request failed ('+r.status+'). Check your settings and credentials.'),{status:r.status})
  $('error').textContent=''
  return path==='events'?r.body:r.json()
}
Array.from($('nav').children).forEach((b,i)=>b.onclick=async()=>{
  page=i;selected='';lastJob='';$('nav').classList.remove('open')
  checked.clear();lastList='';shown=[];inspected=null
  $('quick').hidden=i===2||i===5||!!localStorage.dismiss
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
async function control(id,action,status){
  const warning=action==='delete'?'Delete '+id+' and its saved output? Tasks that depend on it will stay queued.':
    status==='running'?'Interrupt '+id+'? The current attempt will be lost.':''
  if(warning&&!confirm(warning))return
  await api('jobs/'+id+'/'+action,{})
  if(action==='delete'&&selected===id)selected=''
  await refresh()
}
async function inspect(id){
  const request=++inspectId
  if(id!==selected||!id){
    inspected=null
    $('single').hidden=$('reviewMeta').hidden=$('reviewStatus').hidden=true
    lastJob=''
    for(const key of ['actions','activity','artifact','promptText'])$(key).replaceChildren()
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
  const ran=j.result_provider?[j.result_provider,j.result_model]:[j.provider,j.model]
  const reviewing=page===2
  showJobTitle($('title'),j,j.repo,!reviewing&&ran.filter(Boolean).join(" / "),!reviewing&&statusText(j))
  if(reviewing){
    inspected=j
    $('reviewStatus').hidden=false
    $('reviewStatus').dataset.status=view
    $('reviewStatus').textContent=view==='trash'?'From '+(j.review.cleared?'Cleared':'Ready'):statusText(j)
    $('reviewMeta').textContent=[j.node_id||j.stream,...ran].filter(Boolean).join(' · ')
    $('reviewMeta').hidden=!$('reviewMeta').textContent
    selectionChanged()
  }
  const route=routeText(j.resolved)
  $('routing').textContent=[route&&'Model · '+route,j.routing_reason].filter(Boolean).join(' — ')
  $('actions').replaceChildren()
  for(const action of [...taskActions[j.status]||[],'delete'])
    add($('actions'),'button',action[0].toUpperCase()+action.slice(1)+' task').onclick=()=>control(id,action,j.status)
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
    ...picked('createPick'),max_active_tasks:optionalNumber($('newProjectCap'))})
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
$('logout').onclick=async()=>{await fetch('/auth/logout',{method:'POST'});sessionStorage.removeItem('foreman');location.reload()}
const suggested={claude:['opus','sonnet','haiku']}
function picker(id,blank,pick={}){
  const box=$(id);box.replaceChildren()
  const provider=add(box,'select',''), model=add(box,'input',''), options=add(box,'datalist','')
  provider.setAttribute('aria-label','Provider');model.setAttribute('aria-label','Model')
  options.id=id+'Models';model.setAttribute('list',options.id)
  const names=Object.keys(providers)
  if(pick.provider&&!names.includes(pick.provider))names.push(pick.provider)
  provider.append(new Option(blank,''),...names.map(n=>new Option(n,n)))
  const update=()=>{
    const p=providers[provider.value]||{}
    model.disabled=!provider.value
    model.placeholder=provider.value?'Model · '+(p.model||'provider default'):'Model'
    options.replaceChildren(...[...new Set([p.model,...suggested[p.type]||[]])].filter(Boolean).map(m=>new Option(m,m)))
  }
  provider.value=pick.provider||'';model.value=pick.model||''
  provider.onchange=()=>{model.value='';update()}
  update()
}
function picked(id){
  const [provider,model]=$(id).children||[];if(!provider)return {}
  return {provider:provider.value||null,model:model.value.trim()||null}
}
async function loadPicks(){
  const result=await api('projects')
  providers=result.providers
  current=result.projects.find(p=>p.id===result.active_project)
  const own=[current.provider,current.model].filter(Boolean).join(' / ')
  picker('workPick',own?'Project default · '+own:'Automatic')
  picker('projectPick','Automatic',current)
  picker('createPick','Automatic')
  return result
}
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
  const {projects,active_project}=await loadPicks()
  for(const p of projects)$('projects').add(new Option(p.name,p.id))
  $('projects').value=active_project
  if(current.repos.length&&!current.repos.includes(repo))repo=current.primary_repo
  showRepo()
  if(!draft.value)draft.value=current.tasks_url||''
  updateQueueButton()
  if(location.hash==='#settings')$('nav').lastElementChild.click()
  else checkUpdate().catch(()=>{})
}
let release, updating=false
async function checkUpdate(refresh){
  release=await api('update/check'+(refresh?'?refresh=1':''))
  const r=release, found=r.update_available
  $('updateInfo').textContent='Running '+r.current_version+' · '+(r.error||r.message||(found?r.latest_version+' is available':'Latest release is '+r.latest_version))+
    (found&&!r.method?' · Configure a release repository or deployment hook on the Worker to update from here':'')
  $('updateHint').textContent='Update '+r.latest_version
  $('updateHint').hidden=$('updateBadge').hidden=!found
  $('releaseLink').hidden=!r.release_url
  if(r.release_url)$('releaseLink').href=r.release_url
  $('updateStart').disabled=updating||!found||!r.method
}
function showUpdate(s){
  const box=$('updateStatus')
  box.textContent=s.message+' '
  if(s.run_url){const a=add(box,'a','View deployment');a.href=s.run_url;a.target='_blank';a.rel='noopener noreferrer'}
  return ['running','restarting'].includes(s.state)
}
async function watchUpdate(){
  if(updating)return
  updating=$('updateStart').disabled=true
  while(true){
    let s
    try{s=await api('update/status')}
    catch{$('updateStatus').textContent='Waiting for the control plane to come back...'}
    if(s&&!showUpdate(s)){
      if(s.state==='succeeded')add($('updateStatus'),'button','Reload dashboard').onclick=()=>location.reload()
      break
    }
    await new Promise(done=>setTimeout(done,3000))
  }
  updating=false
  await checkUpdate(true)
}
async function updatePanel(){
  await checkUpdate()
  if(!updating&&showUpdate(await api('update/status')))await watchUpdate()
}
$('updateHint').onclick=e=>{e.preventDefault();$('nav').lastElementChild.click()}
$('updateCheck').onclick=()=>checkUpdate(true)
$('updateStart').onclick=async()=>{
  if(!confirm('Update the control plane to '+release.latest_version+'? It will restart.'))return
  showUpdate(await api('update',{}))
  await watchUpdate()
}
setInterval(()=>checkUpdate().catch(()=>{}),3600000)
let editingPolicy=false
$('workerPolicy').oninput=()=>{editingPolicy=true}
$('workerPolicy').onsubmit=async e=>{
  e.preventDefault()
  await api('updates/policy',{mode:$('workerMode').value,channel:$('workerChannel').value,
    max_concurrent_updates:Number($('workerBatch').value),rollback_on_failure:$('workerRollback').checked},'PUT')
  editingPolicy=false
  await refresh()
}
async function workerAction(path,data={}){
  await api('updates/'+path,data)
  await refresh()
}
$('workerCheck').onclick=()=>workerAction('check')
$('workerRollout').onclick=()=>workerAction('rollout',{scope:'all'})
function showWorkerUpdates({policy,workers}){
  if(!editingPolicy){
    $('workerMode').value=policy.mode
    $('workerChannel').value=policy.channel
    $('workerBatch').value=policy.max_concurrent_updates
    $('workerRollback').checked=policy.rollback_on_failure
  }
  $('workerVersions').replaceChildren()
  for(const w of workers){
    const row=add($('workerVersions'),'div','')
    row.className='row'
    add(row,'strong',w.worker_id)
    add(row,'span',w.worker_classes.join(' + ')).className='badge'
    add(row,'span',w.state+(w.deferred?' · deferred':w.queued?' · queued':'')).className='badge'
    const names=Object.keys({...w.installed_versions,...w.target_versions})
    add(row,'small',names.map(k=>k+' '+(w.installed_versions[k]??'—')+' → '+(w.target_versions[k]??'—')).join(' · ')||'No inventory')
    if(w.failure)add(row,'small',w.failure.message)
    const button=add(row,'button','Rollback')
    button.disabled=!w.can_rollback||['draining','updating','verifying','rolling_back'].includes(w.state)
    button.onclick=()=>workerAction('workers/'+encodeURIComponent(w.worker_id)+'/rollback')
  }
}
const storageFields=['database','dialect','objects','endpoint','bucket','region','prefix','account','container','project_id','sas_token_env','shared_key_env','credential_env','hmac_access_key_env','hmac_secret_env','service_account_env']
const storageField=k=>$(k==='container'?'containerName':k==='account'?'azureAccount':k)
function storageVisibility(){
  const type=$('objects').value
  const azure=type==='azure_blob', google=type==='gcs', s3=type==='s3'||type==='r2'
  const show={dialect:$('database').value==='hyperdrive',endpoint:type!=='local',prefix:type!=='local',
    bucket:s3||google,region:s3,account:azure,container:azure,project_id:google,sas_token_env:azure,
    shared_key_env:azure,credential_env:azure||google,hmac_access_key_env:google,hmac_secret_env:google,service_account_env:google}
  for(const [k,visible] of Object.entries(show)){
    const field=storageField(k)
    field.disabled=!visible
    field.parentElement.hidden=!visible
  }
  storageField('credential_env').closest('details').hidden=!(azure||google)
}
$('objects').onchange=()=>{
  $('endpoint').value=''
  $('credential_env').value=''
  storageVisibility()
}
$('database').onchange=storageVisibility
async function storagePanel(action){
  try{
    const input=action&&Object.fromEntries(storageFields.filter(k=>!storageField(k).disabled).map(k=>[k,storageField(k).value.trim()]).filter(([,v])=>v))
    const {config,policy:p}=await api(action==='test'?'storage/test':'storage/config',input,action==='save'?'PUT':undefined)
    $('storageStatus').textContent=(action==='test'?'Test passed · ':'Configured · ')+config.database+' · '+config.objects
    if(!action)for(const k of storageFields)storageField(k).value=config[k]||(k==='dialect'?'postgres':'')
    storageVisibility()
    const rules=$('storageRules')
    rules.replaceChildren()
    add(rules,'p','Ephemeral · '+p.ephemeral.join(', ')+' · '+p.ttl_seconds/3600+' h TTL')
    add(rules,'p','Durable · '+p.durable.join(', ')+' and payloads over '+p.max_bytes+' bytes')
    add(rules,'p','Warn below '+p.warn_pct+'% free disk. Block allocations and clean up below '+p.block_pct+'%.')
  }catch(e){$('storageStatus').textContent=e.message}
}
$('testStorage').onclick=()=>storagePanel('test')
$('saveStorage').onclick=()=>storagePanel('save')
const gib=bytes=>(bytes/2**30).toFixed(1)+' GiB'
function showTelemetry(a,{capabilities:c={},telemetry:t={}}){
  if(t.disk_total_bytes){
    const low=t.disk_free_pct<10
    add(a,'p',(low?'⚠ Low disk: ':'Disk: ')+gib(t.disk_free_bytes)+' free of '+gib(t.disk_total_bytes)).className=low?'minus':''
    meter(a,100-t.disk_free_pct,low?'var(--bad)':'var(--good)')
  }
  const free=t.mem_free_bytes==null?'':gib(t.mem_free_bytes)+' free of '
  add(a,'p',[t.mem_total_bytes&&'RAM: '+free+gib(t.mem_total_bytes),t.cpu_count&&t.cpu_count+' CPUs',
    t.load_avg&&'load '+t.load_avg.join(' ')].filter(Boolean).join(' · '))
  if(!c.features)return
  const tools=Object.entries(c.toolchains||{}).map(([name,version])=>(name+' '+version).trim())
  add(a,'small',[c.os,c.arch,...tools,c.features.includes('browser')?'browser ready':'no browser',
    ...c.features.filter(f=>f!=='browser'&&f!=='docker')].filter(Boolean).join(' · '))
}
let watched, frames
const browserPost=(verb,data)=>api('browser/sessions/'+watched.session_id+'/'+verb,{...data,actor:'human'})
function watchBrowser(id){
  frames=new EventSource('/api/browser/sessions/'+id+'/stream?format=sse')
  frames.onmessage=e=>{
    watched=JSON.parse(e.data)
    const human=watched.controller==='human'
    $('browserTitle').textContent=watched.title||'Browser'
    $('browserStatus').textContent=watched.url+' · '+(human?'You have control. Click the page or type below.':'AI has control')
    if(watched.frame)$('browserFrame').src=watched.frame
    $('browserInput').hidden=!human
    $('takeover').textContent=human?'Hand back to AI':'Take control'
    if(!$('browserDialog').open)$('browserDialog').showModal()
    if(watched.status!=='active')$('browserDialog').close()
  }
}
$('browserDialog').onclose=()=>{frames.close();$('browserText').value='';$('browserFrame').src=''}
$('takeover').onclick=()=>browserPost('control',{controller:watched.controller==='human'?'ai':'human'})
$('browserFrame').onclick=async e=>{
  if(watched.controller!=='human')return
  const {width,height}=watched.viewport, box=e.target
  await browserPost('action',{action:'click',x:Math.round(e.offsetX*width/box.clientWidth),y:Math.round(e.offsetY*height/box.clientHeight)})
}
$('browserForm').onsubmit=async e=>{
  e.preventDefault()
  await browserPost('action',{action:'type',text:$('browserText').value})
  $('browserText').value=''
}
$('browserEnter').onclick=()=>browserPost('action',{action:'key',key:'Enter'})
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
  if(page===4){
    const updates=await api('updates/status')
    if(request!==refreshId)return
    showWorkerUpdates(updates)
    if(!$('storageStatus').textContent)storagePanel()
    api('health/fleet').then(({events})=>{
      const log=$('recoveries')
      log.replaceChildren()
      if(!events.length)add(log,'p','No recoveries recorded.')
      for(const e of events.slice(-5).reverse())add(log,'p',new Date(e.at*1000).toLocaleString()+' · '+e.node_id+' · '+e.reason+' · '+e.scopes.length+' released')
    }).catch(()=>{$('recoveries').textContent='Recovery history unavailable.'})
    const {sessions}=await api('browser/sessions?status=active')
    if(request!==refreshId)return
    $('browsers').replaceChildren()
    if(!sessions.length)add($('browsers'),'p','No active browser sessions')
    for(const b of sessions){
      const a=add($('browsers'),'article','')
      add(a,'strong',b.title||b.url)
      add(a,'p',[b.url,b.worker_id,b.bot_id,b.controller==='human'?'Human in control':'AI in control'].filter(Boolean).join(' · '))
      add(a,'button','Watch').onclick=()=>watchBrowser(b.id)
    }
    const {workspaces}=await api('workspaces?project_id='+encodeURIComponent(project))
    if(request!==refreshId)return
    $('workspaces').replaceChildren()
    if(!workspaces.length)add($('workspaces'),'p','No workspaces for this project.')
    for(const w of workspaces){
      const row=add($('workspaces'),'article','')
      add(row,'strong',[w.workspace_id,w.worker_id,w.status].join(' · '))
      add(row,'button','Clean up').onclick=async()=>{
        if(confirm('Delete this workspace and its snapshot?')){
          await api('workspaces/'+w.workspace_id,{},'DELETE')
          refresh()
        }
      }
    }
    $('nodes').replaceChildren()
    for(const n of s.nodes){
      const a=add($('nodes'),'article','')
      add(a,'strong',[n.node_id,n.status,n.health!==n.status&&n.health].filter(Boolean).join(' · '))
      if(n.disk_free_pct!=null)add(a,'p',Math.round(n.disk_free_pct)+'% disk free · '+Math.round(n.ram_pressure_pct)+'% RAM used · '+n.failure_streak+' failures')
      if(!n.revoked)add(a,'button','Recover').onclick=async()=>{
        if(confirm('Release active tasks for reassignment?')){await api('workers/'+n.node_id+'/recover',{});refresh()}
      }
      add(a,'p',[n.managed?'Cloudflare Container':n.hostname,n.version,n.repo,...n.labels||[],...n.providers||[]].filter(Boolean).join(' · '))
      if(n.toolchains?.length)add(a,'p','Toolchains · '+n.toolchains.join(', '))
      const leases=n.active_leases.map(l=>{
        const path=(l.project||'default')+'/'+l.task_id
        return l.title&&l.title!==l.task_id?l.title+' ('+path+')':path
      })
      add(a,'p',[leases.length+'/'+n.max_concurrency+' active',...leases].join(' · '))
      showTelemetry(a,n)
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
  const fleet=new Map(s.jobs.filter(j=>j.id).map(j=>[j.id,j]))
  if(!page)$('taskIds').replaceChildren(...Array.from(fleet,([id,j])=>new Option(j.prompt.slice(0,60),id)))
  if(page===2)return renderInbox()
  const jobs=s.jobs.filter(j=>!j.review?.trashed&&(!page||j.status==='needs_human'))
  $('jobs').replaceChildren()
  if(!jobs.some(j=>j.task_id===selected))selected=jobs[0]?.task_id||''
  for(const j of jobs){
    const b=add($('jobs'),'button','')
    showJobTitle(b,j,j.node_id||j.provider||j.stream,routeText(j.resolved))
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
  const pick=picked('workPick')
  let body={spec,kind:$('kind').value,work_type:$('workType').value,repo,...pick}
  if(spec.startsWith('[')||spec.startsWith('{')){
    try{
      const v=JSON.parse(spec)
      body=v.tasks
        ? {tasks:v.tasks,serial:v.serial,depends_on:v.depends_on,repo,...pick}
        : {tasks:Array.isArray(v)?v:[v],repo,...pick}
    }catch{}
  }
  const ids=list($('dependsOn').value)
  if(ids.length){
    if(body.depends_on!==undefined&&!Array.isArray(body.depends_on))throw Error('Expected an array of task IDs in depends_on.')
    body.depends_on=[...new Set([...(body.depends_on||[]),...ids])]
  }
  if($('serial').checked){
    if(!body.tasks)throw Error('Paste a JSON task array to run tasks in order.')
    body.serial=true
  }
  draft.readOnly=$('kind').disabled=true
  updateQueueButton()
  queueStatus.textContent=''
  try{
    const {task_ids,routes}=await api('tasks/submit',body)
    queueStatus.className='plus'
    queueStatus.textContent=['✓ '+task_ids.length+(task_ids.length===1?' task queued':' tasks queued'),
      routes?.length===1&&routeText(routes[0])].filter(Boolean).join(' · ')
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
$('join').onclick=async()=>{$('command').textContent=(await api('nodes/tokens',{})).join_command;$('modal').showModal()}
$('copy').onclick=()=>navigator.clipboard.writeText($('command').textContent)
$('close').onclick=()=>$('modal').close()
$('modal').onclose=()=>$('command').textContent=''
const presets=__PRESETS__
const presetGroups={subscription_cli:'Subscription CLI',cloud_api:'Cloud API',self_hosted:'Self-hosted'}
function showPresets(){
  const group=$('presetGroup').value, query=$('presetSearch').value.trim().toLowerCase()
  $('presets').replaceChildren()
  for(const p of presets){
    const models=[...new Set(Object.values(p.models))].join(' → ')
    const details=[presetGroups[p.category],p.cost,p.env,models].filter(Boolean).join(' · ')
    if(group&&p.category!==group||!(p.label+' '+details).toLowerCase().includes(query))continue
    const row=add($('presets'),'div','');row.className='row preset'
    const text=add(row,'span',p.label);add(text,'small',details)
    const button=add(row,'button',p.local?'Local config':cfg?.providers[p.id]?'Added':'Add')
    button.setAttribute('aria-label',button.textContent+' '+p.label)
    button.disabled=!p.local&&!!cfg?.providers[p.id]
    button.onclick=()=>p.local?showLocalPreset(row,p):addPreset(p)
  }
  if(!$('presets').childElementCount)add($('presets'),'p','No matching presets')
}
function showLocalPreset(row,p){
  const shown=row.querySelector('pre')
  if(shown)return shown.remove()
  add(row,'pre','Runs a command, so it cannot be saved here. Add it to the config file of a standalone or local queue. Fleet jobs cannot pick it, and a machine that has it only in --local-config is not sent jobs because of it.\n'+JSON.stringify({providers:{[p.id]:p.config}},null,2))
}
function addPreset(p){
  if($('advanced').open)cfg=JSON.parse($('json').value)
  if(!cfg.providers[p.id]){
    cfg.providers[p.id]=structuredClone(p.config)
    $('preferred').add(new Option(p.id,p.id))
    if(cfg.default_providers?.length)(cfg.default_fallback??=[]).push(p.id)
  }
  $('json').value=JSON.stringify(cfg,null,2)
  const notes=[p.id+' configured']
  if(/YOUR|your-/.test(JSON.stringify(p.config)))notes.push('Replace the placeholders in Advanced JSON')
  if(p.env)notes.push('Set '+p.env+' on the worker')
  if(p.cost==='paid'&&!cfg.allow_paid_fallback)notes.push('Needs Allow paid fallback')
  $('saved').textContent=[...notes,'Save settings to apply'].join(' · ')
  showPresets()
}
$('presetGroup').onchange=$('presetSearch').oninput=showPresets
function cliProviders(){
  return Object.entries(cfg.providers).filter(([n,p])=>['codex','claude','gemini_cli','grok'].includes(p.type||n)).map(([,p])=>p)
}
$('paid').onchange=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  cfg.allow_paid_fallback=$('paid').checked
  $('json').value=JSON.stringify(cfg,null,2)
}
$('autoPick').onchange=()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  cfg.router={...cfg.router,auto_model_selection:$('autoPick').checked}
  $('json').value=JSON.stringify(cfg,null,2)
}
$('saveProject').onclick=async()=>{
  await api('projects/'+project,{...picked('projectPick'),max_active_tasks:optionalNumber($('projectCap'))},'PUT')
  await loadPicks()
  $('projectSaved').textContent='Saved'
}
let connections=[], catalog=[], editing=null
const serviceFor=id=>catalog.find(c=>c.provider===id)
function renderConnections(){
  const rows=$('accounts'), query=$('connectionSearch').value.trim().toLowerCase(), category=$('category').value
  rows.replaceChildren()
  for(const c of connections){
    const service=serviceFor(c.provider)
    if(category&&category!==service.category)continue
    if(![service.display_name,c.provider,c.account_label,...c.env_vars,...c.projects].join(' ').toLowerCase().includes(query))continue
    const row=add(rows,'div',''), info=add(row,'div',''), name=add(info,'div','')
    row.className=name.className='row';info.className='identity'
    add(name,'b',c.account_label)
    if(c.is_default)add(name,'span','Default').className='badge plus'
    const scope=c.projects.includes('*')?'All projects':'Projects · '+c.projects.join(', ')
    const mode=c.provider==='custom'?'':c.auth_mode==='oauth'?'OAuth':'API Key / Token'
    add(info,'small',[service.display_name,mode,scope,c.status].filter(Boolean).join(' · '))
    const fields=add(info,'div','');fields.className='row'
    for(const key of c.env_vars)add(fields,'code',key+' '+c.masked_preview[key])
    if(!c.is_default)
      add(row,'button','Set default').onclick=()=>changeConnection(c,{is_default:true})
    add(row,'button','Edit').onclick=()=>openConnection(c.provider,c)
    add(row,'button','Delete').onclick=()=>{
      if(confirm('Delete '+c.account_label+' and its stored credentials?'))return changeConnection(c)
    }
  }
  if(!rows.childElementCount)add(rows,'p',connections.length?'No matches. Try another search or category.':
    'Add a service account or a custom environment variable to get started.')
}
$('category').onchange=$('connectionSearch').oninput=renderConnections
async function reloadConnections(message='',provider='github'){
  connections=(await api('connections')).connections
  renderConnections()
  $('vaultStatus').textContent=message
  $('newConnection').disabled=$('newSecret').disabled=false
  if(provider!=='github')return
  const accounts=connections.filter(c=>c.provider==='github'&&(c.projects.includes('*')||c.projects.includes(project)))
  const selected=accounts.find(a=>a.id===localStorage[accountKey])
  const automatic=accounts.find(a=>a.is_default)||accounts[0]
  if(!selected)localStorage.removeItem(accountKey)
  $('githubAccount').replaceChildren(new Option(automatic?'Automatic · '+automatic.account_label:'No GitHub account',''),
    ...accounts.map(a=>new Option(a.account_label,a.id)))
  $('githubAccount').value=selected?.id||''
  $('githubAccount').disabled=!accounts.length
  loadRepos()
}
async function changeConnection(c,update){
  await api('connections/'+c.id,update,update?'PATCH':'DELETE')
  await reloadConnections(update?'Default account updated.':'Deleted '+c.account_label+'.',c.provider)
}
function openConnection(provider,c=null){
  editing=c
  $('connectionForm').reset()
  $('service').value=provider
  $('service').disabled=!!c
  $('connectionProjects').value=c?c.projects.join(', '):project
  $('secretName').value=c?.provider==='custom'?c.env_vars[0]:''
  $('accountLabel').value=c?.account_label===$('secretName').value?'':c?.account_label||''
  renderCredentials()
  $('connectionDialog').showModal()
}
function renderCredentials(){
  const s=serviceFor($('service').value), custom=s.provider==='custom'
  const oauth=editing?.auth_mode==='oauth'
  $('connectionTitle').textContent=(editing?'Edit ':'Add ')+(custom?'Custom Secret':'Connection')
  $('labelCaption').textContent=custom?'Label (optional)':'Account label'
  $('accountLabel').required=!custom
  $('accountLabel').placeholder=custom?'Short description':'My '+s.display_name
  $('defaultLabel').hidden=custom
  $('secretNameLabel').hidden=$('secretName').disabled=!custom
  $('secretName').required=custom
  const first=!connections.some(c=>c.provider===s.provider)
  $('defaultAccount').checked=$('defaultAccount').disabled=first||!!editing?.is_default
  $('connectionOAuth').hidden=!!editing||!s.oauth_available
  $('connectionOAuth').textContent='Connect '+s.display_name+' with OAuth'
  $('authMode').hidden=custom
  $('authMode').textContent=oauth?'OAuth':'API Key / Token'
  $('oauthReason').hidden=!!editing||s.oauth_available||!s.auth_modes.includes('oauth')
  $('oauthReason').textContent=s.oauth_reason||''
  $('serviceHint').textContent=!editing?s.hint:oauth?'Edit the label or scope of this OAuth account.':'Leave a value blank to keep it unchanged.'
  $('saveConnection').textContent=editing?'Save changes':custom?'Save secret':'Save connection'
  $('connectionError').textContent=''
  const fields=$('credentials');fields.replaceChildren()
  if(oauth)return
  for(const key of custom?['value']:s.env_vars){
    if(s.provider==='github'&&key==='GH_TOKEN')continue // alias for GITHUB_TOKEN
    const optional=s.optional.includes(key)
    const label=add(fields,'label',custom?'Value':key+(optional?' (optional)':''))
    // Password inputs strip line breaks from pasted keys and JSON.
    const multiline=custom||key==='GOOGLE_APPLICATION_CREDENTIALS_JSON'
    const field=add(label,multiline?'textarea':'input','')
    if(!multiline)field.type='password'
    field.spellcheck=false;field.autocomplete='off';field.dataset.key=key
    field.required=!editing&&!optional
    const preview=editing?.masked_preview[custom?editing.env_vars[0]:key]
    field.placeholder=preview||''
    if(optional&&preview){
      const clear=add(fields,'label',''), box=add(clear,'input','')
      clear.className='row';box.type='checkbox'
      clear.append('Remove '+key)
      box.onchange=()=>field.disabled=box.checked
    }
  }
}
$('newConnection').onclick=()=>openConnection(catalog.find(c=>c.provider!=='custom').provider)
$('newSecret').onclick=()=>openConnection('custom')
$('service').onchange=renderCredentials
$('connectionDialog').onclose=()=>{
  $('credentials').replaceChildren()
  $('connectionForm').reset()
  editing=null
}
async function saveConnection(oauth){
  if(!$('accountLabel').reportValidity()||!$('connectionProjects').reportValidity())return
  const provider=$('service').value, projects=list($('connectionProjects').value)
  if(!projects.length||projects.includes('*')&&projects.length>1){
    $('connectionError').textContent='Enter project IDs or a single *.'
    return
  }
  const data={provider,projects,account_label:$('accountLabel').value.trim()}
  if(provider!=='custom')data.is_default=$('defaultAccount').checked
  $('saveConnection').disabled=$('connectionOAuth').disabled=true
  try{
    if(oauth){
      const {url}=await api('connections/oauth/'+provider+'/start',data)
      $('credentials').replaceChildren()
      return location.assign(url)
    }
    const env={}
    for(const field of $('credentials').querySelectorAll('[data-key]')){
      if(field.disabled)env[field.dataset.key]=null
      else if(field.value)env[field.dataset.key]=field.value
    }
    if(provider==='custom')Object.assign(data,{name:$('secretName').value,...env})
    else if(Object.keys(env).length)data.env=env
    await api(editing?'connections/'+editing.id:'connections',data,editing?'PATCH':'POST')
    $('connectionDialog').close()
  }catch(error){
    $('connectionError').textContent=error.message
    return
  }finally{
    $('saveConnection').disabled=$('connectionOAuth').disabled=false
  }
  $('connectionSearch').value=$('category').value=''
  await reloadConnections(provider==='custom'?'Secret saved.':'Connection saved.',provider)
}
$('connectionOAuth').onclick=()=>saveConnection(true)
$('connectionForm').onsubmit=e=>{e.preventDefault();return saveConnection(false)}
const opPath='connectors/1password', remotePath='remote-sessions'
let remoteId='', remoteTimer, remoteFps=15, remotePoint, remoteGeneration=0
const remoteView=$('remoteView')
let remoteUpdates=Promise.resolve()
function remoteCall(action,data,method){
  if(!remoteId)throw Error('Select a session first')
  const path=remotePath+'/'+remoteId+action
  if(!data&&!method)return api(path)
  const run=()=>api(path,data,method)
  remoteUpdates=remoteUpdates.then(run,run)
  return remoteUpdates
}
function remoteError(e){$('error').textContent=e.message}
async function refreshRemote(selected=''){
  const {sessions}=await api(remotePath)
  $('remoteList').replaceChildren(new Option('Choose session',''),...sessions.map(s=>new Option(s.worker+' · '+(s.title||s.app_name||s.mode)+' · '+s.controller,s.id)))
  $('remoteList').value=selected
  await selectRemote()
}
async function selectRemote(){
  const generation=++remoteGeneration
  clearTimeout(remoteTimer)
  remoteId=$('remoteList').value
  const id=remoteId
  $('remoteCode').textContent=''
  $('remoteTools').hidden=!id
  remoteView.removeAttribute('src')
  $('remoteLogin').replaceChildren()
  if(!id)return
  const {session}=await remoteCall('')
  if(remoteId!==id)return
  $('remoteCode').textContent=id
  remoteFps=session.fps
  $('remoteOwner').textContent='Control · '+session.controller
  $('remoteWindow').replaceChildren(new Option('Focus window',''),...session.windows.map(w=>new Option(w.title||w.app_name,w.id||w.window_id)))
  let seq=-1
  async function draw(){
    if(generation!==remoteGeneration||id!==remoteId||$('settings').hidden)return
    if(document.hidden){remoteTimer=setTimeout(draw,500);return}
    try{
      const {frame}=await remoteCall('/frame?compact=1')
      if(generation!==remoteGeneration||id!==remoteId)return
      const src=frame.frame_data_url||frame.frame_url
      if(src&&seq!==frame.seq&&/^(data:image\/(png|jpeg|webp);base64,|https:\/\/|\/[^/])/i.test(src)){
        remoteView.src=src;seq=frame.seq
      }
      remoteTimer=setTimeout(draw,1000/remoteFps)
    }catch(e){remoteError(e)}
  }
  draw()
  const query='?url='+encodeURIComponent(session.url)+'&app='+encodeURIComponent(session.app_name)
  if(!session.url&&!session.app_name)return
  const {secrets}=await api('secrets/match'+query)
  const logins=secrets.map(i=>new Option(i.label,JSON.stringify({provider:i.provider,item_id:i.id})))
  if(session.url&&(await api(opPath+'/status')).healthy){
    for(const i of (await api(opPath+'/items'+query)).items)logins.push(new Option(i.title,JSON.stringify({provider:i.provider,item_id:i.item_id,vault_id:i.vault_id})))
  }
  if(id===remoteId)$('remoteLogin').replaceChildren(...logins)
}
$('remoteRefresh').onclick=selectRemote
$('remoteList').onchange=selectRemote
$('remoteStart').onsubmit=async e=>{
  e.preventDefault()
  const data=Object.fromEntries(new FormData(e.target))
  if(data.mode==='browser'&&!data.url){$('error').textContent='Enter a browser URL.';return}
  const {session}=await api(remotePath,data)
  await refreshRemote(session.id)
}
$('remoteClose').onclick=async()=>{await remoteCall('',undefined,'DELETE');await refreshRemote()}
for(const btn of document.querySelectorAll('[data-handoff]'))btn.onclick=async()=>{
  const {session}=await remoteCall('/control',{action:btn.dataset.handoff})
  $('remoteOwner').textContent='Control · '+session.controller
}
$('remoteWindow').onchange=e=>remoteCall('/focus',{mode:'app',window_id:e.target.value})
$('remoteSpeed').onchange=async e=>{
  const fps=Number(e.target.value)
  await remoteCall('',{fps,scale:fps===6?.5:1,quality:fps===6?45:80},'PATCH')
  remoteFps=fps
}
function sendRemote(type,data){return remoteCall('/input',{source:'human',type,...data}).catch(()=>{$('error').textContent='Take control before sending input.'})}
function remoteCoords(e){
  const r=remoteView.getBoundingClientRect(),clamp=x=>Math.max(0,Math.min(1,x))
  return {nx:clamp((e.clientX-r.left)/r.width),ny:clamp((e.clientY-r.top)/r.height)}
}
remoteView.oncontextmenu=e=>e.preventDefault()
remoteView.onpointercancel=()=>{remotePoint=null}
remoteView.onpointerdown=e=>{remoteView.setPointerCapture(e.pointerId);remotePoint=remoteCoords(e)}
remoteView.onpointerup=e=>{
  if(!remotePoint)return
  const {nx,ny}=remoteCoords(e)
  if(Math.hypot(nx-remotePoint.nx,ny-remotePoint.ny)>.01)sendRemote('drag',{...remotePoint,to_nx:nx,to_ny:ny})
  else sendRemote(e.button===2?'right_click':'click',{nx,ny})
  remotePoint=null
}
remoteView.onwheel=e=>{e.preventDefault();sendRemote('scroll',{dx:e.deltaX,dy:e.deltaY})}
remoteView.onkeydown=remoteView.onkeyup=e=>{
  if(e.key==='Escape')return
  e.preventDefault();sendRemote(e.type==='keydown'?'key_down':'key_up',{key:e.key})
}
$('remoteType').onsubmit=e=>{e.preventDefault();sendRemote('type_text',{text:e.target.elements.text.value});e.target.reset()}
function fillRemote(fields){
  if($('remoteLogin').value)return remoteCall('/fill-credential',{...JSON.parse($('remoteLogin').value),fields})
}
$('remoteFill').onclick=()=>fillRemote(['username','password'])
$('remoteOtp').onclick=()=>fillRemote(['totp'])
async function coreEntries(){
  const {secrets}=await api('secrets?provider=core_secrets')
  $('coreEntries').replaceChildren(...secrets.map(i=>{
    const row=document.createElement('p'),remove=document.createElement('button')
    row.textContent=[i.label,i.kind,i.username,...i.domains].filter(Boolean).join(' · ')+' '
    remove.textContent='Delete'
    remove.onclick=async()=>{await api('secrets/'+i.id,undefined,'DELETE');await coreEntries()}
    row.append(remove);return row
  }))
}
const coreForm=$('coreVault')
$('coreKind').onchange=()=>{
  const login=$('coreKind').value==='login'
  $('coreLogin').hidden=!login;coreForm.elements.value.hidden=login
}
coreForm.onsubmit=async e=>{
  e.preventDefault()
  const {kind,label,domain,username,password,totp_secret,value}=Object.fromEntries(new FormData(coreForm))
  await api('secrets',kind==='login'?{kind,label,domains:domain?[domain]:[],username,password,totp_secret}:{kind,label,value})
  coreForm.reset();$('coreKind').onchange();await coreEntries()
}
async function opStatus(){
  const s=await api(opPath+'/status')
  $('opStatus').textContent=s.healthy?'Connected · '+s.vault_count+' vaults':s.configured?'Connection unavailable':'Disconnected'
  $('opRemove').hidden=!s.configured
}
$('opSetup').onsubmit=async e=>{
  e.preventDefault()
  const {mode,connect_url,token}=Object.fromEntries(new FormData(e.target))
  await api(opPath+'/configure',{mode,connect_url,[mode==='connect'?'connect_token':'service_account_token']:token})
  e.target.reset();await opStatus()
}
$('opRemove').onclick=async()=>{await api(opPath,undefined,'DELETE');await opStatus()}

const ctxPath='context/system',ctxKeys=['core_url','vibe_url','bots_url']
let contextState
for(const category of ['preference','convention','background','interest','project_learning','goal']){
  for(const id of ['ctxFilter','ctxCategory'])add($(id),'option',category.replace('_',' ')).value=category
}
function drawContext(){
  const list=$('ctxList'),q=$('ctxSearch').value.trim().toLowerCase(),cat=$('ctxFilter').value
  list.replaceChildren()
  const entries=(contextState?.entries||[]).filter(e=>(!cat||e.category===cat)&&e.content.toLowerCase().includes(q))
  for(const e of entries.sort((a,b)=>b.pinned-a.pinned)){
    const row=add(list,'p',''),path=ctxPath+'/'+encodeURIComponent(e.id)
    add(row,'small',e.category.replace('_',' ')+' · '+e.source_service+(e.pinned?' · Pinned':''))
    add(row,'div',e.content)
    const actions=add(row,'div','');actions.className='row'
    add(actions,'button','Edit').onclick=()=>{
      const content=prompt('Edit context',e.content)?.trim()
      if(content)contextAction(()=>api(path,{content},'PATCH'))
    }
    add(actions,'button',e.pinned?'Unpin':'Pin').onclick=()=>contextAction(()=>api(path,{pinned:!e.pinned},'PATCH'))
    add(actions,'button','Forget').onclick=()=>{
      if(confirm('Forget this entry across services on the next sync?'))contextAction(()=>api(path,{},'DELETE'))
    }
  }
  if(!entries.length)add(list,'p',q||cat?'No matching entries.':'No learned entries yet.')
}
$('ctxSearch').oninput=$('ctxFilter').onchange=drawContext
async function contextAction(action,loadPeers=false){
  const status=$('ctxStatus')
  status.textContent='Working…'
  try{
    const result=await action?.()
    contextState=await api(ctxPath)
    $('ctxAuto').checked=contextState.auto_learn
    if(loadPeers)for(const key of ctxKeys)$('ctx_'+key).value=contextState.peers[key]
    drawContext()
    status.textContent=typeof result==='string'?result:action?'Saved.':''
  }catch(err){
    if(contextState)$('ctxAuto').checked=contextState.auto_learn
    status.textContent=err.message
  }
}
$('ctxAuto').onchange=()=>contextAction(()=>api(ctxPath+'/settings',{auto_learn:$('ctxAuto').checked},'PUT'))
$('ctxForm').onsubmit=event=>{
  event.preventDefault()
  contextAction(async()=>{
    await api(ctxPath+'/learn',{explicit:true,entry:{category:$('ctxCategory').value,content:$('ctxContent').value}})
    $('ctxContent').value=''
  })
}
function savePeers(){
  const peers=Object.fromEntries(ctxKeys.map(k=>[k,$('ctx_'+k).value.trim()]))
  return api(ctxPath+'/settings',{peers},'PUT')
}
$('ctxSave').onclick=()=>contextAction(savePeers,true)
$('ctxSync').onclick=()=>contextAction(async()=>{
  const {peers}=await savePeers()
  const targets=[...new Set(Object.values(peers).filter(Boolean))]
  if(!targets.length)return 'Enter a peer URL first.'
  if(!confirm('Share all context including forgotten entries with '+targets.join(', ')+'?'))return 'Sync canceled.'
  const messages=[]
  for(const target of targets){
    try{
      const {entries}=await api(ctxPath+'?include_forgotten=true')
      const response=await fetch(target+'/api/context/system/sync',{method:'POST',credentials:'include',redirect:'error',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({source_service:'core',entries})})
      const remote=await response.json()
      if(!response.ok||!remote.ok||!Array.isArray(remote.entries))throw Error()
      await api(ctxPath+'/sync',{source_service:remote.service,entries:remote.entries})
      messages.push(target+' synced.')
    }catch{messages.push(target+' failed. Check the URL, sign-in and cross-origin access.')}
  }
  return messages.join(' ')
},true)
async function showGuide(change){
  const walkthrough=await api('setup/walkthrough'+(change?'/progress':''),change)
  const {progress,steps,backend}=walkthrough
  $('guide').hidden=progress.dismissed
  $('guideSteps').replaceChildren(...steps.map(step=>{
    const li=document.createElement('li'),label=document.createElement('label'),box=document.createElement('input')
    box.type='checkbox'
    box.checked=progress.completed.includes(step.id)
    box.title='Mark reviewed'
    box.onchange=()=>showGuide({completed:box.checked?[...progress.completed,step.id]:progress.completed.filter(k=>k!==step.id)})
    label.append(box,' '+step.title+(step.id==='storage'?' ('+backend+')':'')+' — '+step.status)
    li.append(label)
    return li
  }))
}
$('guideMachines').onclick=()=>$('nav').children[4].click()
$('guideSettings').onclick=()=>$('nav').children[5].click()
$('guideDismiss').onclick=()=>showGuide({dismissed:true})
$('guideOpen').onclick=async()=>{await showGuide({dismissed:false});$('guide').scrollIntoView()}
$('guideRefresh').onclick=()=>showGuide()
async function mailSettings(){
  const status=await api('email/status')
  $('mailStatus').textContent=status.mode+' · '+(status.email||'No recovery email')+(status.verified?' (verified)':'')+
    (status.tested?' · Last test accepted':'')
  $('testTo').value=status.email||''
  const prefs=await api('notifications/email/preferences')
  $('mailPrefs').replaceChildren(...Object.entries(prefs).map(([key,value])=>{
    const label=document.createElement('label'),box=document.createElement('input')
    box.type='checkbox';box.checked=value
    box.onchange=async()=>{
      try{await api('notifications/email/preferences',{[key]:box.checked},'PUT')}
      catch(e){box.checked=!box.checked;$('mailResult').textContent=e.message}
    }
    label.append(box,' '+key.replaceAll('_',' '));return label
  }))
}
for(const [id,result] of [['mailTest','mailResult'],['guideTest','guideResult']]){
  $(id).onclick=async()=>{
    try{
      const r=await api('email/test',{to:id==='mailTest'?$('testTo').value:undefined})
      $(result).textContent=!r.ok?'Delivery failed. Check sender configuration.':r.mode==='outbox'?'Saved to the development outbox.':'Accepted by Cloudflare.'
      await showGuide()
      if(id==='mailTest')await mailSettings()
    }catch(e){$(result).textContent='Check the test recipient in Settings.'}
  }
}
showGuide().catch(e=>$('error').textContent=e.message)
async function licensePanel(action='status',data){
  const note=$('licenseNote')
  const buttons=$('license').querySelectorAll('button')
  buttons.forEach(b=>b.disabled=true)
  note.textContent='Checking license…'
  try{
    const s=await api('license/'+action,data)
    if(action!=='status'&&!s.valid){
      note.textContent='Blasto Admin · '+s.status.replaceAll('_',' ')
      return
    }
    $('licenseStatus').textContent='Blasto Core · Mode: '+s.mode+' · Plan: '+(s.plan||'—')+' · Status: '+s.status+
      ' · Trial days remaining: '+(s.trial_days_remaining??'—')
    note.textContent=action==='status'?'':'License activated'
  }catch(e){note.textContent=e.message}
  finally{buttons.forEach(b=>b.disabled=false)}
}
for(const [id,action,field] of [['activateLicense','activate','license_key'],['redeemLicense','redeem','code']]){
  $(id).onsubmit=e=>{
    e.preventDefault()
    const input=$(id).querySelector('input')
    licensePanel(action,{[field]:input.value.trim()})
    input.value=''
  }
}
let voice, voiceId=null
function showVoice(settings){
  voice=settings
  const mode=voice.conversation_mode
  $('voiceEnabled').checked=mode.enabled;$('voiceRealtime').checked=mode.realtime
  $('voiceBargeIn').checked=mode.barge_in;$('voiceDefault').value=mode.default_voice||''
  $('voiceModels').replaceChildren()
  for(const m of voice.models){
    const row=add($('voiceModels'),'div',''), info=add(row,'div',''), name=add(info,'div','')
    row.className=name.className='row';info.className='identity'
    add(name,'b',m.label)
    if(m.id===voice.default_model)add(name,'span','Default').className='badge plus'
    else add(row,'button','Set default').onclick=()=>saveVoice({default_model:m.id})
    add(info,'small',[m.provider,m.model,m.family,m.speed,m.voice&&'Voice '+m.voice,m.realtime&&'Realtime'].filter(Boolean).join(' · '))
    add(row,'button','Edit').onclick=()=>openVoice(m)
    const remove=add(row,'button','Remove')
    remove.disabled=voice.models.length===1
    remove.onclick=()=>{
      if(!confirm('Remove '+m.label+'?'))return
      const models=voice.models.filter(x=>x!==m)
      return saveVoice({models,default_model:m.id===voice.default_model?models[0].id:voice.default_model})
    }
  }
}
async function saveVoice(update){
  showVoice(await api('voice-models',update,'PUT'))
  // Save settings sends the whole config, so its copy must include this change.
  if($('advanced').open)cfg=JSON.parse($('json').value)
  const {resolved,...saved}=voice
  cfg.voice_models=saved
  $('json').value=JSON.stringify(cfg,null,2)
  $('voiceStatus').textContent='Voice settings saved.'
}
function openVoice(m){
  voiceId=m?.id??null
  $('voiceTitle').textContent=m?'Edit Voice Model':'Add Voice Model'
  $('voiceId').value=m?.id||'';$('voiceId').disabled=!!m
  for(const [id,key] of [['voiceLabel','label'],['voiceProvider','provider'],['voiceModel','model'],['voiceFamily','family'],['voiceSpeed','speed'],['voiceName','voice']])
    $(id).value=m?.[key]||''
  $('voiceModelRealtime').checked=m?.realtime??true
  $('voiceForm').querySelector('.minus').textContent=''
  $('voiceDialog').showModal()
}
$('newVoice').onclick=()=>openVoice()
$('voiceForm').onsubmit=async e=>{
  e.preventDefault()
  const entry={id:$('voiceId').value,label:$('voiceLabel').value.trim()||$('voiceId').value,provider:$('voiceProvider').value,
    model:$('voiceModel').value,family:$('voiceFamily').value.trim()||null,speed:$('voiceSpeed').value||null,
    voice:$('voiceName').value.trim()||null,realtime:$('voiceModelRealtime').checked}
  if(!voiceId&&voice.models.some(m=>m.id===entry.id))throw Error('That ID is taken.')
  await saveVoice({models:voiceId?voice.models.map(m=>m.id===voiceId?entry:m):[...voice.models,entry]})
  $('voiceDialog').close()
}
$('voiceEnabled').onchange=$('voiceRealtime').onchange=$('voiceBargeIn').onchange=$('voiceDefault').onchange=()=>
  saveVoice({conversation_mode:{enabled:$('voiceEnabled').checked,realtime:$('voiceRealtime').checked,
    barge_in:$('voiceBargeIn').checked,default_voice:$('voiceDefault').value.trim()||null}})
const mfaNames={totp:'Authenticator app',security_key:'Security key',passkey:'Passkey'}
let projectList=[], users=[], roles, mfaPolicy, me='', editingUser=null
const userTitle=u=>u.display_name||u.username||u.email
function checkboxes(id,names,chosen){
  $(id).replaceChildren()
  for(const [value,text] of Object.entries(names)){
    const label=add($(id),'label',''), box=add(label,'input','')
    box.type='checkbox';box.value=value;box.checked=chosen.includes(value)
    label.append(' '+text)
  }
}
const chosen=id=>Array.from($(id).querySelectorAll(':checked'),box=>box.value)
async function loadAccess(message=''){
  roles??=await api('rbac/roles')
  const {policy,status}=await api('mfa/policy')
  mfaPolicy=policy;me=status.user_id
  users=(await api('users')).users
  $('mfaMode').value=policy.mode
  $('mfaRolesRow').hidden=policy.mode!=='required_for_roles'
  checkboxes('mfaRoles',Object.fromEntries(Object.keys(roles.core).map(r=>[r,r])),policy.required_roles)
  checkboxes('mfaAllowed',mfaNames,policy.allowed_methods)
  checkboxes('mfaRequired',mfaNames,policy.required_methods)
  $('policySaved').textContent=''
  $('userStatus').textContent=message
  $('users').replaceChildren()
  for(const u of users)userRow(u)
}
function userRow(u){
  const row=add($('users'),'div',''), info=add(row,'div',''), name=add(info,'div','')
  row.className=name.className='row';info.className='identity'
  add(name,'b',userTitle(u))
  add(name,'span',u.core_role).className='badge'
  if(!u.active)add(name,'span','Inactive').className='badge minus'
  const scope=['owner','admin'].includes(u.core_role)?'All projects':
    Object.entries(u.projects).map(([id,role])=>id+' ('+role+')').join(', ')||'No projects'
  add(info,'small',[u.email,'Vibe · '+u.vibe_role,scope].filter(Boolean).join(' · '))
  const required=mfaPolicy.mode==='required'||mfaPolicy.mode==='required_for_roles'&&mfaPolicy.required_roles.includes(u.core_role)
  add(info,'small',['2FA · '+(u.mfa_methods.map(m=>m.label).join(', ')||'No methods'),required&&'Required'].filter(Boolean).join(' · '))
  add(row,'button','Edit').onclick=()=>openUser(u)
  add(row,'button','2FA').onclick=()=>openMethods(u.id)
  if(u.id==='owner')return
  const path='users/'+u.id
  add(row,'button',u.has_token?'Rotate token':'Issue token').onclick=async()=>{
    if(u.has_token&&!confirm('Rotate the API token? The current one stops working immediately.'))return
    const {token}=await api(path+'/token',{})
    await loadAccess('Copy now. Shown only once. '+token)
  }
  if(u.has_token)add(row,'button','Revoke token').onclick=async()=>{
    if(confirm('Revoke the API token of '+userTitle(u)+'?')){await api(path+'/token',{revoke:true});await loadAccess('Token revoked.')}
  }
  add(row,'button','Remove').onclick=async()=>{
    if(confirm('Remove '+userTitle(u)+'?')){await api(path,undefined,'DELETE');await loadAccess('User removed.')}
  }
}
function openUser(u=null){
  editingUser=u
  $('userTitle').textContent=u?'Edit User':'Add User'
  $('userEmail').value=u?.email||'';$('userName').value=u?.username||'';$('userDisplay').value=u?.display_name||''
  $('userCore').replaceChildren(...Object.keys(roles.core).map(r=>new Option(r,r)))
  $('userVibe').replaceChildren(...Object.keys(roles.vibe).map(r=>new Option(r,r)))
  $('userCore').value=u?.core_role||'member';$('userVibe').value=u?.vibe_role||'none'
  $('userActive').checked=u?.active??true
  // The sign-in owner always keeps full access. Its username is set under Auth & Security.
  $('userName').disabled=$('userCore').disabled=$('userVibe').disabled=$('userActive').disabled=u?.id==='owner'
  $('userProjects').replaceChildren()
  for(const p of projectList){
    const select=add(add($('userProjects'),'label',p.name),'select','')
    select.dataset.project=p.id
    select.append(new Option('No access',''),...Object.keys(roles.project).map(r=>new Option(r,r)))
    select.value=u?.projects[p.id]||''
  }
  $('userForm').querySelector('.minus').textContent=''
  $('userDialog').showModal()
}
$('newUser').onclick=()=>openUser()
$('userForm').onsubmit=async e=>{
  e.preventDefault()
  const projects=Object.fromEntries(Array.from($('userProjects').querySelectorAll('select'),s=>[s.dataset.project,s.value]).filter(([,role])=>role))
  const data={email:$('userEmail').value.trim()||null,display_name:$('userDisplay').value.trim()||null,projects}
  if(editingUser?.id!=='owner')Object.assign(data,{username:$('userName').value.trim()||null,
    core_role:$('userCore').value,vibe_role:$('userVibe').value,active:$('userActive').checked})
  if(data.username===null&&!data.email)throw Error('Enter an email or a username.')
  await api(editingUser?'users/'+editingUser.id:'users',data,editingUser?'PUT':'POST')
  $('userDialog').close()
  await loadAccess('User saved.')
}
$('mfaMode').onchange=()=>$('mfaRolesRow').hidden=$('mfaMode').value!=='required_for_roles'
$('mfaPolicy').onsubmit=async e=>{
  e.preventDefault()
  await api('mfa/policy',{mode:$('mfaMode').value,required_roles:chosen('mfaRoles'),
    allowed_methods:chosen('mfaAllowed'),required_methods:chosen('mfaRequired')},'PUT')
  await loadAccess()
  $('policySaved').textContent='Saved'
}
async function openMethods(id){
  const path='users/'+id+'/mfa', {methods,status}=await api(path)
  const reload=async()=>{await loadAccess();await openMethods(id)}
  $('methodsTitle').textContent='2FA methods · '+userTitle(users.find(u=>u.id===id))
  $('methodsHint').textContent=[status.required?'Required by the policy':'Optional',status.verified&&'This session is verified'].filter(Boolean).join(' · ')
  $('methods').querySelector('.minus').textContent=''
  $('methodList').replaceChildren()
  for(const m of methods){
    const row=add($('methodList'),'div',''), info=add(row,'div','')
    row.className='row';info.className='identity'
    add(info,'b',m.label)
    add(info,'small',mfaNames[m.type]+' · '+(m.last_used_at?'Last used '+new Date(m.last_used_at).toLocaleString():'Not used yet'))
    add(row,'button','Rename').onclick=async()=>{
      const label=prompt('Name',m.label)?.trim()
      if(label){await api(path+'/'+m.id,{label},'PATCH');await reload()}
    }
    add(row,'button','Remove').onclick=async()=>{
      if(!confirm('Remove '+m.label+'?'))return
      try{await api(path+'/'+m.id,undefined,'DELETE')}
      catch(error){
        if(error.status!==409)throw error
        if(!confirm(error.message+'. Remove it anyway?'))return
        await api(path+'/'+m.id,{override:true},'DELETE')
      }
      await reload()
    }
  }
  if(!methods.length)add($('methodList'),'p','No methods yet.')
  $('addMethod').onclick=async()=>{await openMfa({user:id,methods,enroll:mfaPolicy.allowed_methods});await reload()}
  $('verifyMethod').hidden=id!==me||!methods.length||status.verified
  $('verifyMethod').onclick=async()=>{await openMfa({user:id,methods});await reload()}
  if(!$('methods').open)$('methods').showModal()
}
// The MFA dialog adds a method when task.enroll lists the types to offer, and otherwise verifies one.
let mfaTask=null, unlocking=null
function openMfa(task){
  mfaTask=task
  $('mfaForm').reset()
  $('mfaError').textContent=''
  $('mfaTitle').textContent=task.enroll?'Add a 2FA method':'Verify it is you'
  $('mfaHint').textContent=task.locked?'Two-factor authentication is required to continue.':''
  $('mfaNew').hidden=!task.enroll
  $('mfaType').replaceChildren(...(task.enroll||[]).map(type=>new Option(mfaNames[type],type)))
  $('mfaKey').hidden=!!task.enroll||task.methods.every(m=>m.type==='totp')
  $('mfaCancel').textContent=task.locked?'Sign out':'Cancel'
  $('mfaDialog').showModal()
  showSetup(null)
  return new Promise(done=>task.done=done)
}
function showSetup(setup){
  mfaTask.setup=setup
  const code=!!setup||!mfaTask.enroll&&mfaTask.methods.some(m=>m.type==='totp')
  $('mfaSetup').hidden=!setup
  $('mfaSecret').textContent=setup?.secret||''
  $('mfaUri').href=setup?.otpauth_uri||''
  $('mfaCode').value=''
  $('mfaCodeLabel').hidden=$('mfaCode').disabled=!code
  $('mfaSubmit').hidden=!code&&!mfaTask.enroll
  $('mfaSubmit').textContent=code?'Verify':'Continue'
  if(code)$('mfaCode').focus()
}
$('mfaType').onchange=()=>showSetup(null)
const fromBase64=text=>Uint8Array.from(atob(text.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))
const toBase64=data=>btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
async function useKey(options,create){
  if(!navigator.credentials)throw Error('Security keys and passkeys need HTTPS or localhost.')
  const known=create?'excludeCredentials':'allowCredentials'
  const publicKey={...options,challenge:fromBase64(options.challenge),[known]:options[known].map(c=>({...c,id:fromBase64(c.id)}))}
  if(create)publicKey.user={...options.user,id:fromBase64(options.user.id)}
  let credential
  try{credential=await navigator.credentials[create?'create':'get']({publicKey})}
  catch(error){throw Error('The browser did not use a security key or passkey ('+error.name+').')}
  const {response}=credential, data={}
  for(const key of ['clientDataJSON','attestationObject','authenticatorData','signature'])if(response[key])data[key]=toBase64(response[key])
  if(create)data.transports=response.getTransports?.()||[]
  return {id:credential.id,response:data}
}
async function submitMfa(key){
  const task=mfaTask, enroll=!!task.enroll, path='users/'+task.user+'/mfa'
  $('mfaError').textContent=''
  $('mfaSubmit').disabled=$('mfaKey').disabled=true
  try{
    let proof={challenge_id:task.setup?.challenge_id,code:$('mfaCode').value}
    if(key||enroll&&!task.setup){
      const challenge=await api(path+'/challenge',enroll?{purpose:'enroll',type:$('mfaType').value}:{purpose:'verify'})
      if(challenge.secret)return showSetup(challenge)
      proof={challenge_id:challenge.challenge_id,credential:await useKey(challenge.options,enroll)}
    }
    if(enroll)proof.label=$('mfaName').value.trim()
    await api(enroll?path:path+'/verify',proof)
    mfaTask=null
    $('mfaDialog').close()
    task.done()
  }catch(error){$('mfaError').textContent=error.message}
  finally{$('mfaSubmit').disabled=$('mfaKey').disabled=false}
}
$('mfaForm').onsubmit=e=>{e.preventDefault();return submitMfa(false)}
$('mfaKey').onclick=()=>submitMfa(true)
$('mfaCancel').onclick=()=>mfaTask.locked?$('logout').onclick():$('mfaDialog').close()
$('mfaDialog').onclose=()=>{
  $('mfaSecret').textContent=$('mfaCode').value=''
  if(mfaTask?.locked)$('mfaDialog').showModal()
}
// Requests refused for lack of MFA share one prompt, then try again.
function unlock({user_id}){
  return unlocking??=(async()=>{
    try{
      const {methods,status}=await api('users/'+user_id+'/mfa')
      // Someone who has only methods the policy no longer accepts verifies with one before adding another.
      const enroll=status.enrollment_required&&(status.verified||!methods.length)&&status.accepted_methods
      if(!status.permitted)await openMfa({user:user_id,methods,enroll,locked:true})
    }finally{unlocking=null}
  })()
}
async function settings(){
  Promise.all([refreshRemote(),coreEntries(),opStatus()]).catch(remoteError)
  licensePanel()
  mailSettings().catch(e=>$('mailResult').textContent=e.message)
  contextAction(null,true)
  updatePanel()
  const {projects}=await api('projects')
  current=projects.find(p=>p.id===project)
  $('projectIds').replaceChildren(...projects.map(p=>new Option(p.name,p.id)),new Option('All projects','*'))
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
  $('autoPick').checked=!!cfg.router?.auto_model_selection
  showPresets()
  $('included').checked=cliProviders().every(p=>p.included_only!==false)
  projectList=projects
  showVoice(await api('voice-models'))
  await loadAccess()
  catalog=(await api('connections/catalog')).catalog
  const categories=[...new Set(catalog.map(s=>s.category))]
  $('category').replaceChildren(new Option('All categories',''),...categories.map(c=>new Option(c,c)))
  $('service').replaceChildren()
  for(const name of categories){
    const group=add($('service'),'optgroup','');group.label=name
    for(const s of catalog.filter(s=>s.category===name))group.append(new Option(s.display_name,s.provider))
  }
  await reloadConnections()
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
  await api('config',cfg,'PUT');await loadPicks();settings()
}
function sourceControl(){
  const results=$('vResults'), detail=$('vDetail')
  let saved={}
  const product=()=>$('vProduct').value
  const target=()=>{
    const repo=$('vRepo').value.trim(), provider=$('vProvider').value
    if(repo)return {repo,provider}
    const binding=saved[product()]
    if(!binding||provider&&provider!==binding.provider)throw Error('Enter a repository or select a matching binding.')
    return binding
  }
  const read=(path,t)=>api('vcs/'+path+'?'+new URLSearchParams(t))
  const write=(path,t)=>api('vcs/'+path,t)
  function action(button,fn){
    button.onclick=async()=>{
      button.disabled=true
      detail.textContent='Loading…'
      try{
        const result=await fn()
        detail.textContent=result===undefined?'':JSON.stringify(result,null,2)
      }catch(e){detail.textContent=e.message}
      finally{button.disabled=false}
    }
  }
  function reset(){
    results.replaceChildren()
    detail.textContent=''
  }
  function bound(bindings){
    saved=bindings
    const b=bindings[product()]
    $('vBound').textContent=b?'Saved for '+product()+' · '+b.provider+' / '+b.repo+' (clear the repository field to use it)':'No binding saved for '+product()
  }
  $('vProduct').onchange=()=>{
    $('vRepo').value=$('vProvider').value=''
    reset()
    bound(saved)
  }
  $('vRepo').oninput=$('vProvider').onchange=reset
  action($('vBind'),async()=>{
    if(!$('vRepo').value.trim())throw Error('Enter a repository first.')
    reset()
    bound(await write('bindings',{...target(),product:product()}))
  })
  action($('vClear'),async()=>{
    reset()
    bound(await api('vcs/bindings',{product:product()},'DELETE'))
  })
  action($('vCreate'),()=>{
    const t=target(), title=prompt('PR title')
    if(!title)return
    const head=prompt('Source branch')
    if(!head)return
    const base=prompt('Target branch','main')
    if(base)return write('prs',{...t,title,head,base})
  })
  action($('vTrigger'),()=>{
    const t=target(), workflow=prompt('Workflow file or custom pipeline (blank for default Bitbucket pipeline)')
    if(workflow===null)return
    const ref=prompt('Branch','main')
    if(ref)return write('actions/trigger',{...t,workflow,ref})
  })
  async function list(pr){
    reset()
    const t=target(), path=pr?'prs':'actions', items=await read(path,t)
    if(JSON.stringify(t)!==JSON.stringify(target()))return
    if(!items.length)add(results,'p','No results')
    for(const item of items){
      const id=pr?(item.number??item.pullNumber??item.id):(item.uuid??item.id)
      const route=path+'/'+encodeURIComponent(id)
      const row=add(results,'div','')
      row.className='row'
      const button=(name,fn)=>action(add(row,'button',name),fn)
      add(row,'strong','#'+id+' '+(item.title||item.name||item.target?.ref_name||'')+' '+(item.status||item.state?.name||item.state||''))
      if(!pr){
        const steps=add(row,'div','')
        button('Steps',async()=>{
          steps.replaceChildren()
          const list=await read(route+'/steps',t)
          for(const step of list){
            if(!step.uuid||step.state?.name!=='PENDING')continue
            const start=add(steps,'button','Resume '+(step.name||step.uuid))
            action(start,()=>confirm('Resume this pipeline step?')?
              write(route+'/steps/'+encodeURIComponent(step.uuid)+'/trigger',t):undefined)
          }
          return list
        })
        button('Cancel run',()=>confirm('Cancel run '+id+'?')?write(route+'/cancel',t):undefined)
        continue
      }
      button('Details',()=>read(route,t))
      button('Reviews',()=>read(route+'/reviews',t))
      button('Comments',()=>read(route+'/comments',t))
      button('Comment',()=>{
        const body=prompt('Comment')
        if(body)return write(route+'/comments',{...t,body})
      })
      for(const event of ['APPROVE','REQUEST_CHANGES']){
        button(event==='APPROVE'?'Approve':'Request changes',()=>{
          const body=prompt('Review message (Bitbucket records the decision only)')
          if(body!==null)return write(route+'/reviews',{...t,event,body})
        })
      }
      button('Merge status',()=>read(route+'/merge-status',t))
      const select=add(row,'select','')
      select.setAttribute('aria-label','Merge method')
      for(const method of ['merge','squash','rebase'])add(select,'option',method)
      button('Merge…',()=>{
        if(confirm('Apply '+select.value+' to #'+id+' in '+(t.repo||t.product)+'? Origin may merge parent PRs in the stack.'))
          return write(route+'/merge',{...t,method:select.value,sha:item.head?.sha||item.version?.headSha})
      })
    }
  }
  action($('vPrs'),()=>list(true))
  action($('vRuns'),()=>list(false))
  api('vcs/bindings').then(bound).catch(e=>detail.textContent=e.message)
}
sourceControl()
const accountKey='githubAccount:'+project
const githubSelection=()=>localStorage[accountKey]?{account_id:localStorage[accountKey]}:{}
let repoRequest=0
async function loadRepos(){
  const request=++repoRequest
  $('prs').replaceChildren()
  $('repoStatus').textContent=''
  $('repo').replaceChildren(new Option('Current checkout',''))
  if(current.repos.length)$('repo').replaceChildren(...current.repos.map(r=>new Option(r,r)))
  else if(!$('githubAccount').disabled){
    $('repoStatus').textContent='Loading repositories…'
    try{
      const repos=await api('github/repos?'+new URLSearchParams(githubSelection()))
      if(request!==repoRequest)return
      for(const r of repos)$('repo').add(new Option(r.full_name,r.full_name))
      $('repoStatus').textContent=''
    }catch{
      if(request===repoRequest)$('repoStatus').textContent='Could not list repositories. Check GitHub access.'
      return
    }
  }
  $('repo').value=repo
  if($('repo').selectedIndex<0){
    repo=localStorage[repoKey]=current.primary_repo||''
    $('repo').value=repo
    showRepo()
  }
}
$('githubAccount').onchange=()=>{
  localStorage[accountKey]=$('githubAccount').value
  loadRepos()
}
showRepo()
$('repo').onchange=()=>{repo=localStorage[repoKey]=$('repo').value;showRepo();$('prs').replaceChildren()}
$('pulls').onclick=async()=>{
  if(!repo)throw Error('Choose a repository in Settings')
  $('prs').replaceChildren()
  const target={repo,...githubSelection()}, request=repoRequest
  const pulls=await api('github/pulls?'+new URLSearchParams(target))
  if(request!==repoRequest||repo!==target.repo)return
  for(const p of pulls){
    const a=add($('prs'),'p','');add(a,'a',p.title+' · '+p.head.sha.slice(0,8)+' ').href=p.html_url
    add(a,'button','Merge #'+p.number).onclick=async()=>{if(confirm('Merge '+p.title+'?')){await api('github/pulls/merge',{...target,number:p.number,sha:p.head.sha});a.remove()}}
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
""".replace("__PRESETS__", presets.ui_json())
