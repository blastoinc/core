"""Signed core-safety snapshots. Only verified envelopes enter the gateway store."""

import hashlib
import json
import os
import re
import tempfile
import threading
import time
from datetime import datetime
from http.client import HTTPConnection, HTTPSConnection
from pathlib import Path
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm

from .core_safety import _decode, _public_key
from .schedules import stamp

BASE = "/api/v1/core-safety/bundles/"
KINDS = ("hash-index", "rulepack")
IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}")


def setting(name):
    return (os.getenv("BLASTO_CORE_SAFETY_" + name) or os.getenv("CORE_SAFETY_" + name, "")).strip()


def encode(data):
    # The gateway signs JSON.stringify(payload), preserving property order.
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def check(valid):
    if not valid:
        raise ValueError


def timestamp(value):
    check(re.fullmatch(r"[0-9]{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z", value, re.ASCII))
    return datetime.fromisoformat(value[:-1] + "+00:00").timestamp()


def validate_entry(entry):
    check(isinstance(entry, dict) and entry.keys() <= {"algorithm", "digest", "match_id", "threshold"})
    check(IDENTIFIER.fullmatch(entry["match_id"]))
    algorithm, digest = entry["algorithm"], entry["digest"]
    check(algorithm in ("sha256", "pdq", "photodna"))
    size = 144 if algorithm == "photodna" else 32
    check(re.fullmatch(r"[0-9a-fA-F]+", digest) and len(digest) == 2 * size
          or size == 144 and re.fullmatch(r"[a-zA-Z0-9+/]{192}", digest))
    if "threshold" in entry:
        threshold = entry["threshold"]
        check(algorithm != "sha256" and type(threshold) is int and 0 <= threshold < size * 8)


def validate_rules(rules, helplines):
    check(isinstance(rules, list) and len(rules) <= 256 and isinstance(helplines, dict))
    for region, message in helplines.items():
        check(re.fullmatch(r"DEFAULT|[A-Z]{2,3}(?:-[A-Z]{2,3})?", region))
        check(isinstance(message, str) and message.strip() and len(message.encode("utf-16-le")) <= 4096)
    for rule in rules:
        check(isinstance(rule, dict) and rule.keys() == {"category", "pattern"})
        check(re.fullmatch(r"S[1-7]", rule["category"]))
        pattern = rule["pattern"]
        check(isinstance(pattern, str) and len(pattern.encode("utf-16-le")) <= 384)
        for branch in pattern.split("|"):
            check(re.fullmatch(r"(?:[\w .^$-]|\\[bswd.])+", branch)
                  and any(c.isalnum() for c in branch.replace("\\b", "")))


def verify(bundle, expected=None, *, stored=False):
    try:
        check(isinstance(bundle, dict) and bundle.keys() == {"payload", "signature"})
        payload = bundle["payload"]
        kind = payload["kind"]
        check(kind in KINDS and (expected is None or expected == kind))
        check(IDENTIFIER.fullmatch(payload["version"]))
        now = time.time()
        issued = timestamp(payload["issued_at"])
        check(issued <= now)
        if "expires_at" in payload:
            expires = timestamp(payload["expires_at"])
            check(expires > issued and (stored or expires > now))
        common = {"kind", "version", "issued_at", "expires_at"}
        if kind == "hash-index":
            check(payload.keys() <= common | {"provider", "entries"})
            check(payload["provider"] in ("hma", "ncmec", "thorn", "photodna", "custom"))
            check(isinstance(payload["entries"], list) and payload["entries"])
            for entry in payload["entries"]:
                validate_entry(entry)
        else:
            check(payload.keys() <= common | {"rules", "helplines"})
            validate_rules(payload["rules"], payload["helplines"])
        key = _public_key(setting("BUNDLE_PUBLIC_KEY") or setting("PUBLIC_KEY"))
        check(len(bundle["signature"]) == 86)
        key.verify(_decode(bundle["signature"]), encode(payload))
        return kind
    except (InvalidSignature, UnsupportedAlgorithm, TypeError, KeyError, AttributeError, RecursionError) as exc:
        raise ValueError from exc


def fetch(url, token=""):
    target = urlsplit(url)
    check(target.hostname and target.username is None and not target.fragment)
    check(target.scheme == "https" or target.scheme == "http" and target.hostname in ("localhost", "127.0.0.1", "::1"))
    connection = HTTPSConnection if target.scheme == "https" else HTTPConnection
    conn = connection(target.hostname, target.port, timeout=10)
    try:
        path = target.path or "/"
        headers = {"Authorization": "Bearer " + token} if token else {}
        conn.request("GET", path + ("?" + target.query if target.query else ""), headers=headers)
        response = conn.getresponse()
        check(200 <= response.status < 300)
        data = response.read(16_000_001)
        check(len(data) <= 16_000_000)
        return json.loads(data.decode())
    finally:
        conn.close()


def gateway_status(url):
    data = fetch(url.rstrip("/") + "/v1/bundles/status")
    check(isinstance(data, dict) and isinstance(data.get("offline_ready"), bool))
    result = {"offline_ready": data["offline_ready"]}
    keys = ("loaded", "version", "source", "last_verified_at", "provider", "hash_count", "rule_count", "helpline_count")
    for name in ("hash_index", "rulepack"):
        if isinstance(data.get(name), dict):
            result[name] = {k: v for k, v in data[name].items() if k in keys and not isinstance(v, (dict, list))}
    return result


def write(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    try:
        with temp:
            temp.write(encode(data))
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
    finally:
        Path(temp.name).unlink(missing_ok=True)


def checksum(records):
    return hashlib.sha256(encode(records)).hexdigest()


class Bundles:
    def __init__(self, root):
        directory = Path(setting("BUNDLE_DIR") or root / "core-safety")
        self.store = directory / "bundles.json"
        self.history = directory / "sync.json"
        self.lock = threading.Lock()
        self.sync_lock = threading.Lock()
        self.feeds = {k: url for k, url in zip(KINDS, (setting("HASH_FEED_URL"), setting("RULEPACK_FEED_URL"))) if url}
        interval = setting("SYNC_INTERVAL_SECONDS")
        self.interval = max(60, int(interval)) if re.fullmatch("[0-9]{1,10}", interval) else 21600

    def records(self):
        if not self.store.exists():
            return {}
        snapshot = json.loads(self.store.read_bytes())
        records = snapshot["records"]
        check(checksum(records) == snapshot["integrity"])
        for kind, record in records.items():
            check(record["source"] in ("sync", "airgap-import"))
            timestamp(record["last_verified_at"])
            verify(record["bundle"], kind, stored=True)
        return records

    def install(self, bundle, expected=None):
        with self.lock:
            kind = verify(bundle, expected)
            records = self.records()
            if kind in records:
                old = records[kind]["bundle"]["payload"]
                check(timestamp(bundle["payload"]["issued_at"]) >= timestamp(old["issued_at"]))
            records[kind] = dict(bundle=bundle, source="sync" if expected else "airgap-import",
                                 last_verified_at=stamp(time.time()))
            write(self.store, dict(records=records, integrity=checksum(records)))

    def attempts(self):
        try:
            data = json.loads(self.history.read_bytes())
            check(isinstance(data, dict))
            for kind, attempt in data.items():
                check(kind in KINDS and isinstance(attempt, dict))
                check(attempt.keys() == {"last_sync_attempt_at", "last_sync_error"})
                timestamp(attempt["last_sync_attempt_at"])
                check(attempt["last_sync_error"] in (None, "invalid_bundle", "feed_unavailable", "storage_error"))
            return data
        except (OSError, TypeError, ValueError):
            return {}

    def deadline(self, attempts):
        if not self.feeds:
            return None
        return min((timestamp(attempts[k]["last_sync_attempt_at"]) + self.interval
                    if k in attempts else time.time()) for k in self.feeds)

    def sync(self, scheduled=False):
        if not self.feeds:
            return
        with self.sync_lock:
            attempts = self.attempts()
            if scheduled and self.deadline(attempts) > time.time():
                return
            for kind, url in self.feeds.items():
                attempt = dict(last_sync_attempt_at=stamp(time.time()), last_sync_error=None)
                try:
                    bundle = fetch(url, setting("FEED_TOKEN"))
                except Exception:
                    attempt["last_sync_error"] = "feed_unavailable"
                else:
                    try:
                        self.install(bundle, kind)
                    except ValueError:
                        attempt["last_sync_error"] = "invalid_bundle"
                    except Exception:
                        attempt["last_sync_error"] = "storage_error"
                attempts[kind] = attempt
            write(self.history, attempts)

    def status(self):
        attempts = self.attempts()
        deadline = self.deadline(attempts)
        result = dict(ok=True, api_version="v1", schedule=dict(enabled=bool(self.feeds), feeds=list(self.feeds),
                      interval_seconds=self.interval, next_sync_at=stamp(deadline) if deadline else None),
                      last_sync_error=None, offline_ready=True)
        try:
            records = self.records()
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            records = {}
            result["last_sync_error"] = "storage_error"
        for kind in KINDS:
            record = records.get(kind, {})
            p = record.get("bundle", {}).get("payload", {})
            ready = bool(p) and ("expires_at" not in p or timestamp(p["expires_at"]) > time.time())
            info = dict(loaded=ready, offline_ready=ready, version=p.get("version"), issued_at=p.get("issued_at"),
                        expires_at=p.get("expires_at"), last_verified_at=record.get("last_verified_at"),
                        source="online-sync" if record.get("source") == "sync" else record.get("source"),
                        last_sync_attempt_at=None, last_sync_error=None)
            info.update(attempts.get(kind, {}))
            if kind == "hash-index":
                info.update(provider=p.get("provider"), hash_count=len(p.get("entries", [])))
            else:
                info.update(rule_count=len(p.get("rules", [])), helpline_count=len(p.get("helplines", {})))
            result[kind.replace("-", "_")] = info
            result["offline_ready"] &= ready
            result["last_sync_error"] = result["last_sync_error"] or info["last_sync_error"]
        gateway = setting("GATEWAY_URL")
        if gateway:
            try:
                result["gateway"] = gateway_status(gateway)
            except Exception:
                result["gateway"] = None
        return result
