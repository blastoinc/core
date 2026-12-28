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
    "kafka": ["username"],
    "railway": ["token_type"],
    "sendgrid": ["region"],
    "woocommerce": ["site", "consumer_key"],
    "freshdesk": ["subdomain"],
    "cloudinary": ["cloud_name", "key_id"],
    "mux": ["key_id"],
    "paypal": ["client_id", "environment"],
    "plaid": ["client_id", "environment"],
    "ups": ["client_id", "environment"],
    "fedex": ["client_id", "environment"],
    "usps": ["client_id", "environment"],
    "amazon": ["client_id", "region"],
    "auth0": ["domain", "client_id"],
    "r2": ["r2_account_id", "bucket", "region"],
    "appstore": ["issuer_id", "key_id", "bundle_id"],
    "apns": ["team_id", "key_id", "bundle_id"],
    "cloudkit": ["container", "key_id", "environment"],
}
# Where each service gives a token for a client ID and secret, live and for tests.
SIGN_IN = {
    "paypal": ("https://api-m.paypal.com/v1/oauth2/token", "https://api-m.sandbox.paypal.com/v1/oauth2/token"),
    "ups": ("https://onlinetools.ups.com/security/v1/oauth/token", "https://wwwcie.ups.com/security/v1/oauth/token"),
    "fedex": ("https://apis.fedex.com/oauth/token", "https://apis-sandbox.fedex.com/oauth/token"),
    "usps": ("https://apis.usps.com/oauth2/v3/token", "https://apis-tem.usps.com/oauth2/v3/token"),
}
DATADOG = ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com",
           "ap2.datadoghq.com", "uk1.datadoghq.com", "ddog-gov.com", "us2.ddog-gov.com"]
LABEL = "[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"


def host_of(value):
    host = value.strip().lower().removeprefix("https://").removeprefix("http://")
    return re.split("[/?#]", host)[0].removesuffix(".")


def label(value):
    return value if re.fullmatch(LABEL, value) else ""


def public_host(host):
    if "." not in host or not re.fullmatch("[a-z0-9.-]+", host) or host.endswith((".localhost", ".internal", ".local")):
        return ""
    try:
        if not ipaddress.ip_address(socket.inet_aton(host)).is_global:
            return ""
    except OSError:
        pass  # A name, not a number.
    return host


def jira_site(value):
    host = host_of(value)
    if label(host):
        return "https://" + host + ".atlassian.net"
    return "https://" + host if public_host(host) else ""


def woo_site(value):
    """The address of a store, which can be in a folder of a site. Pages of its dashboard are cut off."""
    host = host_of(value)
    address = re.split("[?#]", re.sub("^https?://", "", value, flags=re.I))[0]
    path = re.split("/wp-(?:admin|json|login[.]php)(?:/|$)", "/" + address.partition("/")[2])[0].rstrip("/")
    plain = "//" not in address and ".." not in path and re.fullmatch("[a-zA-Z0-9._/-]*", path)
    return "https://" + host + path if public_host(host) and plain else ""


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
        return matching({"amazon": "na|eu|fe", "r2": "global|eu|us|fedramp"}.get(provider, "us|eu"), value.lower())
    if name == "client_id" and provider != "azure":
        return matching("[a-zA-Z0-9._-]+")
    if name == "site":
        return {"jira": jira_site, "woocommerce": woo_site}.get(provider, datadog_site)(value)
    if name == "realm_id":
        return matching("[0-9]{1,32}", re.sub("[ -]", "", value))
    if name == "tenant_id":
        return matching(r"(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}")
    return {
        "domain": lambda: shopify_domain(value) if provider == "shopify" else public_host(host_of(value)),
        "environment": lambda: matching("production|development" if provider == "cloudkit" else "production|sandbox", value.lower()),
        "r2_account_id": lambda: matching("[a-f0-9]{32}", value.lower()),
        "bucket": lambda: label(value),
        "issuer_id": lambda: matching("[a-zA-Z0-9-]+"),
        "team_id": lambda: matching("[a-zA-Z0-9]+"),
        "bundle_id": lambda: matching("[a-zA-Z0-9.-]+"),
        "container": lambda: matching(r"iCloud[.](?!.*\.\.)[a-zA-Z0-9._-]+"),
        "subdomain": lambda: label(host_of(value).removesuffix("." + provider + ".com")),
        "cloud_name": lambda: matching("[a-zA-Z0-9_-]+"),
        "consumer_key": lambda: matching("[a-zA-Z0-9_-]+"),
        "key_id": lambda: matching("[a-zA-Z0-9_-]+"),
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

    if provider in DATABASES:
        # The address holds the user name and the password, so nothing goes into a header.
        out.update(headers={}, exchange="database")
        return refusal("connection_url") if absent("connection_url") else out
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
    elif provider == "r2":
        if missing := absent("r2_account_id access_key_id secret_access_key"):
            return refusal(missing)
        # Buckets that must stay in one place have an address of their own. A key for one bucket cannot list the others.
        place = saved.get("region") or "global"
        host = saved["r2_account_id"] + ("" if place == "global" else "." + place) + ".r2.cloudflarestorage.com"
        bucket = saved.get("bucket", "")
        out.update(profile=f"GET https://{host}/" + (bucket + "?list-type=2&max-keys=1" if bucket else ""), exchange="aws",
                   headers={}, region="auto", service="s3")
    elif provider in ("appstore", "apns", "cloudkit"):
        names = {"appstore": "issuer_id key_id bundle_id", "apns": "team_id key_id bundle_id", "cloudkit": "container key_id"}
        if missing := absent(names[provider] + " private_key"):
            return refusal(missing)
        if not e.get("pem"):
            return refusal(advice="hub_private_key_invalid")
        if provider == "cloudkit":
            place = saved.get("environment") or "production"
            out.update(exchange="cloudkit", headers={}, profile="GET https://api.apple-cloudkit.com/database/1/"
                       + saved["container"] + "/" + place + "/public/users/caller")
        elif provider == "appstore":
            out.update(exchange="apple", issuer=saved["issuer_id"], audience="appstoreconnect-v1", bundle=saved["bundle_id"])
        else:
            # Apple checks this key only with a real notification, so a test signs and sends nothing.
            out.update(exchange="apple", issuer=saved["team_id"], note="hub_note_push_key")
    elif provider in ("gcp", "firebase") and pasted:
        if has.get("service_account_json"):
            # The file must name an account and hold a private key.
            file = e.get("key_file")
            if not isinstance(file, dict) or not all(file.get(k) for k in ("client_email", "private_key", "pem")):
                return refusal(advice="hub_key_file_invalid")
            out.update(exchange="service_account", address="https://oauth2.googleapis.com/token",
                       scope="https://www.googleapis.com/auth/" + ("firebase.readonly" if provider == "firebase" else "cloud-platform"))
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
    elif provider in SIGN_IN or provider in ("amazon", "auth0"):
        names = {"amazon": "client_id client_secret refresh_token", "auth0": "domain client_id client_secret"}
        if missing := absent(names.get(provider, "client_id client_secret")):
            return refusal(missing)
        sandbox = saved.get("environment") == "sandbox"
        out["exchange"] = "refresh_token" if provider == "amazon" else "client_credentials"
        if provider == "amazon":
            out.update(address="https://api.amazon.com/auth/o2/token", headers={"x-amz-access-token": "{token}"})
            if saved.get("region"):
                out.update(to="https://sellingpartnerapi-" + saved["region"], **{"from": "https://sellingpartnerapi-na"})
        elif provider == "auth0":
            site = "https://" + saved["domain"]
            out.update(address=site + "/oauth/token", to=saved["domain"], audience=site + "/api/v2/", **{"from": "{domain}"})
        else:
            out["address"] = SIGN_IN[provider][sandbox]
        if provider in ("paypal", "ups"):
            out["style"] = "basic"
        if provider == "paypal" and sandbox:
            out.update(to="https://api-m.sandbox.paypal.com", **{"from": "https://api-m.paypal.com"})
        if test and provider not in ("paypal", "amazon"):
            # These have no small request to read. The sign-in itself proves the details.
            out["signed_in"] = True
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
    elif provider in ("woocommerce", "cloudinary", "mux", "freshdesk"):
        # The names of the details that go into the address and before the secret.
        place, user = {"woocommerce": ("site", "consumer_key"), "cloudinary": ("cloud_name", "key_id"),
                       "mux": ("", "key_id"), "freshdesk": ("subdomain", "")}[provider]
        if missing := absent(place + " " + user if place and user else place or user):
            return refusal(missing)
        out.update(headers={}, to=saved.get(place, ""), basic=saved.get(user, ""), **{"from": "{" + place + "}" if place else ""})
        if provider == "woocommerce":
            out["from"] = "https://{site}"
        if not user:
            # The key is the user name, and any password works.
            out.update(basic="{token}:X", secret="")
    elif provider == "plaid":
        if missing := absent("client_id"):
            return refusal(missing)
        out.update(headers={"PLAID-CLIENT-ID": saved["client_id"], "PLAID-SECRET": "{token}"},
                   body=dict(count=1, offset=0, country_codes=["US"]))
        if saved.get("environment") == "sandbox":
            out.update(to="https://sandbox.plaid.com", **{"from": "https://production.plaid.com"})
    elif provider in ("openweather", "mapbox"):
        # These services read the key only from the address.
        out.update(headers={}, key="appid" if provider == "openweather" else "access_token")
    elif provider == "gmaps":
        out.update(headers={"X-Goog-Api-Key": "{token}", "X-Goog-FieldMask": "places.id"}, body=dict(textQuery="London", pageSize=1))
    elif provider == "sendgrid":
        if saved.get("region") == "eu":
            out.update(to="https://api.eu.sendgrid.com", **{"from": "https://api.sendgrid.com"})
    elif provider == "easypost":
        # The key is the user name, and the password is empty.
        out.update(headers={}, basic="{token}:", secret="")
    elif provider == "shippo":
        out["headers"] = {"Authorization": "ShippoToken {token}"}
    elif provider == "bunny":
        out["headers"] = {"AccessKey": "{token}"}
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
    elif status == 403 and provider in ("aws", "datadog", "easypost", "r2") or status == 400 and test and provider in ("xai", "gemini", "resend", "plaid", "gmaps"):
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


# The first words and the usual port of each address.
DATABASES = dict(postgres=("postgres postgresql", 5432), mysql=("mysql", 3306), mongodb=("mongodb mongodb+srv", 27017),
                 redis=("redis rediss", 6379), kafka=("kafka kafka+ssl", 9092), rabbitmq=("amqp amqps", 5672),
                 memcached=("memcache memcache+tls", 11211))


def database_plan(e):
    """How to connect to a database, or why not. See databasePlan."""
    provider, scheme, encrypt, local = e["provider"], e["scheme"], e["encrypt"].lower(), e["local"]
    # RabbitMQ has no connection without a sign-in. An address without one means its first user, guest.
    login = e["login"] or provider == "rabbitmq"
    schemes, port = DATABASES.get(provider, ("", 0))

    def advice(key):
        return dict(advice=key, secure="", port=0, lookup=False)

    if not e["valid"] or scheme not in schemes.split():
        return advice("hub_database_address")
    if e["way"] not in ("", "DEFAULT", "SCRAM-SHA-1", "SCRAM-SHA-256"):
        return advice("hub_database_sign_in")
    off, on = encrypt in ("disable", "disabled", "false", "0"), encrypt in ("true", "1")
    if provider in ("postgres", "mysql"):
        secure = "none" if off else "start"
    elif provider == "mongodb":
        secure = "direct" if on or scheme == "mongodb+srv" and not off else "none"
    else:
        # A Kafka address has no word for encryption in most tools, so a password turns it on.
        named = scheme in ("rediss", "kafka+ssl", "amqps", "memcache+tls")
        secure = "direct" if named or provider == "kafka" and login and not local else "none"
    if secure == "none" and login and not local:
        return advice("hub_database_encrypt")
    return dict(advice="", secure=secure, port=5671 if scheme == "amqps" else port, lookup=scheme == "mongodb+srv")


def database_sign_in(e):
    """Which sign-in to use with a database, or a word for database_outcome. See databaseSignIn."""
    provider, wanted, tried, offered = e["provider"], e["wanted"], e["tried"], e["offered"].split(" ")

    def first(*ways):
        return next((x for x in ways if x in offered), "")

    way, advice = "", "sign_in"
    if provider == "postgres":
        way = first("SCRAM-SHA-256", "md5", "password")
    elif provider == "mysql":
        way = first("password", "caching_sha2_password", "mysql_native_password")
        # This server asks for the password itself when it does not remember it.
        if way == "password" and not e["encrypted"]:
            way, advice = "", "encrypt"
    elif provider == "mongodb":
        if wanted in ("", "DEFAULT"):
            way = first("SCRAM-SHA-256") or "SCRAM-SHA-1"
        elif wanted in ("SCRAM-SHA-1", "SCRAM-SHA-256"):
            way = wanted
    elif provider == "kafka":
        # Kafka names its ways only after a wrong guess, so there is one more try.
        if not tried:
            way = "SCRAM-SHA-512"
        elif tried == "SCRAM-SHA-512":
            way = first("SCRAM-SHA-256", "PLAIN")
    elif provider == "rabbitmq":
        way = first("PLAIN")
    elif provider == "memcached":
        # The text sign-in is a "set". A server without a sign-in would store the password, so ask for its version first.
        if wanted != "ascii":
            way = "PLAIN"
        elif not tried:
            way = "version"
        else:
            way, advice = "set" if first("CLIENT_ERROR") else "", "key"
    return dict(way=way, advice="" if way else advice)


DATABASE_STEPS = {
    "postgres encrypt S": "hello", "postgres hello R 0": "session", "postgres hello R 3": "sign in",
    "postgres hello R 5": "sign in", "postgres hello R 10": "sign in", "postgres password R 0": "session",
    "postgres first R 11": "answer", "postgres answer R 12": "check", "postgres check R 0": "session",
    "postgres session Z": "query", "postgres query Z": "done", "mysql sign in 0": "ping", "mysql sign in 254": "switch",
    "mysql sign in 1 3": "more", "mysql sign in 1 4": "password", "mysql password 0": "ping", "mysql ping 0": "done",
    "mongodb first ok": "answer", "mongodb answer ok": "check", "mongodb check done": "ping",
    "mongodb check more": "finish", "mongodb finish ok": "ping", "mongodb ping ok": "done", "mongodb list ok": "done",
    "redis select +": "ping", "redis ping +": "done", "kafka versions ok": "topics", "kafka topics ok": "done",
    "kafka plain 0": "done", "kafka first 0": "answer", "kafka answer 0": "check", "kafka check done": "done",
    "rabbitmq start": "hello", "rabbitmq hello 10 10": "sign in", "rabbitmq sign in 10 30": "open",
    "rabbitmq open 10 41": "close", "rabbitmq close 10 51": "done", "memcached plain 129 0": "done",
    "memcached set STORED": "version", "memcached version VERSION": "done",
}


def database_step(e):
    """What to do after a reply in the conversation with a database. See databaseStep."""
    provider, step, reply, login, encrypt = e["provider"], e["step"], e["reply"], e["login"], e["encrypt"]
    word, _, rest = reply.partition(" ")
    at, then = provider + " " + step, "select" if e["named"] else "ping"
    # The server refuses and says why.
    if (provider, word) in (("postgres", "E"), ("mysql", "255"), ("mongodb", "no")):
        return "refused " + rest
    if provider == "redis" and reply.startswith("-"):
        return "refused " + reply[1:]
    if provider == "rabbitmq" and reply.startswith("10 50 "):
        return "refused " + reply[6:]
    # A sign of life, or a note that needs no answer.
    if provider == "rabbitmq" and word == "8" or provider == "postgres" and step not in ("start", "encrypt") and word not in ("R", "Z"):
        return "more"
    # Nothing may arrive before encryption starts, or it could be someone else speaking.
    if encrypt and e["early"] and at in ("postgres encrypt", "mysql start"):
        return ""
    choices = {
        "postgres start": "encrypt" if encrypt else "hello",
        "mysql start": "sign in" if not encrypt else "encrypt" if reply == "able" else "refused unencrypted",
        "mongodb start": "hello",
        "redis start": "auth" if login else then,
        "kafka start": "handshake" if login else "versions",
        "kafka handshake": "sign in" if reply != "0" else "plain" if e["way"] == "PLAIN" else "first",
        "memcached start": "sign in" if login else "version",
    }
    if at in choices:
        return choices[at]
    if (at, reply) == ("mongodb hello", "ok"):
        return "sign in" if login else "list"
    if (at, reply) == ("redis auth", "+"):
        return then
    found = DATABASE_STEPS.get(at + (" " + reply if reply else ""))
    if found:
        return found
    if at == "postgres encrypt":
        return "refused unencrypted"
    if at in ("mysql sign in", "mysql password"):
        return "refused sign_in"
    # A server that wants a sign-in hangs up or answers with an error here.
    if at in ("kafka topics", "memcached set", "memcached version"):
        return "refused key"
    if at in ("kafka plain", "kafka first", "kafka answer"):
        return "refused " + reply
    return "refused " + rest if at == "memcached plain" and word == "129" else ""


REFUSED = {
    "hub_database_key": "postgres 28P01, postgres 28000, mysql 1045, mysql 1698, mongodb 13, mongodb 18, mongodb 8000, redis WRONGPASS, "
                        "redis NOAUTH, redis ERR invalid password, kafka 58, rabbitmq 403, memcached 8, memcached 32",
    "hub_database_name": "postgres 3D000, mysql 1049, redis ERR DB index, redis ERR invalid DB, rabbitmq 530",
    "hub_fail_permission": "postgres 42501, mysql 1044, redis NOPERM",
    "hub_fail_busy": "postgres 53300, mysql 1040",
}


def database_outcome(answer):
    """What a refusal means, such as "postgres 28P01". See databaseOutcome."""
    provider, _, code = answer.partition(" ")
    if code in ("unreachable", "sign_in", "certificate", "encrypt", "unencrypted", "private", "key"):
        return "hub_database_" + code
    if provider == "redis" and not code.startswith("ERR "):
        answer = "redis " + code.split(" ")[0]
    return next((key for key, known in REFUSED.items() if answer in known.split(", ")), "hub_database_refused")


def client_field(provider):
    """What a sign-in service calls the client ID. See clientField."""
    return "client_key" if provider == "tiktok" else "client_id"


def grant(status, token):
    """Whether a sign-in server granted a token, and the status to report when it did not. See connectorGrant."""
    success = 200 <= status < 300
    ok = success and token
    return dict(ok=ok, status=400 if success and not ok else status)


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


def callback_return(answer):
    """Where a browser goes after a provider sends it back, or "" to answer with JSON. See connectorReturn."""
    if not answer.startswith("GET oauth/"):
        return ""
    if answer.endswith("/callback 200"):
        return "/?oauth=connected#settings"
    return "/?oauth=connect#settings" if answer.endswith("/callback 400") else ""


def callback_company(provider, realm_id):
    """Whether a QuickBooks sign-in came back with a company ID."""
    return provider == "quickbooks" and isinstance(realm_id, str) and bool(re.fullmatch("[0-9]{1,32}", realm_id))
