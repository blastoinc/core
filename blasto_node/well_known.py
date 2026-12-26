"""Public association files so password managers match this Core URL."""

import json
import os

APPLE_APPS = [
    "4A65AJT797.dev.blasto.botsApp",
    "4A65AJT797.dev.blasto.vibeApp",
    "4A65AJT797.dev.blasto.pulseMobile",
    "4A65AJT797.dev.blasto.command.center.mobile",
]
ANDROID_PACKAGES = [
    "dev.blasto.botsApp",
    "dev.blasto.vibeApp",
    "dev.blasto.pulseMobile",
    "dev.blasto.command.center.mobile",
]
PATHS = {
    "/.well-known/apple-app-site-association": "apple",
    "/.well-known/assetlinks.json": "android",
}


def _list(name, fallback):
    raw = os.getenv(name, "").strip()
    return [item.strip() for item in raw.split(",") if item.strip()] if raw else list(fallback)


def apple():
    return {"webcredentials": {"apps": _list("BLASTO_APPLE_APP_IDS", APPLE_APPS)}}


def android():
    packages = _list("BLASTO_ANDROID_PACKAGES", ANDROID_PACKAGES)
    prints = _list("BLASTO_ANDROID_SHA256", [])
    return [{
        "relation": ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
        "target": {"namespace": "android_app", "package_name": name, "sha256_cert_fingerprints": prints},
    } for name in packages]


def body(path):
    kind = PATHS.get(path)
    if kind == "apple":
        return json.dumps(apple(), separators=(",", ":"))
    if kind == "android":
        return json.dumps(android(), separators=(",", ":"))
    return None
