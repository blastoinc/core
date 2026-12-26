"""Blasto Core is free to run, so nothing here checks a key, limits work or contacts Blasto.

The license routes stay so that older apps keep working. They always report an active license.
"""

STATUS = {
    "ok": True, "api_version": "1", "mode": "self_hosted", "valid": True, "status": "active",
    "plan": "community", "is_comped": False, "is_trial": False, "trial_days_remaining": None,
    "expires_at": None, "entitlements": {"products": ["*"]}, "grace_until": None,
}
ROUTES = {("GET", "/api/license/status"), ("POST", "/api/license/activate"), ("POST", "/api/license/redeem")}


def route(method, path):
    """The answer for a license route, or None. A key or code in the request is ignored."""
    return STATUS if (method, path) in ROUTES else None
