"""Signed Blasto entitlements and online payment checks."""
import base64
import hashlib
import json
import math
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def _state(mode, status, valid=False, **fields):
    return dict({
        "ok": valid, "api_version": "1", "mode": mode, "valid": valid, "status": status,
        "plan": None, "is_comped": False, "is_trial": False, "trial_days_remaining": None,
        "expires_at": None, "entitlements": {}, "grace_until": None,
    }, **fields)


def admin_url():
    return (os.getenv("ADMIN_PUBLIC_URL") or os.getenv("BLASTO_ADMIN_URL") or "https://admin.blasto.dev").rstrip("/")


def suspended(state):
    return dict(state, status="suspended_unpaid", code="LICENSE_SUSPENDED", renewUrl=admin_url() + "/renew")


def _timestamp(value):
    if type(value) in (int, float):
        return value
    date = datetime.fromisoformat(value)
    return (date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp()


def _verified(data, mode, now):
    claims = data.get("license", data)
    status = claims.get("status", "active")
    active = status in ("active", "trial", "trialing", "comped")
    confirmed = data.get("valid", claims.get("valid", mode == "offline"))
    valid = active and data.get("ok", True) is True and confirmed is True and claims.get("valid", True) is True
    state = _state(mode, "invalid" if active and not valid else status, valid)
    for field in ("plan", "is_comped", "is_trial", "trial_days_remaining", "entitlements", "expires_at"):
        if field in claims:
            state[field] = claims[field]
    expiry = claims.get("expires_at", claims.get("exp"))
    state["expires_at"] = expiry
    if expiry is not None:
        left = _timestamp(expiry) - now
        if state["is_trial"]:
            state["trial_days_remaining"] = max(0, -int(-left // 86400))
        if left <= 0:
            state.update(valid=False, ok=False, status="expired")
    return state


def _decode(s):
    return base64.b64decode(s + "=" * (-len(s) % 4), altchars=b"-_", validate=True)


def _manifest(key, public, now):
    payload, signature = key.removeprefix("BLASTO-").split(".")
    Ed25519PublicKey.from_public_bytes(_decode(public)).verify(_decode(signature), payload.encode("ascii"))
    data = json.loads(_decode(payload))
    state = _verified(data, "offline", now)
    if not state["valid"] or not math.isfinite(_timestamp(state["expires_at"])):
        raise ValueError()
    return state


def _post(url, action, body):
    from .fleet import NoRedirect
    if not url.startswith("https://"):
        raise ValueError()
    request = urllib.request.Request(url + "/api/licenses/" + action, json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=5) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        if exc.code < 500:
            return {"valid": False}
        raise


class LicenseManager:
    def __init__(self, state_dir=None):
        self.path = Path(state_dir) / "license.json" if state_dir else None
        self.cache = {}
        self.lock = threading.RLock()
        if self.path:
            try:
                saved = json.loads(self.path.read_text())
                if isinstance(saved, dict):
                    self.cache = saved
            except (OSError, ValueError):
                pass

    def _save(self, record):
        self.cache = record
        if self.path:
            temp = self.path.with_suffix("." + os.urandom(8).hex())
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as f:
                    json.dump(record, f)
                temp.replace(self.path)
            except OSError:
                # Read-only state directories can still use the process cache.
                try:
                    temp.unlink(missing_ok=True)
                except OSError:
                    pass

    def status(self, *, periodic=False):
        with self.lock:
            state = self._check(periodic=periodic)
            return state if state["valid"] else suspended(state)

    def activate(self, key):
        if not isinstance(key, str) or not key.strip():
            return _state("online", "missing_key")
        with self.lock:
            return self._check(key.strip())

    def redeem(self, code):
        url = admin_url()
        if not url or not isinstance(code, str) or not code.strip():
            return _state("online", "missing_code" if url else "admin_not_configured")
        try:
            result = _post(url, "redeem", {"code": code.strip()})
            if result.get("ok", True) and result.get("valid", True):
                key = result.get("license_key") or result.get("key")
                if key:
                    return self.activate(key)
        except OSError:
            return _state("online", "unavailable")
        except (ValueError, AttributeError):
            pass
        return _state("online", "invalid_code")

    def _check(self, candidate=None, periodic=False):
        url = admin_url()
        configured = os.getenv("BLASTO_LICENSE_KEY", "").strip()
        public = os.getenv("LICENSE_ED25519_PUBLIC_KEY", "")
        hours = os.getenv("LICENSE_OFFLINE_GRACE_HOURS", os.getenv("BLASTO_LICENSE_GRACE_HOURS", "72"))
        scope = hashlib.sha256(json.dumps([url, configured, public, hours]).encode()).hexdigest()
        saved = self.cache if self.cache.get("scope") == scope else {}
        key = candidate or saved.get("activated") or configured
        now = time.time()
        invalid = _state("online", "invalid")
        try:
            if not url.startswith("https://") or not hours.isdecimal():
                return invalid
            state = _manifest(key, public, now)
            until = min(saved.get("until", 0), saved.get("checked", 0) + int(hours) * 3600)
            cached = not candidate and saved.get("checked", 0) <= now < until
            if cached and periodic and now - saved["checked"] < 60:
                return dict(state, mode="online", grace_until=saved["deadline"])
            try:
                data = _post(url, "verify", {"license_key": key})
            except OSError:
                now = time.time()
                if cached and now < until:
                    return dict(state, mode="grace", grace_until=saved["deadline"])
                return invalid
            now = time.time()
            confirmation = _verified(data, "online", now)
            if not confirmation["valid"] or now >= _timestamp(state["expires_at"]):
                raise ValueError()
            until = min(now + int(hours) * 3600, _timestamp(state["expires_at"]))
            if confirmation["expires_at"] is not None:
                until = min(until, _timestamp(confirmation["expires_at"]))
            if data.get("grace_until") is not None:
                until = min(until, _timestamp(data["grace_until"]))
            deadline = datetime.fromtimestamp(until, timezone.utc).isoformat()
            self._save(dict(scope=scope, activated=candidate or saved.get("activated"),
                            checked=now, until=until, deadline=deadline))
            return dict(state, mode="online", grace_until=deadline)
        except (InvalidSignature, ValueError, AttributeError, TypeError, OverflowError, OSError):
            if saved.get("checked") and (not candidate or candidate == (saved.get("activated") or configured)):
                self._save(dict(scope=scope, activated=saved.get("activated")))
            return invalid
