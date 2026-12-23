"""Optional verification at the HTTP boundary, before authentication or routing."""

import base64
import hashlib
import json
import os
import re
import threading
import time

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def required_key():
    key = (os.getenv("BLASTO_CORE_SAFETY_PUBLIC_KEY") or os.getenv("CORE_SAFETY_PUBLIC_KEY", "")).strip()
    flag = (os.getenv("BLASTO_CORE_SAFETY_REQUIRED") or os.getenv("CORE_SAFETY_REQUIRED", "")).strip().lower()
    if flag in ("false", "0") or (not key and flag not in ("true", "1")):
        return None
    return key


def _encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _decode(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ValueError
    data = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if _encode(data) != value:
        raise ValueError
    return data


def _public_key(value):
    if value.startswith("-----BEGIN PUBLIC KEY-----"):
        key = serialization.load_pem_public_key(value.encode())
        if not isinstance(key, Ed25519PublicKey):
            raise ValueError
        return key
    if value.startswith("{"):
        jwk = json.loads(value)
        if jwk["kty"] != "OKP" or jwk["crv"] != "Ed25519" or "d" in jwk:
            raise ValueError
        value = jwk["x"]
    return Ed25519PublicKey.from_public_bytes(_decode(value))


_MAX_NONCES = 65536
_seen = {}
_lock = threading.Lock()
_last_cleanup = 0


def _consume(nonce, issued, expiry):
    global _last_cleanup
    with _lock:
        now = int(time.time())
        if not issued <= now < expiry:
            return False
        if now != _last_cleanup:
            for name in [name for name, end in _seen.items() if end <= now]:
                del _seen[name]
            _last_cleanup = now
        # Never evict live entries to admit a new request.
        if nonce in _seen or len(_seen) >= _MAX_NONCES:
            return False
        _seen[nonce] = expiry
        return True


def verify(key, token, method, path, body):
    try:
        head, payload, signature = token.split(".")
        public = _public_key(key)
        public.verify(_decode(signature), f"{head}.{payload}".encode())
        header = json.loads(_decode(head))
        raw = public.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        if header != {"alg": "EdDSA", "typ": "JWT", "kid": _encode(raw)}:
            return False
        c = json.loads(_decode(payload))
        return (
            c["method"] == method and c["path"] == path
            and c["body_hash"] == _encode(hashlib.sha256(body).digest())
            and type(c["iat"]) is int and type(c["exp"]) is int and c["exp"] == c["iat"] + 60
            and isinstance(c["screened"], bool) and c["path_type"] == ("screened" if c["screened"] else "fast")
            and c["decision"] in ("allow", "shadow_log")
            and isinstance(c["categories"], list) and all(isinstance(x, str) for x in c["categories"])
            and all(isinstance(c[k], str) and c[k].strip() for k in ("decision_id", "nonce"))
            and _consume(c["nonce"], c["iat"], c["exp"])
        )
    except (InvalidSignature, UnsupportedAlgorithm, ValueError, TypeError, KeyError, RecursionError):
        return False
