import uuid
from urllib.parse import urlsplit


def bridge(s, method, parts, b, now, queue):
    challenges = s["challenges"]
    for c in challenges:
        if c["status"] == "pending" and now >= c["expires_at"]:
            c["status"] = "expired"
    if not parts and method == "GET":
        return dict(challenges=challenges)
    if not parts and method == "POST":
        origin = urlsplit(b["origin"])
        rp = b["rp_id"]
        timeout = b.get("timeout_ms", 60000)
        if (
            origin.scheme != "https"
            or not (origin.hostname == rp or origin.hostname.endswith("." + rp))
            or b["operation"] not in ("create", "get")
            or not 0 <= timeout <= 600000
        ):
            raise ValueError()
        c = {
            k: b[k]
            for k in ("rp_id", "origin", "operation", "public_key_options", "user_hint")
            if k in b
        }
        c.update(
            id=uuid.uuid4().hex,
            status="pending",
            created_at=now,
            timeout_ms=timeout,
            expires_at=now + timeout,
        )
        challenges.append(c)
        s["challenges"] = challenges[-100:]
    elif len(parts) == 2 and parts[1] == "respond" and method == "POST":
        c = next(i for i in challenges if i["id"] == parts[0])
        status = b.get("status", "approved")
        if c["status"] != "pending" or status not in (
            "approved",
            "cancelled",
            "fallback",
        ):
            raise ValueError()
        c.update(status=status, responded_at=now)
        queue.append(
            dict(
                type="webauthn",
                challenge_id=c["id"],
                status=status,
                assertion=b.get("assertion"),
                attestation=b.get("attestation"),
                error=b.get("error"),
            )
        )
        s["audit_trail"].append(
            dict(action="webauthn", status=status, at=now, challenge_id=c["id"])
        )
    else:
        raise ValueError()
    return dict(challenge=c)
