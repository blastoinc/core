"""TOTP and WebAuthn verification, and the MFA policy. Keep in sync with cloudflare/src/mfa.ts."""

import base64
import hashlib
import hmac
import json
import secrets
import time
from urllib.parse import quote, urlencode, urlsplit

from .rbac import CORE_ROLES

METHODS = ("totp", "security_key", "passkey")
MODES = ("optional", "required", "required_for_roles")
# MFA stays optional unless an owner saves a required policy.
DEFAULT_POLICY = {"mode": "optional", "required_roles": [], "allowed_methods": list(METHODS), "required_methods": []}
ISSUER = "Blasto"
_UP, _UV, _BE, _AT = 0x01, 0x04, 0x08, 0x40  # authenticator data flags


def encode(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def decode(value):
    return base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def check(condition, message):
    if not condition:
        raise ValueError(message)


# Policy


def resolve_policy(data=None):
    """Validate a policy and fill in its defaults."""
    data = {} if data is None else data
    check(isinstance(data, dict) and not data.keys() - DEFAULT_POLICY.keys(), "invalid MFA policy")
    policy = {**DEFAULT_POLICY, **data}
    check(policy["mode"] in MODES, "invalid MFA mode")
    for key, known in (("required_roles", CORE_ROLES), ("allowed_methods", METHODS), ("required_methods", METHODS)):
        check(isinstance(policy[key], list) and all(isinstance(v, str) and v in known for v in policy[key]),
              f"invalid {key}")
        policy[key] = list(dict.fromkeys(policy[key]))
    check(policy["allowed_methods"], "allow at least one MFA method")
    check(set(policy["required_methods"]) <= set(policy["allowed_methods"]), "required methods must be allowed")
    check(policy["mode"] != "required_for_roles" or policy["required_roles"], "choose the roles that need MFA")
    return policy


def mfa_required_for_user(user, policy):
    return policy["mode"] == "required" or (
        policy["mode"] == "required_for_roles" and user["core_role"] in policy["required_roles"])


def qualifying_methods(user, policy):
    """Return the enrolled methods the policy accepts. Any one of required_methods is enough."""
    accepted = policy["required_methods"] or policy["allowed_methods"]
    return [m for m in user.get("mfa", []) if m["type"] in accepted]


def user_satisfies_mfa_policy(user, policy):
    """Tell whether the user is enrolled well enough. It says nothing about the current session."""
    return not mfa_required_for_user(user, policy) or bool(qualifying_methods(user, policy))


def enforce_mfa_policy(user, policy, verified_method=None):
    """Decide whether a user may continue. verified_method is the ID or type of a method they just used.

    When the policy is optional, the user may continue even if no method is enrolled.
    """
    required = mfa_required_for_user(user, policy)
    methods = qualifying_methods(user, policy)
    accepted = verified_method is not None and any(verified_method in (m["id"], m["type"]) for m in methods)
    permitted = not required or accepted
    return {
        "user_id": user["id"],
        "required": required,
        "enrolled": bool(methods),
        "enrollment_required": required and not methods,
        "method_accepted": accepted,
        "permitted": permitted,
        "accepted_methods": policy["required_methods"] or policy["allowed_methods"],
        "reason": "permitted" if permitted else "enrollment_required" if not methods else "verification_required",
    }


# TOTP (RFC 6238)


def totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode()


def totp_uri(secret, account, issuer=ISSUER, algorithm="SHA1", step=30):
    label = quote(f"{issuer}:{account}", safe="")
    query = urlencode({"secret": secret, "issuer": issuer, "algorithm": algorithm, "digits": 6, "period": step},
                      quote_via=quote)
    return f"otpauth://totp/{label}?{query}"


def totp_code(secret, counter, algorithm="SHA1"):
    check(algorithm in ("SHA1", "SHA256"), "invalid TOTP algorithm")
    key = base64.b32decode(secret + "=" * (-len(secret) % 8))
    mac = hmac.digest(key, counter.to_bytes(8, "big"), algorithm.lower())
    offset = mac[-1] & 15
    return f"{(int.from_bytes(mac[offset:offset + 4], 'big') & 0x7FFFFFFF) % 1000000:06d}"


def verify_totp(secret, code, *, now=None, algorithm="SHA1", step=30, window=1, last=-1):
    """Return the time step a code matches, or None. Steps up to last were already used."""
    if not isinstance(code, str) or not code.isascii():
        return None
    code, current, matched = "".join(code.split()), int((time.time() if now is None else now) // step), None
    for counter in range(max(0, current - window), current + window + 1):
        same = hmac.compare_digest(totp_code(secret, counter, algorithm), code)
        if same and counter > last:
            matched = counter
    return matched


# WebAuthn (ES256 only)


def rp_id(origin):
    return urlsplit(origin).hostname or ""


def creation_options(challenge, origin, user, kind):
    passkey = kind == "passkey"
    name = user["email"] or user["username"]
    return {
        "challenge": challenge,
        "rp": {"id": rp_id(origin), "name": ISSUER},
        "user": {"id": encode(user["id"].encode()), "name": name, "displayName": user["display_name"] or name},
        "pubKeyCredParams": [{"type": "public-key", "alg": -7}],
        "timeout": 300000,
        "attestation": "none",
        "excludeCredentials": _descriptors(user),
        "authenticatorSelection": {
            "residentKey": "required" if passkey else "discouraged",
            "requireResidentKey": passkey,
            "userVerification": "required" if passkey else "preferred",
            **({} if passkey else {"authenticatorAttachment": "cross-platform"}),
        },
    }


def request_options(challenge, origin, user):
    methods = [m for m in user["mfa"] if m["type"] != "totp"]
    passkeys = all(m["type"] == "passkey" for m in methods)
    return {
        "challenge": challenge,
        "rpId": rp_id(origin),
        "timeout": 300000,
        "allowCredentials": _descriptors(user),
        "userVerification": "required" if passkeys else "preferred",
    }


def _descriptors(user):
    return [{"type": "public-key", "id": m["credential_id"], "transports": m["transports"]}
            for m in user["mfa"] if m["type"] != "totp"]


def _cbor(data, at=0, depth=0):
    """Decode the CBOR subset authenticators use. Return (value, next offset)."""
    check(at < len(data) and depth < 8, "invalid CBOR")
    major, info = data[at] >> 5, data[at] & 31
    at += 1
    if major == 7:
        check(info in (20, 21, 22), "invalid CBOR")
        return {20: False, 21: True, 22: None}[info], at
    if info >= 24:
        check(info < 28, "invalid CBOR")
        size = 1 << (info - 24)
        check(at + size <= len(data), "invalid CBOR")
        info, at = int.from_bytes(data[at:at + size], "big"), at + size
    if major < 2:
        return (info if major == 0 else -1 - info), at
    if major < 4:
        check(at + info <= len(data), "invalid CBOR")
        value = data[at:at + info]
        return (value if major == 2 else value.decode()), at + info
    check(major < 6 and info <= len(data), "invalid CBOR")
    items = []
    for _ in range(info * (major - 3)):
        item, at = _cbor(data, at, depth + 1)
        items.append(item)
    return (items if major == 4 else dict(zip(items[::2], items[1::2]))), at


def _client_data(response, kind, challenge, origin):
    raw = decode(response["clientDataJSON"])
    client = json.loads(raw)
    check(client["type"] == kind, "wrong WebAuthn operation")
    check(hmac.compare_digest(client["challenge"].encode(), challenge.encode()), "wrong challenge")
    check(client["origin"] == origin and not client.get("crossOrigin"), "wrong origin")
    return raw


def _authenticator_data(data, origin, verified):
    check(len(data) >= 37 and hmac.compare_digest(data[:32], hashlib.sha256(rp_id(origin).encode()).digest()),
          "wrong relying party")
    check(data[32] & _UP, "user presence is required")
    check(data[32] & _UV or not verified, "user verification is required")
    return data[32], int.from_bytes(data[33:37], "big")


def verify_registration(credential, challenge, origin, kind):
    """Check a new credential and return the fields to store. The authenticator's make is not attested."""
    response = credential["response"]
    _client_data(response, "webauthn.create", challenge, origin)
    data = _cbor(decode(response["attestationObject"]))[0]["authData"]
    flags, count = _authenticator_data(data, origin, kind == "passkey")
    check(flags & _AT and len(data) > 55, "missing credential")
    check(kind == "passkey" or not flags & _BE, "synced credentials must be added as a passkey")
    end = 55 + int.from_bytes(data[53:55], "big")
    key_id = encode(data[55:end])
    check(end > 55 and key_id == credential["id"], "wrong credential")
    cose = _cbor(data, end)[0]
    check((cose.get(1), cose.get(3), cose.get(-1)) == (2, -7, 1), "only ES256 credentials are supported")
    check(len(cose[-2]) == len(cose[-3]) == 32, "invalid public key")
    point = b"\x04" + cose[-2] + cose[-3]
    _public_key(point)
    transports = response.get("transports") or []
    check(isinstance(transports, list) and len(transports) <= 8
          and all(isinstance(t, str) and len(t) <= 32 for t in transports), "invalid transports")
    return {"credential_id": key_id, "public_key": encode(point), "sign_count": count, "transports": transports}


def verify_assertion(credential, challenge, origin, method):
    """Check a signed challenge against a stored method and return the new signature count."""
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec

    check(credential["id"] == method["credential_id"], "wrong credential")
    response = credential["response"]
    client = _client_data(response, "webauthn.get", challenge, origin)
    data = decode(response["authenticatorData"])
    _, count = _authenticator_data(data, origin, method["type"] == "passkey")
    try:
        _public_key(decode(method["public_key"])).verify(
            decode(response["signature"]), data + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        raise ValueError("invalid signature") from None
    # Authenticators without a counter always send 0. Otherwise a repeated count means a cloned key.
    check(count > method["sign_count"] or count == method["sign_count"] == 0, "signature count did not increase")
    return count


def _public_key(point):
    from cryptography.hazmat.primitives.asymmetric import ec

    return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), point)
