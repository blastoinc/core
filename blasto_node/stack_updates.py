"""Updates of an installed stack. Keep in step with cloudflare/src/stack_updates.ts and its rules in Blasto.

The installer on the customer's computer reports what is installed and asks what to do. Core never reaches that computer, and
passes on only one of three words. The installer decides what it may install.
"""

import json
import re
import threading
import time
import uuid

from .i18n import t

PATH = "/api/update/stack"
VERSION = re.compile(r"[0-9]{1,6}(\.[0-9]{1,6}){2}")
STEPS = ("", "download", "backup", "core", "admin", "bots", "pulse", "vibe", "command-center", "verify", "restore")
PROBLEMS = ("", "updateUndone", "updateNoUndo", "undoIncomplete", "updateBusy", "dockerMissing", "dockerStopped",
            "agentSignIn", "failed")
FIELDS = ("installed", "target", "undo", "offered", "state", "step", "problem", "handled")


def valid(report):
    return bool(
        VERSION.fullmatch(report["installed"]) and report["target"] in ("cloudflare", "on-premise")
        and all(report[k] == "" or VERSION.fullmatch(report[k]) for k in ("undo", "offered"))
        and report["state"] in ("idle", "checking", "updating", "undoing")
        and report["step"] in STEPS and report["problem"] in PROBLEMS
        and re.fullmatch(r"[A-Za-z0-9-]{0,64}", report["handled"]))


def newer(offered, installed):
    return bool(offered) and [int(n) for n in offered.split(".")] > [int(n) for n in installed.split(".")]


class StackUpdates:
    def __init__(self, path, clock=time.time, stops=lambda user: (False, 0)):
        """``stops`` tells whether a user has an emergency stop, and when the last one was."""
        self.path, self.clock, self.stops, self.seen, self.lock = path, clock, stops, 0, threading.Lock()

    def handle(self, method, path, body, service, lang, user="owner"):
        """Return a status and a JSON object."""
        body = body if isinstance(body, dict) else {}
        with self.lock:
            saved = json.loads(self.path.read_text()) if self.path.exists() else None
            match method, path.removeprefix(PATH):
                case "POST", "/report":
                    return self.report(saved, body, lang) if service else (403, dict(error=t("rejected", lang)))
                case "GET", "":
                    return 200, self.view(saved)
                case "POST" | "PUT", "" | "/settings" if (method == "POST") != (path != PATH):
                    if not saved:
                        return 200, self.view(saved)
                    if method == "PUT":
                        if not isinstance(body.get("automatic"), bool):
                            return 400, dict(error=t("stack_error_invalid", lang))
                        return self.save(saved | dict(automatic=body["automatic"]))
                    return self.ask(saved, body.get("action"), lang, user)
        return 404, dict(error=t("not_found", lang))

    def ask(self, saved, action, lang, user):
        view = self.view(saved)
        if action not in ("update", "undo", "check"):
            return 400, dict(error=t("stack_error_invalid", lang))
        reason = ("away" if not view["connected"] else "busy" if view["requested"] or view["state"] != "idle"
                  else "current" if action == "update" and not view["available"]
                  else "nothing" if action == "undo" and not view["undo"] else None)
        if reason:
            return 409, dict(error=t("stack_error_" + reason, lang))
        return self.save(saved | dict(request=dict(id=str(uuid.uuid4()), action=action, at=self.clock(), user=user)))

    def write(self, saved):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(saved))
        temporary.replace(self.path)

    def save(self, saved):
        self.write(saved)
        return 200, self.view(saved)

    def pending(self, saved):
        """A request that nobody picked up for an hour is dropped, so that an update never starts by surprise later.

        An emergency stop of the owner, or of whoever asked, cancels it, also after the stop has ended.
        """
        request = saved.get("request")
        if (request and request["id"] != saved["report"]["handled"] and self.clock() - request["at"] <= 3600
                and not any(paused or at >= request["at"] for paused, at in map(self.stops, ("owner", request["user"])))):
            return request

    def view(self, saved):
        if not saved:
            return dict(known=False)
        report = {k: v for k, v in saved["report"].items() if k != "handled"}
        return dict(
            report, known=True, available=newer(report["offered"], report["installed"]),
            # The computer asks every half minute. Its last contact is saved only every five minutes, so allow for that.
            connected=saved["agent"] and self.clock() - max(self.seen, saved["seen"]) <= 720,
            requested=(self.pending(saved) or {}).get("action", ""), automatic=saved["automatic"])

    def report(self, saved, body, lang):
        """The installer itself reports only the version. The program in the background says so with ``agent``."""
        last = saved["report"] if saved else {}
        defaults = dict(offered=last.get("offered", ""), handled=last.get("handled", ""), state="idle")
        report = {}
        for name in FIELDS:
            value = body.get(name, defaults.get(name, ""))
            report[name] = value if isinstance(value, str) else ""
        if not valid(report):
            return 400, dict(error=t("stack_error_invalid", lang))
        agent = body.get("agent") if isinstance(body.get("agent"), bool) else bool(saved and saved["agent"])
        if body.get("agent") is True:
            self.seen = self.clock()
        following = dict(report=report, agent=agent, seen=max(self.seen, saved["seen"] if saved else 0),
                         automatic=bool(saved and saved["automatic"]))
        request = self.pending(saved | dict(report=report)) if saved else None
        if request:
            following["request"] = request
        facts = [{k: v for k, v in item.items() if k != "seen"} for item in (saved or {}, following)]
        if facts[0] != facts[1] or following["seen"] - saved["seen"] > 300:
            self.write(following)
        return 200, dict(request={k: request[k] for k in ("id", "action")} if request else None,
                         automatic=following["automatic"] and not self.stops("owner")[0])
