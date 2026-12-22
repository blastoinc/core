"""Local dashboard. Only expose it to trusted clients."""

import json
import os
import re
import time
from collections import Counter
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import __version__, human
from .events import recent
from .fleet import Conflict, Denied, Fleet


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

        def send(self, body, mime="application/json", code=200):
            data = (body if isinstance(body, str) else json.dumps(body)).encode()
            self.send_response(code)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def route(self, data=None):
            path = self.path.split("?")[0]
            if path == "/":
                self.send(HTML, "text/html")
                return True
            try:
                result = fleet.handle(
                    self.command,
                    self.path,
                    data or {},
                    self.headers.get("Authorization", ""),
                    os.getenv("FOREMAN_PUBLIC_URL", "https://localhost"),
                )
                if path == "/api/state" and result:
                    local = snapshot(runner)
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
                else:
                    return self.send_error(404)
                self.send({"ok": True})
            except (TypeError, ValueError) as exc:
                self.send({"error": str(exc)}, code=400)

        do_PUT = do_POST

    return ThreadingHTTPServer((host, port), Handler)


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
dialog{width:min(540px,94vw)}dialog::backdrop{background:#14110d88}progress{accent-color:var(--accent);width:100%}
#menu,[hidden]{display:none!important}#error{padding:0 3vw}#quick{border-left:4px solid var(--accent)}#quick button{float:right}
@media(max-width:850px){.layout{display:block}#menu{display:block!important}nav{display:none;position:fixed;top:68px;left:10px;z-index:2;box-shadow:0 20px 60px #0003}nav.open{display:block}}
@media(max-width:620px){main{display:block}aside{max-height:240px;overflow:auto}header{gap:5px}strong{font-size:16px}button{padding:8px}#version{display:none}}
</style>
<header><button id="menu" aria-label="Menu">☰</button><strong>Agent Foreman</strong><small id="version"></small><button id="theme">Light / Dark</button><button class="primary" id="toggle">Start</button></header>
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
<article><h2 id="title">Select a job</h2><div id="thinking" hidden>● Thinking...</div><pre id="promptText"></pre>
<form hidden><p id="question"></p><div id="options"></div><input required placeholder="Your answer"><button>Answer</button></form>
<h3>Live activity</h3><div id="activity"></div><div id="artifact"></div></article></main></section>
<section hidden id="review"><article><button id="pulls">Inspect pull requests</button><div id="prs"></div></article></section>
<section hidden id="usage"><h2>AI Usage &amp; Load</h2><div id="metrics"></div></section>
<section hidden id="machines"><article class="row"><strong>Worker Fleet</strong><button class="primary" id="join">Add Machine</button></article><div id="nodes"></div></section>
<section hidden id="settings">
<article><h2>GitHub</h2><p id="connection"></p><div class="row"><button id="oauth" hidden>Connect with GitHub</button>
<input id="pat" type="password" autocomplete="off" placeholder="Personal access token"><button id="connect">Connect</button><button id="disconnect">Disconnect</button>
<select id="repo"><option value="">Current checkout</option></select></div></article>
<article><h2>Global AI Config</h2><div class="row">
<label>Routing <select id="policy"><option value="round_robin">Take turns</option><option value="least_busy">Least busy</option><option value="weighted">Weighted</option></select></label>
<label>Parallel jobs <input type="number" id="cap" min="1" max="1024"></label>
<label>Prefer <select id="preferred"></select></label>
<label><input type="checkbox" id="included"> Subscription CLI only</label>
<label><input type="checkbox" id="paid"> Allow paid fallback</label></div>
<p>Add provider preset</p><div class="row" id="presets"></div>
<details id="advanced"><summary>Advanced JSON</summary><textarea id="json" rows="16"></textarea></details>
<p><button class="primary" id="save">Save settings</button> <small id="saved"></small></p></article></section>
</div></div>
<dialog id="modal"><h2>Add Machine</h2>Install agent-foreman, open your repository and sign in with <pre>codex login</pre>or<pre>claude auth login</pre>
Run this once-only secret command in that checkout. Keep it private.<pre id="command"></pre><button id="copy">Copy command</button> <button id="close">Done</button></dialog>
<script>
const $=id=>document.getElementById(id), form=document.querySelector('form'), input=form.querySelector('input')
let lastRefresh=0, lastJob=''
let token=sessionStorage.foreman||'', selected='', page=0, paused=false, asked='', cfg, repo=localStorage.repo||''
const labels={running:'Working',waiting:'Queued',needs_human:'Waiting for You',review:'Ready for Review',completed:'Ready for Review',blocked:'Blocked'}
function add(parent,tag,text){const el=document.createElement(tag);el.textContent=text;parent.append(el);return el}
function theme(dark){document.documentElement.classList.toggle('dark',dark);$('theme').textContent=dark?'☀ Light':'☾ Dark'}
theme(localStorage.theme?localStorage.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches)
$('theme').onclick=()=>{theme(!document.documentElement.classList.contains('dark'));localStorage.theme=document.documentElement.className||'light'}
$('quick').hidden=!!localStorage.dismiss
$('dismiss').onclick=()=>{localStorage.dismiss='1';$('quick').hidden=true}
$('menu').onclick=()=>$('nav').classList.toggle('open')
async function api(path,data,method=data?'POST':'GET'){
  const url=new URL('/api/'+path,location.origin)
  const project=new URLSearchParams(location.search).get('project')
  if(project)url.searchParams.set('project',project)
  const headers={'Content-Type':'application/json'}
  if(token)headers.Authorization='Bearer '+token
  const r=await fetch(url,{headers,method,body:JSON.stringify(data)})
  if(r.status===401){
    token=prompt('Enter the Foreman admin API token')||''
    sessionStorage.foreman=token
    if(token)return api(path,data,method)
  }
  if(!r.ok)throw Error('Request failed ('+r.status+'). Check your settings and credentials.')
  $('error').textContent=''
  return path==='events'?r.body:r.json()
}
Array.from($('nav').children).forEach((b,i)=>b.onclick=async()=>{
  page=i;selected='';$('nav').classList.remove('open')
  for(const x of $('nav').children)x.classList.toggle('selected',x===b)
  for(const [key,on] of Object.entries({submit:i===0,work:i<3,review:i===2,usage:i===3,machines:i===4,settings:i===5}))$(key).hidden=!on
  $('listTitle').textContent=['Workers','Needs Your Input','Ready for Review'][i]||''
  if(i===5)await settings()
  await refresh()
})
async function inspect(id){
  selected=id
  if(!id){
    lastJob=""
    $('title').textContent='No jobs here yet'
    for(const key of ['activity','artifact','promptText'])$(key).replaceChildren()
    form.hidden=$('thinking').hidden=true
    return
  }
  const j=await api('jobs/'+id)
  if(selected!==id)return
  const serialized=JSON.stringify(j)
  if(serialized===lastJob)return
  lastJob=serialized
  $('title').textContent=id+' · '+(labels[j.status]||j.status)
  $('thinking').hidden=j.status!=='running'
  $('promptText').textContent=j.prompt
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
      add(a,'p',[n.hostname,n.version,...n.labels||[],...n.providers||[]].join(' · '))
      add(a,'p',n.active_leases.length+'/'+n.max_concurrency+' active · '+n.active_leases.map(l=>l.task_id).join(', '))
      if(!n.revoked)add(a,'button','Revoke').onclick=async()=>{if(confirm('Release jobs and revoke this machine?')){await api('nodes/'+n.node_id+'/revoke',{});refresh()}}
    }
  }
  if(page===3){
    $('metrics').replaceChildren()
    for(const [name,m] of Object.entries(s.provider_metrics)){
      const a=add($('metrics'),'article','')
      const cost={included:'Included',free:'Free',paid:'Paid'}[m.cost]||'Included'
      add(a,'strong',name+' · '+cost+' · '+(m.active_jobs||0)+'/'+(m.max_concurrency||1))
      const bar=add(a,'progress','');bar.max=m.max_concurrency||1;bar.value=m.active_jobs||0
      add(a,'p',['completed','failed','fallbacks','rate_limits'].map(k=>k.replace('_',' ')+' '+(m[k]||0)).join(' · '))
      add(a,'small',(m.policy||'')+' · weight '+(m.weight||1)+' · avg '+(m.avg_duration_s||0)+'s · cooldown '+Math.ceil(m.cooldown_remaining_s||0)+'s · quota '+(m.quota_remaining_pct==null?'unknown':m.quota_remaining_pct+'%')+' '+(m.quota_reset_at||''))
    }
  }
  if(page>2)return
  const jobs=s.jobs.filter(j=>!page||(page===1?j.status==='needs_human':['completed','review'].includes(j.status)))
  $('jobs').replaceChildren()
  if(!jobs.some(j=>j.task_id===selected))selected=jobs[0]?.task_id||''
  for(const j of jobs){
    const b=add($('jobs'),'button',j.task_id)
    if(j.task_id===selected)b.className='selected'
    add(b,'div',j.node_id||j.provider||j.stream)
    const badge=add(b,'span',labels[j.status]||j.status);badge.className='badge';badge.dataset.status=j.status
    b.onclick=()=>inspect(j.task_id)
  }
  await inspect(selected)
}
$('toggle').onclick=async()=>{await api('control',{action:paused?'resume':'pause'});refresh()}
form.onsubmit=async e=>{e.preventDefault();await api('jobs/'+selected+'/answer',{answer:input.value});asked='';refresh()}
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
async function settings(){
  const doc=await api('config');cfg=doc.config
  $('json').value=JSON.stringify(cfg,null,2);$('advanced').open=false
  $('policy').value=cfg.policy||'round_robin';$('cap').value=cfg.max_jobs||4
  $('saved').textContent='Version '+doc.config_version
  $('preferred').replaceChildren(new Option('All providers',''))
  for(const name in cfg.providers)$('preferred').add(new Option(name,name))
  $('preferred').value=cfg.default_providers?.length===1?cfg.default_providers[0]:''
  $('paid').checked=!!cfg.allow_paid_fallback
  $('included').checked=cliProviders().every(p=>p.included_only!==false)
  const g=await api('github/status')
  $('connection').textContent=g.connected?g.login+' · '+g.token_masked:'Disconnected'
  $('oauth').hidden=!g.oauth_configured
  $('repo').replaceChildren(new Option('Current checkout',''))
  if(g.connected)for(const r of await api('github/repos'))$('repo').add(new Option(r.full_name,r.full_name))
  $('repo').value=repo
}
$('save').onclick=async()=>{
  if($('advanced').open)cfg=JSON.parse($('json').value)
  else{
    cfg.allow_paid_fallback=$('paid').checked
    cfg.max_jobs=Number($('cap').value);cfg.policy=$('policy').value
    if($('preferred').value)cfg.default_providers=[$('preferred').value];else if(cfg.default_providers?.length===1)delete cfg.default_providers
    if($('included').checked!==cliProviders().every(p=>p.included_only!==false))for(const p of cliProviders())p.included_only=$('included').checked
  }
  await api('config',cfg,'PUT');settings()
}
$('connect').onclick=async()=>{const token=$('pat').value;$('pat').value='';await api('github/connect',{token});settings()}
$('disconnect').onclick=async()=>{await api('github/disconnect',{});repo=localStorage.repo='';$('target').textContent='Current checkout';settings()}
$('oauth').onclick=async()=>location.assign((await api('github/oauth/start')).url)
$('target').textContent=repo||'Current checkout'
$('repo').onchange=()=>{repo=localStorage.repo=$('repo').value;$('target').textContent=repo||'Current checkout'}
$('pulls').onclick=async()=>{
  if(!repo)throw Error('Choose a repository in Settings')
  $('prs').replaceChildren()
  const targetRepo=repo
  for(const p of await api('github/pulls?repo='+encodeURIComponent(targetRepo))){
    const a=add($('prs'),'p','');add(a,'a',p.title+' · '+p.head.sha.slice(0,8)+' ').href=p.html_url
    add(a,'button','Merge #'+p.number).onclick=async()=>{if(confirm('Merge '+p.title+'?')){await api('github/pulls/merge',{repo:targetRepo,number:p.number,sha:p.head.sha});a.remove()}}
  }
}
window.onunhandledrejection=e=>$('error').textContent=e.reason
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
setInterval(()=>{if(token && Date.now()-lastRefresh>5000)refresh()},5000)
live()
</script></html>
"""
