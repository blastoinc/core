"""Request signatures that need key material, matching cloudflare/src/signing.ts."""

import base64
import hashlib
import hmac
import json
import re
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit


def aws_headers(address, service, region, keys, now=None):
    """AWS Signature Version 4 headers for a GET request without a body. The query must already be sorted and encoded."""
    url = urlsplit(address)
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y%m%dT%H%M%SZ")
    scope = "/".join((stamp[:8], region, service, "aws4_request"))
    signed = {"host": url.netloc, "x-amz-date": stamp}
    if service == "s3":
        # Storage also wants the hash of the body, in alphabetical order with the others.
        signed = {"host": url.netloc, "x-amz-content-sha256": hashlib.sha256(b"").hexdigest(), "x-amz-date": stamp}
    if keys.get("session_token"):
        signed["x-amz-security-token"] = keys["session_token"]
    names = ";".join(signed)
    request = "\n".join(["GET", url.path or "/", url.query, *(f"{k}:{v}" for k, v in signed.items()), "", names,
                         hashlib.sha256(b"").hexdigest()])
    key = ("AWS4" + keys["secret_access_key"]).encode()
    for step in scope.split("/"):
        key = hmac.digest(key, step.encode(), "sha256")
    text = "\n".join(("AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(request.encode()).hexdigest()))
    signature = hmac.new(key, text.encode(), "sha256").hexdigest()
    del signed["host"]
    return signed | {"Authorization": f"AWS4-HMAC-SHA256 Credential={keys['access_key_id']}/{scope}, "
                                      f"SignedHeaders={names}, Signature={signature}"}


def service_account(text):
    """The service account in a pasted key file, and what the file has. The plan rule decides whether that is enough."""
    try:
        account = json.loads(text)
    except (TypeError, ValueError):
        account = None
    account = account if isinstance(account, dict) else {}
    email, key = account.get("client_email"), account.get("private_key")
    return account, dict(client_email=isinstance(email, str) and bool(email), private_key=isinstance(key, str),
                         pem=isinstance(key, str) and "PRIVATE KEY" in key)


def google_assertion(account, scope, audience, now=None):
    """A Google service account assertion: a JWT signed with RS256 and valid for an hour."""
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding

    key = serialization.load_pem_private_key(account["private_key"].encode(), None)
    iat = int(time.time() if now is None else now)

    def part(value):
        raw = value if isinstance(value, bytes) else json.dumps(value, separators=(",", ":")).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    head = {"alg": "RS256", "typ": "JWT"}
    if account.get("private_key_id"):
        head["kid"] = account["private_key_id"]
    unsigned = part(head) + "." + part(dict(iss=account["client_email"], scope=scope, aud=audience, iat=iat, exp=iat + 3600))
    return unsigned + "." + part(key.sign(unsigned.encode(), padding.PKCS1v15(), hashes.SHA256()))


def apple_key(pem):
    """The P-256 key in a file from Apple or openssl."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    block = re.search("-----BEGIN (EC )?PRIVATE KEY-----.*?-----END (EC )?PRIVATE KEY-----", pem, re.S)[0]
    key = serialization.load_pem_private_key(block.encode(), None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("not a P-256 key")
    return key


def ecdsa(key, text):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec

    return key.sign(text.encode(), ec.ECDSA(hashes.SHA256()))


def apple_token(pem, key_id, issuer, audience=None, bundle=None, now=None):
    """A JWT for an Apple service, signed with ES256. The App Store also wants an audience, a bundle and an end within an hour."""
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    def part(value):
        raw = value if isinstance(value, bytes) else json.dumps(value, separators=(",", ":")).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    iat = int(time.time() if now is None else now)
    claims = dict(iss=issuer, iat=iat)
    if audience:
        claims |= dict(exp=iat + 1200, aud=audience, bid=bundle)
    unsigned = part(dict(alg="ES256", kid=key_id, typ="JWT")) + "." + part(claims)
    numbers = decode_dss_signature(ecdsa(apple_key(pem), unsigned))
    return unsigned + "." + part(b"".join(n.to_bytes(32, "big") for n in numbers))


def cloudkit_headers(address, key_id, pem, now=None):
    """The headers of a CloudKit GET request without a body, signed with a server-to-server key."""
    stamp = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    empty = base64.b64encode(hashlib.sha256(b"").digest()).decode()
    signature = ecdsa(apple_key(pem), ":".join((stamp, empty, urlsplit(address).path)))
    return {"X-Apple-CloudKit-Request-KeyID": key_id, "X-Apple-CloudKit-Request-ISO8601Date": stamp,
            "X-Apple-CloudKit-Request-SignatureV1": base64.b64encode(signature).decode()}
