"""TLS mail and DAV adapter for the Blasto connector vault."""

import base64
import imaplib
import re
import smtplib
import socket
import ssl
import uuid
from datetime import datetime, timezone
from email import message_from_bytes, policy
from email.message import EmailMessage
from xml.etree import ElementTree

from .connectors import check, validate_url, CATALOG


def pinned(host, port):
    address = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)[0][4][0]
    validate_url("http://" + ("[" + address + "]" if ":" in address else address))
    return socket.create_connection((address, port), timeout=15)


class Mailbox(imaplib.IMAP4):
    def _create_socket(self, timeout):
        return pinned(self.host, self.port)


class SecureMailbox(imaplib.IMAP4_SSL):
    def _create_socket(self, timeout):
        return self.ssl_context.wrap_socket(
            pinned(self.host, self.port), server_hostname=self.host
        )


class Submission(smtplib.SMTP):
    def _get_socket(self, host, port, timeout):
        return pinned(host, port)


def endpoint(a, k):
    value = a.get(k) or a[k + "_host"]
    if isinstance(value, dict):
        value = value["host"] + ":" + str(value["port"])
    u = validate_url(value if "://" in value else "https://" + value)
    return u.hostname, u.port or (993 if k == "imap" else 587)


def mail(a, route, method, d, http):
    if a["provider"] == "apple":
        a = {**CATALOG["apple"]["endpoints"], **a}
    c = a["credentials"]
    user = c.get("username") or a["email"]
    password = c.get("app_password") or c["password"]
    if (
        route in ("calendar/calendars", "calendar/events", "tasks", "contacts")
        or route == "test"
        and not (a.get("imap") or a.get("imap_host"))
    ):
        return dav(a, route, method, d, http, user, password)
    check(route in ("mail/send", "mail/drafts", "mail/messages", "test"))
    tls = ssl.create_default_context()
    if route in ("mail/send", "mail/drafts"):
        msg = EmailMessage()
        msg["From"] = a["email"]
        msg["To"] = ", ".join(d["to"]) if isinstance(d["to"], list) else d["to"]
        msg["Subject"] = d["subject"]
        msg.set_content(d["body"])
    if route == "mail/send":
        check(d.get("confirm_send") is True)
        with Submission(*endpoint(a, "smtp"), timeout=15) as server:
            server.starttls(context=tls)
            server.login(user, password)
            server.send_message(msg)
        return {"sent": True}
    host, port = endpoint(a, "imap")
    start = a.get("tls") == "starttls"
    box = (
        Mailbox(host, port, timeout=15)
        if start
        else SecureMailbox(host, port, ssl_context=tls, timeout=15)
    )
    with box:
        if start:
            box.starttls(ssl_context=tls)
        box.login(user, password)
        if route == "test":
            return {}
        if route == "mail/drafts":
            check(
                box.append(
                    "Drafts", r"(\Draft)", None, msg.as_bytes(policy=policy.SMTP)
                )[0]
                == "OK"
            )
            return {"draft": True}
        check(box.select("INBOX", readonly=True)[0] == "OK")
        if d.get("id"):
            check(re.fullmatch("[0-9]+", d["id"]))
            ids = [d["id"]]
        else:
            q = d.get("q", "")
            check(not re.search(r'[\r\n"\\]', q))
            status, result = box.uid(
                "search", None, *(["TEXT", '"' + q + '"'] if q else ["ALL"])
            )
            check(status == "OK")
            ids = [x.decode() for x in result[0].split()[-25:][::-1]]
        items = []
        for uid in ids:
            status, records = box.uid(
                "fetch",
                uid,
                "(BODY.PEEK[]<0.1000000>)" if d.get("id") else "(BODY.PEEK[HEADER])",
            )
            check(status == "OK")
            message = message_from_bytes(records[0][1], policy=policy.default)
            item = dict(
                id=uid,
                subject=str(message.get("Subject", "")),
                sender=str(message.get("From", "")),
            )
            if d.get("id"):
                part = message.get_body()
                return dict(item, body=part.get_content() if part else "")
            items.append(item)
        return items


def dav(a, route, method, d, http, user, password):
    contacts = route == "contacts" or route == "test" and not a.get("caldav")
    url = a["carddav" if contacts else "caldav"]
    check(validate_url(url).scheme == "https")
    headers = {
        "Authorization": "Basic "
        + base64.b64encode((user + ":" + password).encode()).decode(),
        "Depth": "1",
        "Content-Type": "application/xml",
    }
    component = "VTODO" if route == "tasks" else "VEVENT"
    if route in ("test", "calendar/calendars"):
        return http(
            "PROPFIND",
            url,
            headers,
            b'<propfind xmlns="DAV:"><prop><displayname/></prop></propfind>',
        )
    if method == "GET":
        xml = (
            '<addressbook-query xmlns="urn:ietf:params:xml:ns:carddav"><prop xmlns="DAV:"><address-data xmlns="urn:ietf:params:xml:ns:carddav"/></prop><filter/></addressbook-query>'
            if contacts
            else f'<calendar-query xmlns="urn:ietf:params:xml:ns:caldav"><prop xmlns="DAV:"><calendar-data xmlns="urn:ietf:params:xml:ns:caldav"/></prop><filter><comp-filter name="VCALENDAR"><comp-filter name="{component}"/></comp-filter></filter></calendar-query>'
        )
        rows = http("REPORT", url, headers, xml.encode())
        return [x for x in rows if d.get("q", "").lower() in str(x).lower()]
    uid = d["id"] if method == "PATCH" else str(uuid.uuid4())
    check(re.fullmatch(r"[a-zA-Z0-9_-]+", uid) and not re.search("[\r\n]", d["title"]))
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Blasto Core//EN",
        "BEGIN:" + component,
        "UID:" + uid,
        "SUMMARY:" + d["title"],
    ]
    for key, field in [("start", "DTSTART"), ("end", "DTEND")]:
        if key in d:
            dt = datetime.fromisoformat(d[key].replace("Z", "+00:00"))
            check(dt.tzinfo)
            lines.append(
                field + ":" + dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            )
    lines.extend(["END:" + component, "END:VCALENDAR", ""])
    headers["Content-Type"] = "text/calendar"
    http(
        "PUT",
        url.rstrip("/") + "/" + uid + ".ics",
        headers,
        "\r\n".join(lines).encode(),
    )
    return dict(id=uid, title=d["title"])


def multistatus(raw):
    check(b"<!DOCTYPE" not in raw)
    rows = []
    for response in ElementTree.fromstring(raw).iter("{DAV:}response"):
        fields = {x.tag.split("}")[-1]: x.text for x in response.iter()}
        card = fields.get("address-data") or fields.get("calendar-data") or ""
        parts = dict(line.split(":", 1) for line in card.splitlines() if ":" in line)
        rows.append(
            dict(
                id=parts.get("UID", fields.get("href")),
                title=parts.get("SUMMARY")
                or parts.get("FN")
                or fields.get("displayname"),
                data=card,
            )
        )
    return rows
