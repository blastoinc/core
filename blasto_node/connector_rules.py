"""Connector rules, identical to cloudflare/blasto/connectors.blasto. The tests replay its cases against this module."""

import ipaddress
import re
import socket

DETAILS = {
    "aws": ["region"],
    "newrelic": ["region"],
    "azure": ["tenant_id", "client_id"],
    "jira": ["site", "email"],
    "datadog": ["site"],
    "twilio": ["account_sid", "api_key_sid"],
    "planetscale": ["service_token_id"],
    "shopify": ["domain"],
    "zendesk": ["subdomain", "email"],
    "quickbooks": ["realm_id"],
    "bitbucket": ["username"],
    "railway": ["token_type"],
}
DATADOG = ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com",
           "ap2.datadoghq.com", "uk1.datadoghq.com", "ddog-gov.com", "us2.ddog-gov.com"]
LABEL = "[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"


def host_of(value):
    host = value.strip().lower().removeprefix("https://").removeprefix("http://")
    return re.split("[/?#]", host)[0].removesuffix(".")


def label(value):
    return value if re.fullmatch(LABEL, value) else ""


def jira_site(value):
    host = host_of(value)
    if label(host):
        return "https://" + host + ".atlassian.net"
    if "." not in host or not re.fullmatch("[a-z0-9.-]+", host) or host.endswith((".localhost", ".internal", ".local")):
        return ""
    try:
        if not ipaddress.ip_address(socket.inet_aton(host)).is_global:
            return ""
    except OSError:
        pass  # A name, not a number.
    return "https://" + host


def shopify_domain(value):
    path = value.lower().removeprefix("https://").removeprefix("http://")
    admin = "admin.shopify.com/store/"
    store = path.removeprefix(admin).split("/")[0] if path.startswith(admin) else host_of(value).removesuffix(".myshopify.com")
    return store + ".myshopify.com" if label(store) else ""


def datadog_site(value):
    site = host_of(value).removeprefix("app.").removeprefix("api.")
    site = {"us1": "datadoghq.com", "eu": "datadoghq.eu", "eu1": "datadoghq.eu"}.get(site, site)
    if site in ("us3", "us5", "ap1", "ap2", "uk1"):
        site += ".datadoghq.com"
    return site if site in DATADOG else ""


def detail(provider, name, given):
    """One detail in the form Core keeps, or nothing when it is not valid. It may enter a URL or a header."""
    value = given.strip() if isinstance(given, str) else ""
    if len(value) > 320 or re.search(r"[\x00-\x1f\x7f]", value):
        return ""

    def matching(pattern, text=value):
        return text if re.fullmatch(pattern, text) else ""

    if name == "email":
        return matching(r"[^\s:]*@[^\s:]*", value.removesuffix("/token"))
    if name == "region" and provider == "aws":
        return label(value.lower()) if "-" in value else ""
    if name == "region":
        return matching("us|eu", value.lower())
    if name == "site":
        return jira_site(value) if provider == "jira" else datadog_site(value)
    if name == "realm_id":
        return matching("[0-9]{1,32}", re.sub("[ -]", "", value))
    if name == "tenant_id":
        return matching(r"(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}")
    return {
        "domain": lambda: shopify_domain(value),
        "subdomain": lambda: label(host_of(value).removesuffix(".zendesk.com")),
        "token_type": lambda: matching("account|workspace|project"),
        "account_sid": lambda: matching("AC[a-zA-Z0-9]{32}"),
        "api_key_sid": lambda: matching("SK[a-zA-Z0-9]{32}"),
        "client_id": lambda: label(value),
        "service_token_id": lambda: matching("[a-zA-Z0-9_-]+"),
        "username": lambda: matching(r"[^\s:]+"),
    }[name]()


def settings(provider, values):
    """The details to keep on a connection, or the name of the first one that is not valid. Empty text removes a detail."""
    kept = {}
    for name in DETAILS.get(provider, []):
        if name not in values:
            continue
        given = values[name]
        empty = given is None or isinstance(given, str) and not given.strip()
        kept[name] = "" if empty else detail(provider, name, given)
        if not empty and not kept[name]:
            return dict(settings={}, invalid=name)
    return dict(settings=kept, invalid="")


def plan(e):
    """How to sign one request to a provider. See connectorPlan in connectors.blasto."""
    provider = e["provider"]
    saved, has = e.get("settings") or {}, e.get("has") or {}
    pasted, test = e.get("auth_mode") != "oauth", bool(e.get("profile"))
    token, scheme = bool(e.get("token")), e.get("scheme", "")
    out = dict(missing="", advice="", headers={"Authorization": "Bearer {token}"}, basic="", secret="token",
               strip="bearer" if scheme == "bearer" else "", profile="", query="", **{"from": ""}, to="", exchange="",
               address="", scope="", region="")

    def absent(names):
        return next((n for n in names.split() if not has.get(n) and not saved.get(n)), "")

    def refusal(missing="", advice=""):
        return dict(missing=missing, advice=advice)

    # A line break or another character that no key has cannot enter a header.
    if e.get("broken"):
        return refusal(advice="hub_fail_key")
    if provider == "aws":
        if missing := absent("access_key_id secret_access_key"):
            return refusal(missing)
        # The global address knows every commercial region. China and the US government have their own.
        region = saved.get("region", "")
        host = "sts.amazonaws.com"
        if region.startswith(("cn-", "us-gov-")):
            host = "sts." + region + ".amazonaws.com" + (".cn" if region.startswith("cn-") else "")
        else:
            region = "us-east-1"
        out.update(profile=f"GET https://{host}/?Action=GetCallerIdentity&Version=2011-06-15", exchange="aws", headers={},
                   region=region)
    elif provider == "azure" and pasted:
        missing = absent("tenant_id client_id client_secret")
        if not missing:
            out.update(exchange="client_credentials", scope="https://management.azure.com/.default",
                       address="https://login.microsoftonline.com/" + saved["tenant_id"] + "/oauth2/v2.0/token")
        elif not token:
            return refusal(missing)
    elif provider == "gcp" and pasted:
        if has.get("service_account_json"):
            # The file must name an account and hold a private key.
            file = e.get("key_file")
            if not isinstance(file, dict) or not all(file.get(k) for k in ("client_email", "private_key", "pem")):
                return refusal(advice="hub_key_file_invalid")
            out.update(exchange="service_account", address="https://oauth2.googleapis.com/token",
                       scope="https://www.googleapis.com/auth/cloud-platform")
        elif not token:
            return refusal("service_account_json")
    elif provider == "twilio":
        key = saved.get("api_key_sid", "")
        # The dialog has one box for the secret, so an API key can keep its secret there.
        out["secret"] = "api_key_secret" if key and has.get("api_key_secret") else "auth_token"
        if missing := absent("account_sid " + out["secret"]):
            return refusal(missing)
        account = saved["account_sid"]
        out.update(headers={}, basic=key or account, to=account, **{"from": "{account_sid}"})
        # Standard API keys cannot read the account itself.
        if key and test:
            out["profile"] = f"GET https://api.twilio.com/2010-04-01/Accounts/{account}/IncomingPhoneNumbers.json?PageSize=1"
    elif provider == "trello":
        if not has.get("api_key"):
            return refusal("api_key")
        if not has.get("token") and not has.get("access_token"):
            return refusal("token")
        out["headers"] = {"Authorization": 'OAuth oauth_consumer_key="{api_key}", oauth_token="{token}"'}
    elif not token:
        return refusal("api_key" if provider == "datadog" else "token")
    elif provider == "jira" and pasted:
        # A token without a site and an email is an access token, which keeps using the shared Atlassian address.
        site, email = saved.get("site"), saved.get("email")
        if site or email:
            if not (site and email):
                return refusal("email" if site else "site")
            out.update(headers={}, basic=email, to=site, profile="GET " + site + "/rest/api/3/myself",
                       **{"from": "https://api.atlassian.com/ex/jira/{cloud_id}"})
    elif provider == "datadog":
        base = "https://api." + (saved.get("site") or "datadoghq.com")
        out.update(to=base, **{"from": "https://api.datadoghq.com"})
        if pasted:
            both = has.get("application_key")
            out["headers"] = {"DD-API-KEY": "{token}"} | ({"DD-APPLICATION-KEY": "{application_key}"} if both else {})
            if test:
                out["profile"] = "GET " + base + ("/api/v2/validate_keys" if both else "/api/v1/validate")
    elif provider == "newrelic":
        out.update(headers={"API-Key": "{token}"}, query="{ actor { user { id name } } }")
        if saved.get("region") == "eu":
            out.update(to="https://api.eu.newrelic.com", **{"from": "https://api.newrelic.com"})
    elif provider in ("shopify", "zendesk"):
        shop = provider == "shopify"
        own = saved.get("domain" if shop else "subdomain", "").removesuffix(".myshopify.com")
        out.update(to=label(own or e.get("tenant") or ""), **{"from": "{tenant}"})
        if not out["to"]:
            return refusal("domain" if shop else "subdomain")
        if shop:
            out["headers"] = {"X-Shopify-Access-Token": "{token}"}
        elif pasted and saved.get("email"):
            out.update(headers={}, basic=saved["email"] + "/token")
    elif provider == "quickbooks":
        out.update(to=saved.get("realm_id", ""), **{"from": "{company}"})
        if not out["to"] and not e.get("company"):
            return refusal("realm_id")
    elif provider == "railway":
        out["query"] = "{ me { id } }"
        if saved.get("token_type") == "workspace":
            out["query"] = "{ projects(first: 1) { edges { node { id } } } }"
        if saved.get("token_type") == "project":
            out.update(headers={"Project-Access-Token": "{token}"}, query="{ projectToken { projectId environmentId } }")
    elif provider == "origin":
        out.update(to=e.get("base", ""), **{"from": "https://api.origin.cursor.com/v1"})
    elif provider == "planetscale" and (e.get("pair") or saved.get("service_token_id")):
        out["headers"] = {"Authorization": "{token}" if e.get("pair") else saved["service_token_id"] + ":{token}"}
    elif provider == "bitbucket" and pasted and saved.get("username"):
        out.update(headers={}, basic=saved["username"])
    elif provider == "discord" and pasted:
        out["headers"] = {"Authorization": "Bot {token}"}
        if scheme == "bot":
            out["strip"] = "bot"
    elif provider == "pagerduty" and pasted:
        # Account keys have no user, so they cannot read users/me.
        out.update(headers={"Authorization": "Token token={token}"}, profile="GET https://api.pagerduty.com/abilities")
    elif provider in ("linear", "monday"):
        if pasted:
            out["headers"] = {"Authorization": "{token}"}
        out["query"] = "{ viewer { id name } }" if provider == "linear" else "{ me { id name } }"
    elif provider == "clickup" and e.get("personal") or provider == "fly" and scheme == "flyv1":
        out["headers"] = {"Authorization": "{token}"}
    elif provider == "figma" and pasted:
        out["headers"] = {"X-Figma-Token": "{token}"}
    elif provider == "notion":
        out["headers"]["Notion-Version"] = "2022-06-28"
    elif provider in (keyed := {
        "codemagic": {"x-auth-token": "{token}"},
        "elevenlabs": {"xi-api-key": "{token}"},
        "anthropic": {"x-api-key": "{token}", "anthropic-version": "2023-06-01"},
        "gemini": {"x-goog-api-key": "{token}"},
    }):
        out["headers"] = keyed[provider]
    return out


def outcome(e):
    """What a refused request means: a catalog message, and whether the test passed anyway."""
    provider, cause, code, status = e["provider"], e.get("cause", ""), e.get("code", ""), e.get("status", 0)
    test, denied = e.get("test"), status in (401, 403)
    wrong = "hub_reconnect" if e.get("oauth") else "hub_fail_key"
    if test and provider == "resend" and denied and (
            code == "restricted_api_key" or "only send emails" in e.get("message", "").lower()):
        return dict(ok=True, key="hub_note_sending_only")
    # The sign-in server accepted these credentials, and then the service itself refused the request.
    if test and e.get("exchanged") and not cause and status == 403:
        return dict(ok=True, key="hub_note_limited")
    if cause == "mail":
        key = "hub_mail_unavailable"
    elif cause == "reply":
        if code in ("invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive") or (
                test and provider == "railway"):
            key = wrong
        else:
            key = "hub_fail_permission" if code == "missing_scope" else "hub_fail_reply"
    elif status == 0:
        key = "hub_fail_unreachable"
    elif status == 429:
        key = "hub_fail_busy"
    elif status >= 500:
        key = "hub_fail_server"
    elif cause == "refresh":
        key = "hub_reconnect"
    elif cause == "exchange":
        key = "hub_fail_key"
    elif code == "missing_permissions":
        key = "hub_fail_permission"
    # These services answer a wrong key with 400 or 403 instead of 401.
    elif status == 403 and provider in ("aws", "datadog") or status == 400 and test and provider in ("xai", "gemini", "resend"):
        key = "hub_fail_key"
    elif status == 401:
        key = wrong
    elif status == 403:
        key = "hub_fail_permission"
    else:
        key = "hub_fail_address" if status in (404, 410) or status < 400 else "hub_fail_status"
    return dict(ok=False, key=key)


def refresh(e):
    """Whether to renew a sign-in before a request, after a refusal or not at all. See connectorRefresh."""
    stage = e.get("stage")
    refused = stage == "service" and e.get("status") == 401 and e.get("retried") is False
    forced = stage == "asked" or refused
    if e.get("auth_mode") not in ("oauth", "oauth2_pkce") or (stage != "before" and not forced):
        return "none"
    left = None if e.get("expires_at") is None else e["expires_at"] - e["now"]
    if e.get("failed"):
        return "none" if left is not None and left > 0 and not forced else "reconnect"
    renewable = e.get("refresh_token") and e.get("client")
    if forced:
        return "refresh" if renewable else "none"
    if left is None or left > 60:
        return "none"
    if renewable:
        return "refresh"
    return "reconnect" if left <= 0 else "none"


def expiry(e):
    """When a new grant ends, or None when the sign-in server does not say. See connectorExpiry."""
    given = e.get("expires_in")
    try:
        seconds = 0 if isinstance(given, bool) else float(given)
    except (TypeError, ValueError, OverflowError):
        seconds = 0
    return dict(expires_at=e["now"] + seconds if 0 < seconds < 1e10 else None)


def probe(method, status):
    """What to do after a Web API refuses a test request."""
    if status not in (405, 501):
        return "fail"
    return "GET" if method == "HEAD" else "note"


def handshake(ok, status, version, session=None):
    """How to speak to an MCP server after "initialize". See connectorHandshake."""
    if ok:
        known = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
        return dict(version=version if version in known else known[0], stateless=False,
                    session=bool(session and session["given"] and session["visible"]))
    if status in (0, 401, 403, 429):
        return dict(version="", stateless=False, session=False)
    return dict(version="2026-07-28", stateless=True, session=False)


def stream(answer, message):
    """Which message of an event stream is the reply. See connectorStream."""
    return "answer" if answer else "message" if message else ""


def grant(status, token):
    """Whether a sign-in server granted a token, and the status to report when it did not. See connectorGrant."""
    success = 200 <= status < 300
    ok = success and token
    return dict(ok=ok, status=400 if success and not ok else status)


def device_start(e):
    """Whether a sign-in with a code can start, how long the code lasts and how often to ask. See connectorDeviceStart."""
    status, seconds, pause = (n if type(n := e.get(k)) is int else d for k, d in (("status", 0), ("expires_in", 0), ("interval", 5)))
    code, page, address = (v if isinstance(v := e.get(k), str) else "" for k in ("user_code", "page", "verification_uri"))
    if (200 <= status < 300 and e.get("device_code") is True and code.strip() and len(code) <= 40 and code.isprintable()
            and page and address.startswith(page) and not re.search(r"\s", address) and seconds > 0):
        return dict(ok=True, expires_in=min(seconds, 900), interval=min(max(pause, 5), 60), reason="")
    busy = status in (0, 429) or status >= 500
    return dict(ok=False, expires_in=0, interval=0, reason="busy" if busy else "unavailable")


def device_route(value):
    """What a request does to a sign-in with a code. See connectorDeviceRoute."""
    method, _, path = value.partition(" ")
    action = {"/api/connections/device/github": "start", "/api/connections/device/github/poll": "poll"}.get(path, "")
    return action if method == "POST" or not action else "method"


def device_step(e):
    """What to do with a request of an app about a sign-in with a code. See connectorDeviceStep."""
    live = e["same_app"] and e["left"] > 0
    if e["action"] == "start":
        step = "show" if live and e["code"] and e["left"] > 120 else "new"
    elif live and e["result"]:
        step = "result"
    elif live and e["code"]:
        step = "wait" if e["due"] > 0 else "ask"
    else:
        step = "expired"
    return dict(step=step, reserve=e["interval"] + 15 if step == "ask" else 0)


def returning(person, is_default, accounts):
    """The saved sign-in that the same person of a service renews, or "", and what it keeps. See connectorReturning."""
    old = next((a for a in accounts if person.strip() and a["oauth"] and a["person"] == person), None)
    return dict(id=old["id"] if old else "", options="saved" if old else "given",
                is_default=is_default or bool(old and old["is_default"]))


def device_poll(status, error, token, interval):
    """Where a sign-in with a code stands, and the seconds until the next question. See connectorDevicePoll."""
    slow = error == "slow_down"
    if 200 <= status < 300 and token:
        state = "connected"
    elif slow or error == "authorization_pending" or status in (0, 429) or status >= 500:
        state = "pending"
    else:
        state = {"access_denied": "declined", "expired_token": "expired",
                 "incorrect_device_code": "expired"}.get(error, "unavailable")
    return dict(status=state, interval=interval + 5 if slow else interval)


def github_refusal(action, status, org, taken):
    """A code that tells an app why GitHub refused, or "". See githubRefusal."""
    if status == 401:
        return "github_sign_in_ended"
    if action != "create":
        return ""
    if status == 422 and taken:
        return "name_taken"
    return "github_org_blocked" if status in (403, 404) and org else ""


def tools_reply(test, error):
    """Whether the last reply of an MCP server stands. See connectorToolsReply."""
    return not (test and error)


def secret(e):
    """Where the main secret of a pasted key is, saved or given. See connectorSecret."""
    fields, saved, given = e["fields"], e["saved"], e["given"]
    twilio, keyed, own = (name in fields for name in ("auth_token", "api_key", "token"))
    # A sign-in keeps the names of its grant, and AWS has a pair of keys without other names.
    if e["auth_mode"] == "oauth" or fields and not (twilio or keyed or own):
        return dict(field="", source="", name="", drop=[])
    field = "auth_token" if twilio else "api_key" if keyed and not own else "token"
    # The API key of Trello is a field of its own, not another name for its token.
    names = ["api_key_secret", "auth_token"] if twilio else ["access_token", "token"] + ([] if keyed and own else ["api_key"])
    sent = next((k for k in names if given.get(k)), "")
    removed = not sent and field in given
    # Older apps can send an empty token with a new label, even when the service keeps its key as api_key.
    kept = "" if sent else next((k for k in names if saved.get(k) and (
        k not in given or k == "token" and field == "api_key")), "")
    # Removing the shown field removes its secret under any name. Twilio can have one secret of each name.
    if removed and not (twilio and saved.get("auth_token")):
        kept = ""
    if twilio:
        # An auth token and an API key secret are different secrets, so both keep their names until one is replaced.
        ended = sent == "auth_token" or removed and not kept
        return dict(field=field if sent or kept else "", source="", name="", drop=["api_key_secret"] if ended else [])
    source = "given" if sent else "saved" if kept else ""
    return dict(field=field if source else "", source=source, name=sent or kept, drop=names)


def credentials(e):
    """What to do with each credential before it is saved: "keep", "trim" or "remove". See connectorCredentials."""
    def step(name, state):
        # White space can be part of a password, and a sign-in keeps its grant as it is.
        key = e["auth_mode"] != "oauth" and name not in ("password", "app_password") and (
            name in ("access_token", "token", "api_key", "api_key_secret", "auth_token") or name in e["fields"])
        if state in ("none", "empty") or key and state == "blank":
            return "remove"
        return "trim" if key and state == "text" else "keep"

    return [step(**x) for x in e["credentials"]]


def callback_company(provider, realm_id):
    """Whether a QuickBooks sign-in came back with a company ID."""
    return provider == "quickbooks" and isinstance(realm_id, str) and bool(re.fullmatch("[0-9]{1,32}", realm_id))
