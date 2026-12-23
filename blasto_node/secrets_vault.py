"""Private workspace records and public credential projections."""

import base64
import hashlib
import hmac
import json
import os
import time
import uuid
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def seal(key, value, context):
    nonce = os.urandom(12)
    return base64.b64encode(
        nonce
        + AESGCM(hashlib.sha256(key.encode()).digest()).encrypt(
            nonce, json.dumps(value, allow_nan=False).encode(), context.encode()
        )
    ).decode()


def unseal(key, value, context):
    raw = base64.b64decode(value)
    return json.loads(
        AESGCM(hashlib.sha256(key.encode()).digest()).decrypt(
            raw[:12], raw[12:], context.encode()
        )
    )


def totp(secret, timestamp=None):
    if secret.startswith("otpauth://"):
        secret = parse_qs(urlsplit(secret).query)["secret"][0]
    seed = "".join(secret.split()).rstrip("=")
    key = base64.b32decode(seed + "=" * (-len(seed) % 8), casefold=True)
    if not key:
        raise ValueError()
    counter = int(time.time() if timestamp is None else timestamp) // 30
    digest = hmac.digest(key, counter.to_bytes(8, "big"), "sha1")
    offset = digest[-1] & 15
    return f"{(int.from_bytes(digest[offset : offset + 4], 'big') & 0x7FFFFFFF) % 1000000:06d}"


def host(url):
    return (urlsplit(url if "://" in url else "//" + url).hostname or "").rstrip(".")


def matches(item, url):
    name = host(url)
    return any(
        d and (name == d or name.endswith("." + d))
        for d in map(host, item.get("domains", []) + item.get("urls", []))
    )


def metadata(item):
    public = {
        k: item.get(k, "")
        for k in (
            "id",
            "label",
            "kind",
            "domains",
            "urls",
            "username",
            "workspace",
            "updated_at",
        )
    }
    return dict(
        public,
        provider="core_secrets",
        has_password=bool(item.get("password")),
        has_totp=bool(item.get("totp_secret")),
    )


def vault(items, method, path, b, q, workspace, now):
    if method == "GET":

        def include(i):
            if q.get("kind") and i["kind"] != q["kind"]:
                return False
            if q.get("query", "").lower() not in json.dumps(metadata(i)).lower():
                return False
            if path == "secrets":
                return True
            app = q.get("app", "").lower()
            return i["kind"] == "login" and (
                matches(i, q.get("url") or q.get("domain", ""))
                or (app and app in (i["label"].lower(), i.get("app_name", "").lower()))
            )

        result = [metadata(i) for i in items.values() if include(i)]
        return (
            {"secrets": result, "matches": result}
            if path.endswith("/match")
            else {"secrets": result}
        )
    if method == "DELETE":
        del items[path.split("/")[1]]
        return {}
    id = b.get("id") or "core-" + uuid.uuid4().hex
    old = items[id] if b.get("id") else {}
    item = {**old, **b, "id": id, "updated_at": now, "workspace": workspace}
    if item["kind"] not in ("login", "api_key", "note") or not item["label"].strip():
        raise ValueError()
    for k in ("urls", "domains"):
        if not isinstance(item.setdefault(k, []), list) or not all(
            isinstance(v, str) for v in item[k]
        ):
            raise ValueError()
    items[id] = item
    return {"secret": metadata(item)}
