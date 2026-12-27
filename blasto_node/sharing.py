"""Owner-approved connector calls. Grants and bounded history live in the owner's sealed hub."""
from importlib.resources import files
import json
import re
import secrets

from .connectors import Hub, META, check, safe_result, redact, values
from .human import now
from .i18n import t

FIELDS = json.loads(files("blasto_node").joinpath("share_fields.json").read_text())
ACTIONS = json.loads(files("blasto_node").joinpath("share_actions.json").read_text())


def account_rows(hub, store):
    for kind in ("accounts", "custom"):
        yield from hub.db[kind].values()
    for item in store._owned(hub.owner_user_id):
        if "*" not in item["projects"] or item["provider"] not in ACTIONS:
            continue
        env = item["env"]
        provider = item["provider"]
        if len(env) != 1 and provider != "github" and provider not in FIELDS:
            continue
        mapping = FIELDS.get(provider)
        credentials = ({name: env[key] for key, name in mapping.items() if key in env} if mapping else
                       {"token": env.get("GITHUB_TOKEN") or env.get("GH_TOKEN") or next(iter(env.values()), "")})
        account = dict(id="saved-" + item["id"], provider=provider, account_label=item["account_label"],
                       auth_mode="api_key", credentials=credentials, updated_at=item["updated_at"],
                       email=env.get("EMAIL", ""))
        try:
            hub.details(account, {"credentials": credentials})
        except ValueError:
            continue
        yield account


def valid_scope(provider, scope):
    if provider == "github":
        return re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", scope) and scope.split("/")[1] not in (".", "..")
    if provider in ("rest", "mcp"):
        return re.fullmatch(r"[a-zA-Z0-9_.-]+", scope)
    return not scope


def invoke(hub, account, grant, args, lang):
    action, scope = grant["action"], grant["scope"]
    method, route = ACTIONS[grant["provider"]][action]
    check(isinstance(args, dict))
    if route == "github":
        from .connectors import github_request
        result = hub.attempt(account, False, lambda: github_request(account, action, scope, args, hub.http))
        return dict(result=redact(safe_result(result), list(values(account["credentials"]))))
    if route == "custom":
        return hub.run("POST", "custom/" + account["id"] + "/invoke",
                       dict(action=scope or (None if action == "send" else action), input=args), lang)
    if route == "mail/send":
        check(args.get("confirm_send") is True)
    data = {key: args[key] for key in ("title", "list_id", "project_id", "calendar_id", "to", "subject", "body")
            if key in args and isinstance(args[key], str)}
    data.update(account_id=account["id"], action=action)
    if account["id"].startswith("saved-"):
        from .connectors import operation, normalize
        result = operation(account, route, method, data, hub.http)
        result = redact(safe_result(result), list(values(account["credentials"])))
        return dict(result=result) if route == "actions/invoke" else normalize(result)
    return hub.run(method, route, data, lang)


def share(root, store, users, actor, method, path, data, lang):
    managing = path == "shares"
    owner = actor if managing else data.get("owner", "owner")
    try:
        check(users[owner]["active"] and users[owner]["core_role"] == "owner")
        check(users[actor]["active"] and method in ("GET", "POST"))
        hub = Hub(root, store.app, owner_user_id=owner)
        hub.load()
        rows = {a["id"]: a for a in account_rows(hub, store)}
        grants = hub.db.setdefault("shares", {})
        history = hub.db.setdefault("share_history", [])

        def audit(event, g):
            history.append(dict(time=now(), actor=actor, event=event, **g))
            del history[:-200]
            hub.save()

        def live(g):
            user, a = users.get(g["user_id"]), rows.get(g["account_id"])
            return (user and user["active"] and user["created_at"] == g["joined"] and a
                    and a["provider"] == g["provider"] and a.get("updated_at") == g["version"])

        if method == "GET":
            visible = [g for g in grants.values() if managing or g["user_id"] == actor and live(g)]
            result = dict(grants=visible)
            if managing:
                result.update(history=history, accounts=[
                    dict(id=a["id"], label=a["account_label"], provider=a["provider"], actions=list(ACTIONS[a["provider"]]))
                    for a in rows.values() if a["provider"] in ACTIONS])
            return META | result
        if managing:
            if "revoke" in data:
                audit("revoke", grants.pop(data["revoke"]))
                return META | dict(ok=True)
            user, a = users[data["user_id"]], rows[data["account_id"]]
            p, action, scope = a["provider"], data["action"], data.get("scope", "")
            check(user["active"] and user["id"] != actor and action in ACTIONS[p])
            check(isinstance(scope, str) and len(scope) <= 200 and valid_scope(p, scope))
            check(len(grants) < 256)
            key = secrets.token_hex(16)
            grant = grants[key] = dict(id=key, account_id=a["id"], provider=p, action=action,
                                       user_id=user["id"], joined=user["created_at"], scope=scope,
                                       label=a["account_label"], version=a.get("updated_at"))
            audit("grant", grant)
            return META | dict(grant=grant)
        grant = grants[data["id"]]
        check(grant["user_id"] == actor and live(grant))
        audit("request", grant)
        try:
            result = invoke(hub, rows[grant["account_id"]], grant, data.get("input", {}), lang)
        except Exception:
            audit("failed", grant)
            raise
        audit("completed", grant)
        return META | result
    except (ValueError, KeyError, TypeError, AttributeError, PermissionError):
        return 403, META | dict(error=t("share_denied", lang)), ""
