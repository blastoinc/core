"""Blasto Core OIDC relying party. Mutations run inside the fleet transaction."""
import hashlib
import hmac
import json
import re
import secrets
import time
import urllib.request
from urllib.parse import parse_qs, urlencode

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa

from . import access, auth, tenants
from .human import now as timestamp
from .rbac import save_user

ISSUER = "https://auth.blasto.dev"
PREFIX = "/api/auth/sso/"
ADMIN = "/api/admin/sso/config"
EVENT = "http://schemas.openid.net/event/backchannel-logout"
DEFAULTS = dict(sso_broker_enabled=False, client_id="", instance_id="", org_id="", providers=[], domains=[],
                provider_domains={}, members=[], require_mfa=False, sso_only=False, matching="strict_link_only",
                provisioning="invited_only", default_role="viewer", group_role_mapping={}, native_redirects=[])
_cache = {}


def check(valid):
    if not valid:
        raise ValueError()


def random():
    return secrets.token_urlsafe(32)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def fetch(path):
    from .fleet import NoRedirect
    with urllib.request.build_opener(NoRedirect).open(ISSUER + path, timeout=5) as response:
        return json.load(response)


def discovery():
    meta = fetch("/.well-known/openid-configuration")
    check(meta["issuer"] == ISSUER and meta["jwks_uri"] == ISSUER + "/.well-known/jwks.json"
          and meta["token_endpoint"] == ISSUER + "/token" and meta["authorization_endpoint"] == ISSUER + "/authorize")
    return meta


def keys(kid):
    now = time.time()
    cached = _cache.get("keys", [])
    if now >= _cache.get("expires", 0) or not any(k.get("kid") == kid for k in cached):
        check(now >= _cache.get("retry", 0))
        _cache["retry"] = now + 10
        discovery()
        cached = fetch("/.well-known/jwks.json")["keys"]
        _cache.update(keys=cached, expires=now + 600)
    return cached


def verify(token, config, nonce):
    head, body, signature = token.split(".")
    check(all(re.fullmatch(r"[A-Za-z0-9_-]+", part) for part in (head, body, signature)))
    header = json.loads(auth.decode(head))
    kid, alg = header["kid"], header["alg"]
    check(isinstance(kid, str) and kid and alg in ("RS256", "EdDSA") and "crit" not in header)
    jwk, = [k for k in keys(kid) if k.get("kid") == kid and k.get("alg", alg) == alg and k.get("use", "sig") == "sig"]
    message = (head + "." + body).encode()
    if alg == "RS256":
        check(jwk["kty"] == "RSA")
        key = rsa.RSAPublicNumbers(*(int.from_bytes(auth.decode(jwk[k]), "big") for k in ("e", "n"))).public_key()
        key.verify(auth.decode(signature), message, padding.PKCS1v15(), hashes.SHA256())
    else:
        check(jwk["kty"] == "OKP" and jwk["crv"] == "Ed25519")
        ed25519.Ed25519PublicKey.from_public_bytes(auth.decode(jwk["x"])).verify(auth.decode(signature), message)
    p = json.loads(auth.decode(body))
    now = time.time()
    check(p["iss"] == ISSUER and p["aud"] == p["azp"] == config["client_id"]
          and all(p[k] == config[k] for k in ("instance_id", "org_id"))
          and type(p["exp"]) is int and type(p["iat"]) is int and now - 330 <= p["iat"] <= now + 30
          and p["iat"] < p["exp"] <= p["iat"] + 300 and now < p["exp"]
          and type(p.get("nbf", 0)) is int and p.get("nbf", 0) <= now + 30
          and isinstance(p["sid"], str) and p["sid"])
    if nonce is None:
        check(header["typ"] == "logout+jwt" and p["jti"] and p["events"] == {EVENT: {}} and "nonce" not in p)
    else:
        check(header.get("typ", "JWT") == "JWT" and nonce and p["nonce"] == nonce and "events" not in p
              and all(isinstance(p[k], str) and p[k] for k in ("sub", "idp", "upstream_iss", "upstream_sub")))
    return p


def configure(old, data):
    c = {**DEFAULTS, **old, **{k: data[k] for k in DEFAULTS if k in data}}
    if data.get("client_secret"):
        c["client_secret"] = data["client_secret"]
    if data.get("break_glass"):
        check(len(data["break_glass"]) >= 24)
        c["recovery"] = digest(data["break_glass"])
    check(all(type(c[k]) is bool for k in ("sso_broker_enabled", "sso_only", "require_mfa")))
    check(c["matching"] in ("strict_link_only", "verified_email") and c["provisioning"] in ("invited_only", "jit"))
    check(all(role in ("admin", "member", "viewer") for role in [c["default_role"], *c["group_role_mapping"].values()]))
    for values in (c["providers"], c["members"], c["domains"], c["native_redirects"], *c["provider_domains"].values()):
        check(isinstance(values, list) and all(isinstance(v, str) and v for v in values))
    for uri in c["native_redirects"]:
        check(uri == "http://127.0.0.1:*/auth/callback" or re.fullmatch(r"blasto-[a-z]+://auth/callback", uri))
    if c["sso_broker_enabled"]:
        check(all(isinstance(c[k], str) and c[k] for k in ("instance_id", "client_id", "org_id", "client_secret"))
              and c["providers"] and (not c["sso_only"] or c.get("recovery")))
        policy = {k: c[k] for k in ("client_id", "client_secret", "instance_id", "org_id", "providers", "domains", "members",
                                    "provider_domains", "require_mfa")}
        if "connections" in data:
            policy["connections"] = data["connections"]
        check(auth.exchange(ISSUER + "/policy", policy)["ok"])
    return dict(c, revision=random())


def password_allowed(s, data):
    c = s.get("sso", {})
    return not (c.get("sso_broker_enabled") and c["sso_only"]) or hmac.compare_digest(
        c["recovery"], digest(str(data.get("break_glass", ""))))


def match(s, c, p, explicit=None):
    """Resolve one local ID. An authenticated link may add another subject, never move one."""
    idp = p["idp"]
    check(idp in c["providers"] and (not c["require_mfa"] or "mfa" in (p.get("amr") or [])))
    check(not c["members"] or p["sub"] in c["members"])
    email = (p.get("email") or "").lower().strip()
    verified = bool(email) and p.get("email_verified") is True
    for domains in (c["domains"], c["provider_domains"].get(idp)):
        if domains:
            check(verified and email.count("@") == 1 and email.split("@")[1] in domains)
    users, links = access.users_of(s), s.setdefault("sso_links", {})
    key = ISSUER + "|" + p["sub"]
    linked = links.get(key, {}).get("user")
    check(not linked or not explicit or linked == explicit)
    uid = linked or explicit
    matches = {k for source in (users, s.get("tenant_users", {})) for k, u in source.items()
               if email and (u.get("email") or "").lower() == email}
    if email and (s.get("owner", {}).get("email") or "").lower() == email:
        matches.add("owner")
    check(len(matches) <= 1 and (not uid or not matches or uid in matches))
    authoritative = verified and p.get("email_authoritative") is True and idp in ("google", "microsoft", "apple")
    auto = c["matching"] == "verified_email" and authoritative
    if not uid and matches:
        uid, = matches
        check(auto and users[uid]["core_role"] != "owner" and not any(link["user"] == uid for link in links.values()))
    if not uid:
        invited = auto and any("\0" + email in shares for shares in s.get("project_shares", {}).values())
        check((c["provisioning"] == "jit" or invited) and idp not in ("x", "instagram", "tiktok"))
        uid = "sso-" + secrets.token_hex(16)
        role = next((role for group, role in c["group_role_mapping"].items() if group in (p.get("groups") or [])), c["default_role"])
        # Only an authoritative address may bind existing project invitations.
        save_user(users, uid, dict(username=uid, email=email if authoritative else None, core_role=role), {}, timestamp())
        tenants.route(s, "POST", "/api/tenants/provision", dict(user_id=uid, **({"email": email} if auto else {})), uid)
        s.setdefault("users", {})[uid] = users[uid]
    check(users[uid]["active"])
    links[key] = dict(user=uid, **{k: p[k] for k in ("idp", "upstream_iss", "upstream_sub")})
    return uid


def identify(s, token):
    if token and token.startswith("sso.") and s.get("sso", {}).get("sso_broker_enabled"):
        item = s.get("sso_sessions", {}).get(digest(token))
        if item and item["expires"] > time.time() and item["key"] == digest(s["owner"]["key"]):
            user = access.users_of(s).get(item["user"])
            if user and user["active"]:
                return access.Caller(user, "session")


def prune(s, name):
    s[name] = {k: v for k, v in s.get(name, {}).items() if v["expires"] > time.time()}
    return s[name]


def session(s, item):
    token = "sso." + random()
    prune(s, "sso_sessions")[digest(token)] = dict(item, expires=time.time()+86400)
    return token


def flag(error):
    if error in ("access_denied", "consent_required"):
        return "denied"
    return "login_required" if error == "login_required" else "error"


def back(pending, error="error"):
    status = flag(error)
    pending = pending or {}
    if pending.get("native"):
        native = pending["native"]
        return native["uri"] + "?" + urlencode(dict(
            error="access_denied" if status == "denied" else status, state=native["state"]))
    if pending.get("next"):
        join = "&" if "?" in pending["next"] else "?"
        return pending["next"] + join + "sso=" + status
    return "/?sso=" + status


def handoff(c, q, base):
    uri = q.get("native_redirect")
    if not uri:
        return None
    loop = re.fullmatch(r"http://127\.0\.0\.1:(\d{1,5})/auth/callback", uri)
    allowed = c["native_redirects"]
    check(uri == base + "/auth/callback" or uri in allowed and "*" not in uri or
          loop and 0 < int(loop[1]) <= 65535 and "http://127.0.0.1:*/auth/callback" in allowed)
    check(q["native_state"] and re.fullmatch(r"[\w-]{43}", q["native_challenge"], re.ASCII))
    return dict(uri=uri, state=q["native_state"], challenge=q["native_challenge"])


def route(s, method, path, query, base, cookies, caller, data, token=""):
    c = {**DEFAULTS, **s.get("sso", {})}
    enabled = c["sso_broker_enabled"]
    action = path.removeprefix(PREFIX)
    failure = {"event": "denied"}
    pending = None
    try:
        if path == ADMIN:
            check(caller and caller.user["core_role"] == "owner" and s.get("owner"))
            if method == "PUT":
                c = s["sso"] = configure(c, data)
                s["sso_flows"] = {}
                s["sso_handoffs"] = {}
                if not c["sso_broker_enabled"]:
                    s["sso_sessions"] = {}
            check(method in ("GET", "PUT"))
            return {k: c[k] for k in DEFAULTS}
        if method == "GET" and action == "providers":
            return dict(sso_broker_enabled=enabled, providers=c["providers"] if enabled else [],
                        sso_only=enabled and c["sso_only"])
        if not enabled:
            return 404, {"code": "sso_error"}, ""
        if action == "logout" and method == "POST":
            check(caller)
            s.get("sso_sessions", {}).pop(digest(token or auth.session_cookie(cookies)), None)
            return 200, dict(ok=True, logout_url=ISSUER + "/logout"), auth.cookie(auth.SESSION_COOKIE, "", 0)
        if action == "backchannel-logout" and method == "POST":
            p = verify(data["logout_token"], c, None)
            revoked = prune(s, "sso_revoked")
            revoked[p["sid"]] = dict(expires=time.time()+600)
            for name in ("sso_sessions", "sso_handoffs"):
                s[name] = {k: v for k, v in prune(s, name).items() if v["sid"] != p["sid"]}
            return {"ok": True}
        if action == "handoff" and method == "POST":
            grants = prune(s, "sso_handoffs")
            key = digest(data["code"])
            grant = grants.get(key)
            check(grant and grant["state"] == data["state"] and grant["challenge"] == auth.challenge(data["verifier"]))
            del grants[key]
            return dict(token=session(s, grant), expires_in=86400)
        callback = base.rstrip("/") + PREFIX + "callback"
        check(callback.startswith("https://"))
        fields = parse_qs(query, keep_blank_values=True)
        check(all(len(v) == 1 for v in fields.values()))
        q = {k: v[0] for k, v in fields.items()}
        flows = prune(s, "sso_flows")
        link = action == "link/confirm" and method == "POST"
        if link or action == "start" and method == "GET":
            check(not link or caller and caller.kind != "service")
            endpoint = discovery()["authorization_endpoint"]
            check(not q.get("idp") or q["idp"] in c["providers"])
            state, nonce, verifier, binding = random(), random(), random(), random()
            params = dict(client_id=c["client_id"], redirect_uri=callback, response_type="code", scope="openid profile email",
                          state=state, nonce=nonce, code_challenge=auth.challenge(verifier), code_challenge_method="S256")
            for field in ("prompt", "idp", "ui_locales"):
                if q.get(field):
                    params[field] = q[field]
            if link:
                params["prompt"] = "login"
            flows[state] = dict(nonce=nonce, verifier=verifier, binding=digest(binding), expires=time.time()+600,
                                explicit=caller.user["id"] if link else None, created=caller.user["created_at"] if link else None,
                                native=None if link else handoff(c, q, base),
                                # Return to an app sign-in that led here.
                                next=q.get("next") if not link and re.fullmatch(
                                    r"/authorize\?[\x21-\x7e]*", q.get("next", "")) else None)
            url = endpoint + "?" + urlencode(params)
            return (200 if link else 302), (dict(url=url) if link else url), auth.cookie("__Host-flow", binding, 600)
        check(method == "GET" and action == "callback")
        pending = flows[q["state"]]
        check(pending["binding"] == digest(auth.read_cookie(cookies, "__Host-flow")))
        del flows[q["state"]]
        if q.get("error"):
            return 302, back(pending, q["error"]), ""
        tokens = auth.exchange(ISSUER + "/token", dict(grant_type="authorization_code", code=q.get("code"),
                               client_id=c["client_id"], client_secret=c["client_secret"], redirect_uri=callback,
                               code_verifier=pending["verifier"]), form=True)
        p = verify(tokens["id_token"], c, pending["nonce"])
        check(p["sid"] not in prune(s, "sso_revoked"))
        if pending["explicit"]:
            check(access.users_of(s)[pending["explicit"]]["created_at"] == pending["created"])
        failure = dict(event="match_denied", idp=p["idp"])
        uid = match(s, c, p, pending["explicit"])
        item = dict(user=uid, sid=p["sid"], key=digest(s["owner"]["key"]))
        if native := pending["native"]:
            code = random()
            prune(s, "sso_handoffs")[digest(code)] = dict(item, **native, expires=time.time()+60)
            return 302, native["uri"] + "?" + urlencode(dict(code=code, state=native["state"])), ""
        return 302, pending.get("next") or "/", auth.cookie(auth.SESSION_COOKIE, session(s, item), 86400)
    except Exception:
        if action == "start":
            return 302, "/?sso=error", ""
        if action == "callback":
            s["sso_audit"] = (s.get("sso_audit", []) + [dict(failure, time=time.time())])[-500:]
            return 302, back(pending, "error"), ""
        return 400, {"code": "sso_error"}, ""
