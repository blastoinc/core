"""Signed Blasto entitlements and online payment checks."""
import base64
import hashlib
import http.client
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import Future
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.serialization import load_der_public_key
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .free_premium import license_claim, machine_hash_ok


CLOCK_SKEW_SECONDS = 300
FREE_PLAN = "free"
FREE_ENTITLEMENTS = {"max_workers": 1, "max_users": 1, "max_projects": 1}


def _state(mode, status, valid=False, **fields):
    return dict({
        "ok": valid, "api_version": "1", "mode": mode, "valid": valid, "status": status,
        "plan": None, "is_comped": False, "is_trial": False, "trial_days_remaining": None,
        "expires_at": None, "entitlements": {}, "grace_until": None,
    }, **fields)


def admin_url():
    return (os.getenv("ADMIN_PUBLIC_URL") or os.getenv("BLASTO_ADMIN_URL") or "https://admin.blasto.dev").rstrip("/")


def _machine_hash():
    from .fleet import machine_hash
    digest = machine_hash()
    return digest if machine_hash_ok(digest) else None


def suspended(state):
    return dict(state, status="suspended_unpaid", code="LICENSE_SUSPENDED", renewUrl=state.get("renewUrl") or admin_url() + "/renew")


def worker_capacity(entitlements):
    """Return max_workers when it is a positive integer; otherwise 0 (no cap)."""
    value = (entitlements or {}).get("max_workers")
    return value if type(value) is int and value > 0 else 0


def _products(claims):
    entitlements = claims.get("entitlements") if isinstance(claims.get("entitlements"), dict) else {}
    products = entitlements.get("products")
    if claims.get("plan") == FREE_PLAN:
        if not isinstance(products, list):
            products = []
        if "core" not in products and "*" not in products:
            products = [*products, "core"]
        claims = dict(claims, entitlements=dict(entitlements, products=products))
    return claims


def apply_free(state):
    """Permanent Blasto Free: Core included, one user, one project, one worker."""
    entitlements = dict(state.get("entitlements") or {})
    products = list(entitlements.get("products") or [])
    if "core" not in products and "*" not in products:
        products.append("core")
    entitlements["products"] = products
    entitlements.update(FREE_ENTITLEMENTS)
    return dict(state, plan=FREE_PLAN, is_trial=False, trial_days_remaining=None,
                entitlements=entitlements, expires_at=None)


def trial_to_free(claims, now):
    expiry = claims.get("expires_at")
    products = (claims.get("entitlements") or {}).get("products") if isinstance(claims.get("entitlements"), dict) else None
    if not isinstance(products, list):
        products = []
    hours = claims.get("offlineGraceHours")
    try:
        due = _timestamp(claims["nextCheckInAt"])
    except (KeyError, TypeError, ValueError, AttributeError):
        return False
    if type(hours) not in (int, float) or not math.isfinite(hours) or hours < 0:
        return False
    return (claims.get("is_trial") is True and expiry is not None and now >= _timestamp(expiry)
            and claims.get("access") == "active" and claims.get("state") in ("active", "grace")
            and now < due + hours * 3600
            and ("core" in products or "*" in products or claims.get("plan") == FREE_PLAN))


def _timestamp(value):
    date = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp()


def _decode(s):
    return base64.b64decode(s + "=" * (-len(s) % 4), altchars=b"-_", validate=True)


def _manifest(signed, public, tenant, now, denied=False):
    if not re.fullmatch(r"[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+", signed):
        raise ValueError()
    payload, signature = signed.split(".")
    verifier = load_der_public_key(_decode(public))
    if not isinstance(verifier, Ed25519PublicKey):
        raise ValueError()
    sig = _decode(signature)
    if base64.urlsafe_b64encode(sig).rstrip(b"=") != signature.encode():
        raise ValueError()
    verifier.verify(sig, payload.encode())
    claims = _products(json.loads(_decode(payload).decode()))
    products = claims.get("entitlements", {}).get("products")
    hours = claims.get("offlineGraceHours")
    if ((tenant and claims.get("tenant_id") != tenant) or
            not isinstance(products, list) or not ("core" in products or "*" in products) or
            type(hours) not in (int, float) or not math.isfinite(hours) or hours < 0):
        raise ValueError()
    due = _timestamp(claims["nextCheckInAt"])
    expiry = claims["expires_at"]
    limit = due + hours * 3600
    if expiry is not None:
        limit = min(limit, _timestamp(expiry))
    issued_ok = _timestamp(claims["issuedAt"]) <= now + CLOCK_SKEW_SECONDS
    converted = trial_to_free(claims, now) and issued_ok
    valid = converted or (not denied and claims.get("access") == "active" and
             claims.get("state") in ("active", "grace") and
             issued_ok and now < limit)
    status = ("active" if now < due or converted else "grace") if valid else "suspended_unpaid"
    state = _state("online", status, valid, expires_at=expiry)
    for field in ("plan", "is_comped", "is_trial", "trial_days_remaining", "entitlements", "renewUrl"):
        if field in claims:
            state[field] = claims[field]
    if converted or state.get("plan") == FREE_PLAN:
        state = apply_free(state)
        if converted:
            state["valid"] = True
            state["ok"] = True
            state["status"] = "active"
            limit = max(limit, due + hours * 3600)
    elif state["is_trial"] and expiry is not None:
        state["trial_days_remaining"] = max(0, math.ceil((_timestamp(expiry) - now) / 86400))
    return state, limit


def _post(url, action, body):
    from .fleet import NoRedirect
    if not url.startswith("https://"):
        raise ValueError()
    path = "/api/v1/licenses/checkin" if action == "checkin" else "/api/licenses/" + action
    request = urllib.request.Request(url + path, json.dumps(body).encode(),
                                     {"Content-Type": "application/json"})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=5) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as exc:
        try:
            payload = json.loads(exc.read())
        except (OSError, ValueError, http.client.HTTPException):
            payload = {}
        if isinstance(payload, dict) and license_claim(payload.get("code")):
            return {"ok": False, "code": payload.get("code")}
        if exc.code == 402 and action == "checkin":
            return {"ok": False, "signed": payload.get("signed") if isinstance(payload, dict) else None}
        if 300 <= exc.code < 400 or exc.code in (408, 429) or exc.code >= 500:
            raise
        return {"valid": False}
    except http.client.HTTPException as exc:
        raise OSError() from exc


class LicenseManager:
    def __init__(self, state_dir=None):
        self.path = Path(state_dir) / "license.json" if state_dir else None
        self.cache = {}
        self.lock = threading.RLock()
        self.flight, self.flight_lock = None, threading.Lock()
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
        if not periodic:
            return self._status(False)
        # Requests that arrive during a check-in share it. In a queue, each would wait for its own Admin timeout.
        with self.flight_lock:
            flight, leads = self.flight, self.flight is None
            if leads:
                flight = self.flight = Future()
        if not leads:
            return dict(flight.result())
        try:
            state = self._status(True)
            flight.set_result(state)
            return dict(state)
        except BaseException as exc:
            flight.set_exception(exc)
            raise
        finally:
            with self.flight_lock:
                self.flight = None

    def _status(self, periodic):
        with self.lock:
            state = self._check(periodic=periodic)
            if state["status"] == "unavailable":
                return dict(state, code="LICENSE_UNAVAILABLE")
            if state.get("code") in ("MACHINE_ALREADY_CLAIMED", "MACHINE_TRANSFER_COOLDOWN"):
                return state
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
        tenant = os.getenv("LICENSE_TENANT_ID", "").strip()
        scope = hashlib.sha256(json.dumps([url, configured, public, hours, tenant]).encode()).hexdigest()
        saved = self.cache if self.cache.get("scope") == scope else {}
        key = candidate or saved.get("activated") or configured
        now = time.time()
        invalid = _state("online", "invalid")
        try:
            if not key or not public or not url.startswith("https://") or not hours.isdecimal():
                return invalid
            checked = saved.get("checked", 0)
            until = checked + int(hours) * 3600
            cached = not candidate and checked <= now + CLOCK_SKEW_SECONDS and now < until and saved.get("signed")
            mode = "online"
            data = None
            if not (cached and periodic and now - checked < 60):
                body = {"license_key": key}
                if tenant:
                    body["tenant_id"] = tenant
                digest = _machine_hash()
                if digest:
                    body["machine_hash"] = digest
                try:
                    data = _post(url, "checkin", body) or {}
                except OSError:
                    mode = "grace"
                    invalid = _state("online", "unavailable")
            now = time.time()
            claimed = license_claim((data or {}).get("code") if isinstance(data, dict) else None)
            if claimed:
                if not candidate and "checked" in saved:
                    self._save(dict(scope=scope, activated=saved.get("activated")))
                return _state("online", claimed["status"], False, code=claimed["code"])
            if data is None:
                if not cached or checked > now + CLOCK_SKEW_SECONDS or now >= until:
                    return invalid
                state, limit = _manifest(saved["signed"], public, tenant, now)
                if not state["valid"]:
                    return invalid
                state["mode"] = mode
            else:
                state, limit = _manifest(data["signed"], public, tenant, now, data.get("ok") is False)
                if not state["valid"]:
                    invalid = suspended(state)
                    raise ValueError()
                until = now + int(hours) * 3600
            deadline = datetime.fromtimestamp(min(until, limit), timezone.utc).isoformat()
            if data is not None:
                self._save(dict(scope=scope, activated=candidate or saved.get("activated"),
                                checked=now, signed=data["signed"]))
            return dict(state, grace_until=deadline)
        except (InvalidSignature, UnsupportedAlgorithm, KeyError, ValueError, AttributeError,
                TypeError, OverflowError, OSError):
            if (invalid["status"] != "unavailable" and "checked" in saved and
                    (not candidate or candidate == (saved.get("activated") or configured))):
                self._save(dict(scope=scope, activated=saved.get("activated")))
            return invalid
