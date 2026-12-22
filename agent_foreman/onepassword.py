"""1Password Connect, local op and offline fixtures."""

import json
import os
import re
import subprocess
import urllib.request
from urllib.parse import urlsplit

from .secrets_vault import matches


def normalize(i, v):
    fields = {
        str(f.get("purpose") or f.get("type")).upper(): f.get("value")
        for f in i.get("fields", [])
    }
    return dict(
        provider="1password",
        item_id=i.get("id") or i.get("item_id"),
        vault_id=v,
        title=i["title"],
        urls=[u if isinstance(u, str) else u["href"] for u in i.get("urls", [])],
        username=i.get("username") or fields.get("USERNAME", ""),
        password=i.get("password") or fields.get("PASSWORD"),
        totp_secret=i.get("totp_secret") or fields.get("OTP") or fields.get("TOTP"),
    )


class Connector:
    def __init__(self, c):
        self.c = c
        self.mode = c.get("mode") or (
            "service_account"
            if c.get("service_account_token")
            else "connect"
            if c
            else None
        )

    def read(self, v="", id=""):
        c = self.c
        if any(not re.fullmatch(r"[\w-]+", x) for x in (v, id) if x):
            raise ValueError()
        if self.mode == "mock":
            vaults = c.get(
                "mock_vaults", c.get("vaults", [{"id": "default", "name": "Default"}])
            )
            if not v:
                return vaults
            items = next(x for x in vaults if x["id"] == v).get(
                "items", c.get("mock_items", c.get("items", []))
            )
            items = [i for i in items if i.get("vault_id", v) == v]
            return (
                next(i for i in items if (i.get("id") or i.get("item_id")) == id)
                if id
                else items
            )
        if self.mode == "service_account" and not c.get("service_account_token"):
            raise ValueError()
        if self.mode in ("op", "service_account") and not c.get("connect_url"):
            args = (
                ["vault", "list"]
                if not v
                else ["item", *(["get", id] if id else ["list"]), "--vault", v]
            )
            env = os.environ.copy()
            if c.get("service_account_token"):
                env["OP_SERVICE_ACCOUNT_TOKEN"] = c["service_account_token"]
            return json.loads(
                subprocess.check_output(
                    ["op", *args, "--format=json"],
                    env=env,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                )
            )
        if self.mode not in ("connect", "service_account", "op"):
            raise ValueError()
        base = c["connect_url"].rstrip("/")
        u = urlsplit(base)
        token = c.get("connect_token") or c.get("service_account_token")
        if (
            not token
            or not u.hostname
            or u.username is not None
            or u.query
            or u.fragment
            or (
                u.scheme != "https"
                and not (
                    u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1")
                )
            )
        ):
            raise ValueError()
        req = urllib.request.Request(
            base
            + "/v1/vaults"
            + (f"/{v}/items" if v else "")
            + ("/" + id if id else "")
        )
        req.add_unredirected_header("Authorization", "Bearer " + token)
        with urllib.request.urlopen(req, timeout=6) as r:
            return json.load(r)

    def vaults(self):
        return [dict(id=v["id"], name=v["name"]) for v in self.read()]

    def resolve(self, v, id):
        if not v:
            v = self.vaults()[0]["id"]
        return normalize(self.read(v, id), v)

    def handle(self, state, method, path, b, q, now):
        if method == "DELETE":
            state["config"] = {}
            return {}
        if path in ("status", "configure"):
            try:
                count = len(self.vaults()) if self.mode else 0
            except Exception:
                if path == "configure":
                    raise
                return dict(
                    configured=True,
                    healthy=False,
                    mode=self.mode,
                    error="Connection failed",
                    last_checked_at=now,
                )
            if path == "configure":
                if not self.mode:
                    raise ValueError()
                state["config"] = b
            return dict(
                configured=bool(self.mode),
                healthy=bool(self.mode),
                mode=self.mode,
                vault_count=count,
                last_checked_at=now,
            )
        if path == "vaults":
            return {"vaults": self.vaults()}
        result = []
        for v in [q["vault"]] if q.get("vault") else [x["id"] for x in self.vaults()]:
            for i in self.read(v):
                if q.get("query", "").lower() not in i["title"].lower():
                    continue
                item = (
                    normalize(i, v)
                    if self.mode == "mock" or i.get("fields")
                    else self.resolve(v, i["id"])
                )
                if q.get("url") and not matches(item, q["url"]):
                    continue
                item["has_password"] = bool(item.pop("password"))
                item["has_totp"] = bool(item.pop("totp_secret"))
                result.append(item)
        return {"items": result}
