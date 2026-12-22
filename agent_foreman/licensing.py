"""Optional Blasto Admin verification. No task scheduling or enforcement."""
import base64
import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


def _state(mode, status, valid=False, **fields):
    return dict({
        "ok": valid, "api_version": "1", "mode": mode, "valid": valid, "status": status,
        "plan": None, "is_comped": False, "is_trial": False, "trial_days_remaining": None,
        "expires_at": None, "entitlements": {}, "grace_until": None,
    }, **fields)


def _self_hosted():
    return _state("self_hosted", "active", True, plan="self_hosted", entitlements={
        "products": ["core", "vibe", "bots", "pulse"], "max_users": 0, "max_workers": 0,
        "max_bots": 0, "max_projects": 0, "storage_gb": 0, "shared_spaces": True, "ai_features": True,
    })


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


def _offline(key, secret):
    payload, signature = key.removeprefix("BLASTO-").split(".")
    expected = hmac.digest(secret.encode(), payload.encode("ascii"), "sha256")
    actual = bytes.fromhex(signature) if len(signature) == 64 else _decode(signature)
    if not hmac.compare_digest(expected, actual):
        raise ValueError("invalid signature")
    return json.loads(_decode(payload))


def _post(url, action, body):
    request = urllib.request.Request(url + "/api/licenses/" + action, json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        if exc.code < 500:
            return {"valid": False}
        raise


class LicenseManager:
    def __init__(self, state_dir=None):
        self.path = Path(state_dir) / "license.json" if state_dir else None
        self.cache = {}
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

    def status(self):
        return self._check()

    def activate(self, key):
        if not isinstance(key, str) or not key.strip():
            return _state("online", "missing_key")
        return self._check(key.strip())

    def redeem(self, code):
        url = os.getenv("BLASTO_ADMIN_URL", "").rstrip("/")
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

    def _check(self, candidate=None):
        url = os.getenv("BLASTO_ADMIN_URL", "").rstrip("/")
        configured = os.getenv("BLASTO_LICENSE_KEY", "").strip()
        secret = os.getenv("BLASTO_LICENSE_SIGNING_SECRET")
        scope = hashlib.sha256(json.dumps([url, configured]).encode()).hexdigest()
        saved = self.cache if self.cache.get("scope") == scope else {}
        key = candidate or saved.get("activated") or configured
        if not key:
            return _state("online", "missing_key") if url else _self_hosted()
        mode = "offline" if secret and key.startswith("BLASTO-") else "online"
        if mode == "online" and not url:
            return _state("offline", "unconfigured")
        now = time.time()
        record = {"scope": scope, "activated": candidate or saved.get("activated")}
        try:
            data = _offline(key, secret) if mode == "offline" else _post(url, "verify", {"license_key": key})
        except OSError:
            return self._grace(saved.get("state"), now) if not candidate else _state(mode, "unavailable")
        except (ValueError, TypeError):
            data = {"valid": False}

        try:
            state = _verified(data, mode, now)
            if mode == "online" and state["valid"]:
                hours = os.getenv("BLASTO_LICENSE_GRACE_HOURS", "168")
                until = now + 3600 * (int(hours) if hours.isdecimal() else 168)
                if data.get("grace_until") is not None:
                    until = min(until, _timestamp(data["grace_until"]))
                state["grace_until"] = datetime.fromtimestamp(until, timezone.utc).isoformat()
        except (ValueError, TypeError, AttributeError, OverflowError, OSError):
            state = _state(mode, "invalid")
        # A failed replacement never displaces a working key. A denial on refresh clears grace.
        if (state["valid"] or not candidate) and (mode == "online" or candidate):
            self._save(dict(record, state=state))
        return state

    @staticmethod
    def _grace(cached, now):
        try:
            if cached and cached.get("valid") and now < _timestamp(cached["grace_until"]):
                return dict(_verified(cached, "grace", now), grace_until=cached["grace_until"])
        except (KeyError, ValueError, TypeError, AttributeError, OverflowError, OSError):
            pass
        return _state("online", "unavailable")
