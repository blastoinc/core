"""Project verified license state and live app grants into public destinations."""
import ipaddress
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from .rbac import app_access

ROOT = Path(__file__).parent
APPS = json.loads((ROOT / "switcher.json").read_text())
ICONS = {"/repo-icons/" + app["id"] + ".svg": (ROOT / "repo-icons" / (app["id"] + ".svg")).read_bytes().decode()
         for app in APPS}
SIBLING_HOST = {"command-center": "command", "core": "core", "vibe": "vibe",
                "pulse": "pulse", "bots": "bots", "admin": "admin"}


def origin(value, local):
    if not isinstance(value, str) or not re.fullmatch(
            r"https?://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?/?", value):
        return None
    try:
        url = urlsplit(value)
        host, port = url.hostname, url.port
        if not host or port == 0 or len(host) > 253:
            return None
        if url.scheme == "http" and not (local and host in ("localhost", "127.0.0.1")):
            return None
        if ":" in host or re.fullmatch(r"(?:[0-9]+|0x[a-f0-9]+)", host.split(".")[-1]):
            ip = ipaddress.ip_address(host)
            if ip.is_unspecified:
                return None
            host = f"[{ip}]" if ip.version == 6 else str(ip)
        elif any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                 or label in ("invalid", "placeholder", "changeme", "your-domain", "example")
                 for label in host.split(".")):
            return None
        suffix = "" if port in (None, 443 if url.scheme == "https" else 80) else f":{port}"
        return f"{url.scheme}://{host}{suffix}"
    except ValueError:
        return None


def sibling_origin(host, key):
    if not isinstance(host, str) or not host:
        return None
    name = host.split(":")[0].lower()
    prefix = SIBLING_HOST.get(key)
    if not prefix:
        return None
    if name == "dev.blasto.dev" or name.endswith(".dev.blasto.dev"):
        return origin(f"https://{prefix}.dev.blasto.dev", False)
    if name == "blasto.dev" or name.endswith(".blasto.dev"):
        return origin(f"https://{prefix}.blasto.dev", False)
    return None


def switcher(state, user, env, host=None):
    apps = []
    if state.get("valid") and state.get("status") in ("active", "grace") and user and user["active"]:
        ent = state["entitlements"]
        urls = ent.get("instance_urls")
        scopes = [app_access(user, key)["scopes"] for key in ("core", "command_center")]
        limits = [ent.get("products"), *(s["product_scopes"] for s in scopes if "product_scopes" in s)]
        admin = app_access(user, "admin")
        operator = admin["role"] in ("admin", "operator") or any(
            p in admin["permissions"] for p in ("admin:read", "admin:operate", "admin:admin"))
        for app in APPS:
            key = app["id"]
            if key == "admin":
                if not operator:
                    continue
            elif not all(isinstance(items, list) and ("*" in items or key in items) for items in limits):
                continue
            prefix = key.upper().replace("-", "_")
            value = env.get(prefix + "_PUBLIC_URL")
            if key == "core":
                value = value or env.get("BLASTO_PUBLIC_URL") or env.get("FOREMAN_PUBLIC_URL")
            if key != "admin":
                value = value or env.get(prefix + "_URL")
            if key == "core":
                value = value or env.get("CORE_SSO_URL")
            overridden = isinstance(urls, dict) and key in urls
            if overridden:
                value = urls.get(key)
            url = origin(value, env.get("BLASTO_LOCAL_MODE") == "true")
            if not url and not overridden and value in (None, ""):
                url = sibling_origin(host, key)
            if url:
                apps.append(dict(app, web_url=url))
    revision = 2166136261
    for byte in json.dumps(apps, separators=(",", ":")).encode():
        revision = ((revision ^ byte) * 16777619) & 0xffffffff
    return dict(api_version="1", switcher=dict(current_app="core", revision=revision, entitled_apps=apps))
