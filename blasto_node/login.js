// The sign-in and setup page of both runtimes. The Worker imports this file and blasto_node/ui.py reads the template.
// Keep backticks and dollar-brace out of the page.
export default String.raw`<!doctype html><html lang="__LANG__" dir="ltr" data-mode="__MODE__" data-turnstile="__TURNSTILE__" data-module="core" data-blasto-module="core"><head>
__THEME_HEAD__
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>[[blasto_core]]</title>
<link rel="icon" type="image/svg+xml" href="/repo-icons/core.svg">
<link rel="stylesheet" href="/blasto-ui.css?v=2.4.1">
<style>
body{margin:0}
main{font-size:var(--blasto-text-md)}
small,summary{color:var(--muted)}summary{cursor:pointer;min-height:44px;align-content:center}a{color:var(--blasto-accent-text)}code,output{overflow-wrap:anywhere}
label,output,main code{display:block}
input:not([type=checkbox]),textarea,#account select,#security select{display:block;width:100%;margin-top:6px}
input:not([type=checkbox]),select,textarea{min-height:44px;padding:8px 12px;background:var(--card);color:inherit;border:1px solid var(--blasto-line-strong);font-family:inherit;font-size:16px}
input[type=checkbox]{width:18px;height:18px;vertical-align:middle;accent-color:var(--accent)}fieldset{min-width:0;border:1px solid var(--line);border-radius:var(--blasto-radius-md)}
.blasto-signin-card :is(form,section,#options,#github,#access,#security,#qrBox){display:grid;gap:16px;min-width:0}
.blasto-signin-card .btn{width:100%}
.blasto-signin-card :is(p,h2),.blasto-signin-card>.login-error{margin:0}
.blasto-signin-card .blasto-signin-links .btn{width:auto;padding-inline:0}
:is(#options,#security) section{padding-top:16px;border-top:1px solid var(--line)}
p[role=status]:empty{position:absolute}
#message:not(:empty){position:sticky;top:calc(var(--blasto-topbar-h) + 8px);z-index:1;padding:10px 14px;background:var(--blasto-surface-raised);border:1px solid var(--line);border-radius:var(--blasto-radius-md)}
.login-error{display:flex;align-items:flex-start;gap:.75em;margin:1em 0;padding:1em 1.1em;background:var(--blasto-danger-bg);color:var(--blasto-danger-text);border:2px solid var(--blasto-danger-text);border-radius:var(--blasto-radius-md);font-size:1.1rem;font-weight:700;line-height:1.4}
.login-error-icon{flex:0 0 1.7em;width:1.7em;height:1.7em;border-radius:50%;background:var(--blasto-danger-solid);color:var(--blasto-on-danger);display:inline-flex;align-items:center;justify-content:center;font-weight:800}
.login-error strong{font-weight:800}
.cf-turnstile:empty{display:none}
.sheetHead{display:flex;align-items:center;justify-content:space-between}
</style>
</head><body>
<header class="blasto-topbar">
<button type="button" id="menu" class="icon-btn blasto-topbar-menu" aria-label="[[menu]]" aria-controls="navSheet" aria-haspopup="dialog" aria-expanded="false">☰</button>
<div class="blasto-app-switcher"><button type="button" id="appSwitch" class="blasto-app-switcher-btn" data-blasto-app-switcher aria-label="[[switcher_aria_label]]" aria-haspopup="menu" aria-expanded="false"></button></div>
<a class="blasto-topbar-brand" href="/"><img src="/repo-icons/core.svg" alt=""><span class="blasto-topbar-name">[[blasto_core]]</span></a>
<span class="blasto-topbar-spacer"></span>
<div class="blasto-topbar-actions"><select id="language" aria-label="[[language]]"><option value="en" lang="en">English</option><option value="es" lang="es">Español</option></select></div></header>
<div id="navSheet" class="blasto-nav-sheet" aria-label="[[menu]]" hidden>
<div class="sheetHead"><strong>[[menu]]</strong><button type="button" data-blasto-nav-close class="icon-btn" aria-label="[[close]]">✕</button></div>
<div data-blasto-app-list></div></div>
<main class="blasto-signin"><section class="blasto-signin-card" aria-labelledby="title">
<h1 id="title"></h1>
<div id="loginError" class="login-error" role="alert" aria-live="assertive" hidden><span class="login-error-icon" aria-hidden="true">!</span><strong id="loginErrorText"></strong></div>
<p role="status" id="message"></p>
<a hidden href="/#settings" id="back">[[dashboard_settings]]</a>
<form id="account" method="post" action="/auth/login">
<label>[[username]]<input id="username" name="username" autocomplete="username" required pattern=".*\S.*"></label>
<label hidden id="signupAddress">[[recovery_email_optional]]<input type="email" autocomplete="email" id="ownerEmail"></label>
<label hidden id="inviteField">[[signup_code]]<input id="inviteCode" autocomplete="off"></label>
<label hidden id="old">[[current_password]]<input type="password" id="current" autocomplete="current-password"></label>
<label><span id="passwordLabel">[[password]]</span><input id="password" name="password" type="password" required autocomplete="current-password"></label>
<label hidden id="upgrade">[[existing_api_token]]<input type="password" id="setupToken" autocomplete="off"></label>
<div id="options" hidden>
<section><label><input type="checkbox" id="gh"> [[enable_github_sign_in]]</label>
<div id="github" hidden>[[github_oauth_app_callback_url]]<code id="callback"></code>
<label>[[client_id]]<input id="client"></label>
<label>[[client_secret]] <small id="masked"></small><input id="secret" type="password" autocomplete="off"></label>
<label>[[allowed_github_username]]<input id="user"></label></div></section>
<section><label><input type="checkbox" id="cf"> [[enable_cloudflare_access]]</label>
<div id="access" hidden><label>[[team_domain]]<input id="domain" placeholder="[[team_cloudflareaccess_com]]"></label>
<label>[[aud_tag]]<input id="aud"></label><label>[[allowed_email]]<input type="email" id="email"></label></div></section>
</div>
<div class="cf-turnstile" data-action="login"></div>
<button class="btn btn-primary" id="submit" type="submit"></button></form>
<a hidden class="btn btn-secondary" id="ssoSign">[[sso_sign]]</a>
<a hidden class="btn btn-secondary" id="signin" href="/auth/github/login">[[sign_in_with_github]]</a>
<div id="qrBox" hidden>
<p id="qrHint"></p>
<div id="qrImage"></div>
<p id="qrCountdown" role="status"></p>
<button type="button" class="btn btn-secondary" id="qrRefresh">[[qr_refresh]]</button>
</div>
<button type="button" class="btn btn-secondary" hidden id="qrSignIn">[[qr_sign_in]]</button>
<button type="button" class="btn btn-secondary" hidden id="qrLink">[[qr_link_device]]</button>
<div hidden id="needInvite" class="blasto-signin-links"><a href="https://blasto.dev/#waitlist">[[signup_link]]</a></div>
<div id="authLinks" class="blasto-signin-links"><button type="button" class="btn btn-ghost" id="forgotToggle">[[forgot_password]]</button>
<button type="button" class="btn btn-ghost" id="verifyToggle">[[verify_email]]</button></div>
<section id="resetRequest" hidden>
<label>[[email]]<input id="recoveryEmail" type="email" autocomplete="email"></label>
<div class="cf-turnstile" data-action="recovery"></div>
<button type="button" class="btn btn-primary" id="forgot">[[send_reset_code]]</button>
<p role="status" id="resetRequestStatus"></p>
<div class="blasto-signin-links"><button type="button" class="btn btn-ghost" id="haveResetCode">[[already_have_a_code]]</button>
<button type="button" class="btn btn-ghost" id="resetRequestBack">[[back_to_sign_in]]</button></div></section>
<section id="resetConfirm" hidden>
<p id="resetSentNote"></p>
<label>[[one_time_code]]<input id="code" autocomplete="one-time-code"></label>
<label>[[new_password_for_reset]]<input id="replacement" type="password" autocomplete="new-password"></label>
<button type="button" class="btn btn-primary" id="resetPassword">[[reset_password]]</button>
<p role="status" id="resetConfirmStatus"></p>
<div class="blasto-signin-links"><button type="button" class="btn btn-ghost" id="resendReset">[[resend_code]]</button>
<button type="button" class="btn btn-ghost" id="resetConfirmBack">[[back_to_sign_in]]</button></div></section>
<section id="verifyEmail" hidden>
<label>[[email]]<input id="verifyEmailAddress" type="email" autocomplete="email"></label>
<div class="cf-turnstile" data-action="recovery"></div>
<button type="button" class="btn btn-secondary" id="verifyRequest">[[send_verification_code]]</button>
<label>[[one_time_code]]<input id="verifyCode" autocomplete="one-time-code"></label>
<button type="button" class="btn btn-primary" id="confirmEmail">[[verify_email]]</button>
<p role="status" id="verifyStatus"></p>
<div class="blasto-signin-links"><button type="button" class="btn btn-ghost" id="verifyBack">[[back_to_sign_in]]</button></div></section>
<div id="security" hidden>
<section><h2>[[sso_title]]</h2>
<button class="btn btn-secondary" hidden id="linkSso">[[sso_link]]</button> <button class="btn btn-secondary" hidden id="logoutSso">[[sso_logout]]</button>
<form id="ssoConfig" hidden>
<label><input type="checkbox" id="sso_broker_enabled"> [[sso_enabled]]</label>
<label>[[client_id]]<input id="client_id"></label>
<label>[[client_secret]]<input type="password" autocomplete="off" id="client_secret"></label>
<label>[[sso_org]]<input id="org_id"></label>
<label>[[sso_instance]]<input id="instance_id"></label>
<fieldset id="ssoProviders"><legend>[[sso_providers]]</legend></fieldset>
<label>[[sso_custom]]<input id="customProviders"></label>
<label>[[sso_domains]]<input id="domains"></label>
<button class="btn btn-secondary">[[sso_save]]</button></form></section><form id="providers" method="post"><button class="btn btn-secondary">[[save_sign_in_options]]</button></form>
</div>
</section></main>
<script src="/blasto-ui.js?v=2.4.1"></script>
<script>
const messages=__MESSAGES__, locale='__LOCALE__'
function t(key,vars={}){
  return (messages[key]??key).replace(/\{\{(\w+)\}\}/g,(_,name)=>vars[name])
}
const language=document.getElementById('language')
language.value=document.documentElement.lang
language.onchange=async()=>{
  const preferred_language=language.value
  language.disabled=true
  try{
    if(!document.documentElement.dataset.mode||document.documentElement.dataset.mode==='settings'){
      const response=await fetch('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preferred_language})})
      if(!response.ok)throw Error(t('invalid_request'))
    }
    document.cookie='blasto_language='+preferred_language+'; Path=/; Max-Age=31536000; SameSite=Lax'
    location.reload()
  }catch{
    language.disabled=false
    language.value=document.documentElement.lang
    showLoginError(t('invalid_request'))
  }
}
const $=id=>document.getElementById(id), mode=document.documentElement.dataset.mode
function showLoginError(text){
  $('message').textContent=''
  $('loginErrorText').textContent=text
  $('loginError').hidden=false
  $('loginError').scrollIntoView({block:'nearest'})
}
function clearLoginError(){
  $('loginError').hidden=true
  $('loginErrorText').textContent=''
}
function loginFailure(err){
  if(err instanceof TypeError)return t('login_unreachable')
  const text=typeof err==='string'?err:err&&err.message
  if(!text||/failed to fetch|networkerror|load failed/i.test(text))return t('login_unreachable')
  return text
}
BlastoUI.initTheme()
const settings=mode==='settings', setup=mode==='setup'||mode==='protected'
BlastoUI.initNavSheet($('navSheet'))
// Signed out, this lists every app for this environment. After sign-in it lists the apps this person can open.
const described=apps=>(apps.length?apps:BlastoUI.getDefaultApps()).map(app=>app.id==='core'?{...app,descriptions:null,description:t('switcher_desc_core')}:app)
const switcher=BlastoUI.initAppSwitcher({currentApp:'core',apps:described([])})
if(settings)fetch('/api/app-switcher',{cache:'no-store'}).then(async response=>{
  if(response.ok)switcher.update({apps:described((await response.json()).switcher.entitled_apps)})
}).catch(()=>{})
$('title').textContent=settings?t('auth_security'):setup?t('set_up_blasto'):t('sign_in')
$('submit').textContent=settings?t('update_username_and_password'):setup?t('create_owner'):t('sign_in')
$('signin').hidden=mode!=='github'
$('upgrade').hidden=!($('setupToken').required=mode==='protected')
$('old').hidden=!($('current').required=settings)
if(settings)$('passwordLabel').textContent=t('new_password')
if(settings||setup)$('password').autocomplete='new-password'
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
const turnstileSite=document.documentElement.dataset.turnstile
const turnstileWidgets=new Map()
function turnstileShown(node){
  for(let el=node;el;el=el.parentElement){
    if(el.hidden)return false
    if(el.tagName==='DETAILS'&&!el.open)return false
  }
  return true
}
function turnstileToken(root){
  return turnstileSite?(root.querySelector('[name="cf-turnstile-response"]')||{}).value||'':''
}
function resetTurnstile(root){
  if(!turnstileSite||!window.turnstile)return
  const node=root.querySelector('.cf-turnstile')
  if(node)try{turnstile.reset(node)}catch{}
}
function withTurnstile(root,data){
  return turnstileSite?{...data,'cf-turnstile-response':turnstileToken(root)}:data
}
function syncTurnstile(){
  if(!turnstileSite||!window.turnstile)return
  for(const node of document.querySelectorAll('.cf-turnstile')){
    const shown=turnstileShown(node), id=turnstileWidgets.get(node)
    if(shown&&id==null){
      try{turnstileWidgets.set(node,turnstile.render(node,{sitekey:turnstileSite,action:node.dataset.action}))}catch{}
    }else if(!shown&&id!=null){
      try{turnstile.remove(id)}catch{}
      turnstileWidgets.delete(node)
      node.replaceChildren()
    }
  }
}
if(turnstileSite){
  if(setup)$('account').querySelector('.cf-turnstile').dataset.action='setup'
  const script=document.createElement('script')
  script.src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
  script.async=true
  script.onload=syncTurnstile
  document.head.append(script)
}
async function request(path,data){
  $('message').textContent=''
  const res=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{})
  if(!res.ok){
    const result=await res.clone().json().catch(()=>({}))
    if(result.code==='TURNSTILE_FAILED')throw Error(t('turnstile_failed'))
    if(result.code==='TURNSTILE_MISCONFIGURED')throw Error(t('turnstile_misconfigured'))
    if(res.status===429)throw Error(t('too_many_attempts'))
    if(path==='/auth/setup'){
      if(result.error==='INVITE_REQUIRED')throw Error(t('signup_required'))
      if(result.error?.startsWith('INVITE_'))throw Error(t('signup_invalid'))
      if(res.status>=500)throw Error(t('signup_unavailable'))
    }
    if(res.status===403&&result.mfa)throw Error(t('verify_with_two_factor_authentication_on'))
    if(res.status>=500)throw Error(t('login_server_error'))
    if(res.status===400&&(path==='/api/auth/reset-password'||path==='/api/auth/verify-email/confirm'))
      throw Error(t('invalid_or_expired_reset_code'))
  }
  if(!res.ok)throw Error(({401:t('check_your_credentials_or_sign'),403:t('check_the_current_password_and'),409:t('settings_changed_reload_the_page')})[res.status]||t('check_the_fields_and_try'))
  return res.json()
}
function action(element,fn,pendingLabel=t('working_label')){
  const form=element.tagName==='FORM'
  element[form?'onsubmit':'onclick']=async e=>{
    e.preventDefault()
    clearLoginError()
    // The banner above the form shows the error, so the inline box stays off the page.
    const {ok,error}=await BlastoUI.runAction(e.submitter||(form?element.querySelector('button'):element),fn,
      {pendingLabel,errorBox:document.createElement('div')})
    if(error){
      showLoginError(loginFailure(error))
      resetTurnstile(form?element:element.closest('section')||document)
    }
    return ok
  }
}
const ssoPath='/api/auth/sso/', configPath='/api/admin/sso/config'
const langParam='ui_locales='+document.documentElement.lang
const ssoStatus=new URLSearchParams(location.search).get('sso')
if(ssoStatus==='denied')showLoginError(t('sso_denied'))
else if(ssoStatus==='login_required')showLoginError(t('sso_login_required'))
else if(ssoStatus==='error')showLoginError(t('sso_error'))
if(new URLSearchParams(location.search).get('oauth')==='error')showLoginError(t('oauth_login_failed'))
if(!settings&&!setup)request(ssoPath+'providers').then(c=>{
  if(!c.sso_broker_enabled)return
  ssoReady=true
  $('ssoSign').hidden=authView!=='signin'
  $('ssoSign').href=ssoPath+'start?'+langParam
  if(ssoStatus==='silent')location.replace($('ssoSign').href+'&prompt=none')
}).catch(()=>{})
if(settings){
  const fields=['client_id','instance_id','org_id']
  const names=Object.keys(messages).filter(k=>k.startsWith('sso_provider_')).map(k=>k.slice('sso_provider_'.length))
  const split=id=>$(id).value.split(',').map(v=>v.trim().toLowerCase()).filter(Boolean)
  const buttons=enabled=>{$('linkSso').hidden=$('logoutSso').hidden=!enabled}
  request(configPath).then(c=>{
    buttons(c.sso_broker_enabled)
    for(const key of fields)$(key).value=c[key]
    $('sso_broker_enabled').checked=c.sso_broker_enabled
    for(const name of names){
      const label=document.createElement('label'),box=document.createElement('input')
      box.type='checkbox'
      box.value=name
      box.checked=c.providers.includes(box.value)
      label.append(box,' '+t('sso_provider_'+name))
      $('ssoProviders').append(label)
    }
    $('customProviders').value=c.providers.filter(v=>!names.includes(v)).join(', ')
    $('domains').value=c.domains.join(', ')
    $('ssoConfig').hidden=false
  }).catch(()=>{showLoginError(t('sso_error'))})
  $('ssoConfig').oninput=()=>BlastoUI.setFormDirty($('ssoConfig'))
  action($('ssoConfig'),async()=>{
    BlastoUI.setFormDirty($('ssoConfig'),'saving')
    try{
      const data={}
      for(const key of [...fields,'client_secret'])if($(key))data[key]=$(key).value
      data.sso_broker_enabled=$('sso_broker_enabled').checked
      data.matching='verified_email'
      data.domains=split('domains')
      data.providers=[...$('ssoProviders').querySelectorAll('input:checked')].map(v=>v.value).concat(split('customProviders'))
      const res=await fetch(configPath,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      if(!res.ok)throw Error()
      buttons(data.sso_broker_enabled)
      $('client_secret').value=''
      BlastoUI.setFormDirty($('ssoConfig'),'saved')
      BlastoUI.toast(t('sso_saved'),{kind:'success'})
    }catch{
      BlastoUI.setFormDirty($('ssoConfig'),'error')
      throw Error(t('sso_error'))
    }
  },t('saving'))
  action($('linkSso'),async()=>location.assign((await request(ssoPath+'link/confirm?'+langParam,{})).url))
  action($('logoutSso'),async()=>location.assign((await request(ssoPath+'logout',{})).logout_url))
}
$('signupAddress').hidden=!setup
$('inviteField').hidden=$('needInvite').hidden=!setup
$('inviteCode').required=setup
if(settings)request('/api/email/status').then(s=>{$('signupAddress').hidden=!!s.email})
let authView='signin', ssoReady=false
function recoveryNote(id,text){
  $(id).textContent=text
  $('message').textContent=text
}
function showAuthView(view,quiet){
  if(settings||setup)return
  authView=view
  const signin=view==='signin'
  $('account').hidden=!signin
  $('authLinks').hidden=!signin
  $('resetRequest').hidden=view!=='reset-request'
  $('resetConfirm').hidden=view!=='reset-confirm'
  $('verifyEmail').hidden=view!=='verify'
  $('ssoSign').hidden=!ssoReady||!signin
  $('signin').hidden=mode!=='github'||!signin
  $('qrSignIn').hidden=!signin
  if(!signin){qrStop();$('qrBox').hidden=true}
  $('title').textContent=signin?t('sign_in'):view==='verify'?t('verify_email'):t('reset_password')
  if(!quiet){
    clearLoginError()
    $('message').textContent=''
  }
  syncTurnstile()
  if(view==='reset-request')$('recoveryEmail').focus()
  if(view==='reset-confirm')$('code').focus()
  if(view==='verify')$('verifyEmailAddress').focus()
}
if(settings||setup){
  $('authLinks').hidden=$('resetRequest').hidden=$('resetConfirm').hidden=$('verifyEmail').hidden=true
}else showAuthView('signin',true)
$('forgotToggle').onclick=()=>showAuthView('reset-request')
$('verifyToggle').onclick=()=>showAuthView('verify')
$('haveResetCode').onclick=()=>{
  $('resetSentNote').textContent=t('enter_reset_code')
  showAuthView('reset-confirm')
}
for(const id of ['resetRequestBack','resetConfirmBack','verifyBack'])$(id).onclick=()=>showAuthView('signin')
action($('forgot'),async()=>{
  const result=await request('/api/auth/forgot-password',withTurnstile($('resetRequest'),{email:$('recoveryEmail').value}))
  if(result.recovery_email_set===false)recoveryNote('resetRequestStatus',t('recovery_email_missing'))
  else if(result.mail_configured===false)recoveryNote('resetRequestStatus',t('recovery_mail_unconfigured'))
  else{
    $('resetSentNote').textContent=t('reset_code_sent')
    showAuthView('reset-confirm')
    recoveryNote('resetConfirmStatus',t('if_eligible_check_your_email_for'))
  }
})
action($('resendReset'),async()=>{
  if(turnstileSite){
    showAuthView('reset-request')
    return
  }
  const result=await request('/api/auth/forgot-password',{email:$('recoveryEmail').value})
  if(result.recovery_email_set===false)recoveryNote('resetConfirmStatus',t('recovery_email_missing'))
  else if(result.mail_configured===false)recoveryNote('resetConfirmStatus',t('recovery_mail_unconfigured'))
  else recoveryNote('resetConfirmStatus',t('if_eligible_check_your_email_for'))
})
action($('verifyRequest'),async()=>{
  await request('/api/auth/verify-email/request',withTurnstile($('verifyEmail'),{email:$('verifyEmailAddress').value}))
  recoveryNote('verifyStatus',t('if_eligible_check_your_email_for'))
})
action($('confirmEmail'),async()=>{
  await request('/api/auth/verify-email/confirm',{token:$('verifyCode').value.trim()})
  recoveryNote('verifyStatus',t('email_verified'))
  $('verifyCode').value=''
})
action($('resetPassword'),async()=>{
  await request('/api/auth/reset-password',{token:$('code').value.trim(),password:$('replacement').value})
  recoveryNote('resetConfirmStatus',t('password_reset_complete'))
  location.replace('/')
})
action($('account'),async()=>{
  const data={username:$('username').value,password:$('password').value}
  if(settings)Object.assign(data,{current:$('current').value,email:$('ownerEmail').value})
  if(setup)Object.assign(data,options(),{invite_code:$('inviteCode').value,setup_token:$('setupToken').value,email:$('ownerEmail').value})
  await request(settings?'/api/auth/password':setup?'/auth/setup':'/auth/login',settings?data:withTurnstile($('account'),data))
  location.replace(settings?'/#settings':'/'+location.search+location.hash)
})
if(settings){
  $('back').hidden=false
  $('providers').prepend($('options'))
  request('/api/auth/settings').then(({username,github,access,token})=>{
    $('username').value=username
    $('gh').checked=!!github
    if(github){
      $('client').value=github.id
      $('user').value=github.user
      $('masked').textContent=t('saved_leave_blank_to_keep')
    }
    $('cf').checked=!!access
    if(access)for(const key of ['domain','aud','email'])$(key).value=access[key]
    toggle()
    $('security').hidden=false
  }).catch(err=>showLoginError(loginFailure(err)))
  action($('providers'),async()=>{await request('/api/auth/providers',options());location.reload()})
}
let qrTimer=0, qrPoll=0, qrMode='', qrChallenge='', qrToken='', qrUntil=0
function qrStop(){clearInterval(qrTimer);clearInterval(qrPoll);qrTimer=qrPoll=0}
function qrTick(){
  const left=Math.max(0,Math.ceil(qrUntil-Date.now()/1000))
  $('qrCountdown').textContent=left?t('qr_expires_in',{seconds:left}):t('qr_expired')
  if(!left)qrStop()
}
async function qrStart(mode){
  qrStop()
  qrMode=mode
  $('qrBox').hidden=false
  $('qrHint').textContent=mode==='link'?t('qr_link_hint'):t('qr_sign_in_hint')
  $('qrImage').replaceChildren()
  $('qrCountdown').textContent=''
  const created=await request('/api/auth/qr/create',{mode})
  qrChallenge=created.challengeId
  qrToken=created.pollToken||''
  qrUntil=Date.parse(created.expiresAt)/1000
  $('qrImage').innerHTML=created.qrSvg||''
  qrTick()
  qrTimer=setInterval(qrTick,1000)
  if(mode==='approve')qrPoll=setInterval(async()=>{
    const res=await fetch('/api/auth/qr/status?challengeId='+encodeURIComponent(qrChallenge),{headers:{'X-QR-Poll-Token':qrToken},cache:'no-store'})
    const data=await res.json().catch(()=>({}))
    if(data.status==='approved'){qrStop();location.replace('/'+location.search+location.hash)}
    if(data.status==='expired'){qrStop();$('qrCountdown').textContent=t('qr_expired')}
  },2000)
}
$('qrSignIn').hidden=settings||setup||mode==='protected'
$('qrLink').hidden=!settings
$('qrSignIn').onclick=()=>qrStart('approve').catch(err=>showLoginError(loginFailure(err)))
$('qrLink').onclick=()=>qrStart('link').catch(err=>showLoginError(loginFailure(err)))
$('qrRefresh').onclick=()=>qrStart(qrMode|| (settings?'link':'approve')).catch(err=>showLoginError(loginFailure(err)))
</script></body></html>
`
