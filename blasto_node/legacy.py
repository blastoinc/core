"""Answers for apps that still ask about a license. Blasto is free, so the answer never changes."""

STATUS = dict(ok=True, api_version="1", mode="free", valid=True, status="active", plan="community", is_comped=False,
              is_trial=False, trial_days_remaining=None, expires_at=None, entitlements=dict(products=["*"]),
              grace_until=None)
ROUTES = {("GET", "/api/license/status"), ("POST", "/api/license/activate"), ("POST", "/api/license/redeem")}


def license_status(method, path):
    return STATUS if (method, path) in ROUTES else None
