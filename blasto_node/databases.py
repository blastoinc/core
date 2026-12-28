"""Sign in to a database or message server to check its address, matching cloudflare/src/databases.ts.

Each check signs in, asks for something harmless and hangs up. It never reads or changes anything that is stored."""

import base64
import hashlib
import hmac
import re
import secrets
import socket
import ssl
import stringprep
import struct
import time
import unicodedata
from urllib.parse import parse_qsl, quote, unquote

from . import connector_rules as rules

LIMIT = 1_000_000


class Refused(Exception):
    """The server refused, with its own code or a word of ours. The rule databaseOutcome says what it means."""

    def __init__(self, code):
        super().__init__("Refused")
        self.code = str(code)[:40]


def parse(provider, text):
    """The parts of an address, or None. Kafka lists its servers without a scheme."""
    if provider == "kafka" and "://" not in text:
        text = "kafka://" + text
    found = re.fullmatch(r"([a-z][a-z0-9+]*)://(?:([^@/?#\s]*)@)?([^@/?#\s]+)(?:/([^?#\s]*))?(?:\?([^#\s]*))?", text)
    if not found:
        return None
    scheme, login, hosts, name, query = found.groups()
    user, _, password = (login or "").partition(":")
    servers = []
    for host in hosts.split(","):
        part = re.fullmatch(r"(\[[0-9a-fA-F:.]+\]|[^:\[\]]+)(?::(\d{1,5}))?", host)
        if not part:
            return None
        servers.append((part[1].lower(), int(part[2] or 0)))
    if re.search("%(?![0-9a-fA-F]{2})", (login or "") + (name or "")):
        return None
    return dict(scheme=scheme, user=unquote(user), password=unquote(password), servers=servers, name=unquote(name or ""),
                options={k.lower(): v for k, v in parse_qsl(query or "")})


class Line:
    """A connection that sends bytes and waits for exact amounts of them."""

    def __init__(self, sock, host, deadline):
        self.sock, self.host, self.deadline, self.rest = sock, host, deadline, b""

    def secure(self):
        # Nothing may arrive before encryption starts, or it could be someone else speaking.
        if self.rest:
            raise OSError()
        self.wait()
        self.sock = ssl.create_default_context().wrap_socket(self.sock, server_hostname=self.host)

    def wait(self):
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError()
        self.sock.settimeout(left)

    def send(self, data):
        self.wait()
        self.sock.sendall(data)

    def more(self):
        self.wait()
        data = self.sock.recv(65536)
        if not data or len(self.rest) > LIMIT:
            raise ConnectionError()
        self.rest += data

    def take(self, size):
        if size > LIMIT:
            raise ConnectionError()
        while len(self.rest) < size:
            self.more()
        out, self.rest = self.rest[:size], self.rest[size:]
        return out

    def text(self):
        while b"\r\n" not in self.rest:
            self.more()
        out, _, self.rest = self.rest.partition(b"\r\n")
        return out.decode("utf-8", "replace")

    def close(self):
        self.sock.close()


def nonce():
    return base64.b64encode(secrets.token_bytes(18)).decode()


def prepare(password):
    """Different ways to type a password give the same text (RFC 4013). One with a forbidden letter stays as it is.
    Skips the rules for text that mixes directions."""
    out = "".join(" " if stringprep.in_table_c12(x) else "" if stringprep.in_table_b1(x) else x for x in password)
    out = unicodedata.normalize("NFKC", out)
    forbidden = (stringprep.in_table_c12, stringprep.in_table_c21_c22, stringprep.in_table_c3, stringprep.in_table_c4,
                 stringprep.in_table_c5, stringprep.in_table_c6, stringprep.in_table_c7, stringprep.in_table_c8, stringprep.in_table_c9)
    return password if not out or any(check(x) for x in out for check in forbidden) else out


class Scram:
    """Proves a password without sending it (RFC 5802), and checks that the server knows it too."""

    def __init__(self, algorithm, user, password):
        self.algorithm, self.password = algorithm, password
        self.start = "n=" + user.replace("=", "=3D").replace(",", "=2C") + ",r=" + nonce()
        self.first = "n,," + self.start

    def answer(self, reply):
        parts = dict(x.split("=", 1) for x in reply.split(",") if "=" in x)
        rounds = int(parts.get("i", 0))
        both = parts.get("r", "")
        if not both.startswith(self.start.rpartition("r=")[2]) or not 1 <= rounds <= 100_000:
            raise ConnectionError()
        key = hashlib.pbkdf2_hmac(self.algorithm, self.password.encode(), base64.b64decode(parts["s"]), rounds)
        client = hmac.digest(key, b"Client Key", self.algorithm)
        final = "c=biws,r=" + both
        said = ",".join((self.start, reply, final)).encode()
        signature = hmac.digest(hashlib.new(self.algorithm, client).digest(), said, self.algorithm)
        self.expected = hmac.digest(hmac.digest(key, b"Server Key", self.algorithm), said, self.algorithm)
        return final + ",p=" + base64.b64encode(bytes(a ^ b for a, b in zip(client, signature))).decode()

    def finish(self, reply):
        given = reply.partition("v=")[2].partition(",")[0]
        if not hmac.compare_digest(given, base64.b64encode(self.expected).decode()):
            raise ConnectionError()


def sign_in(provider, offered="", wanted="", tried="", secure="none"):
    """The way to sign in that the rules choose."""
    choice = rules.database_sign_in(dict(provider=provider, offered=offered, wanted=wanted, tried=tried, encrypted=secure != "none"))
    if choice["advice"]:
        raise Refused(choice["advice"])
    return choice["way"]


def talk(provider, to, encrypt=False):
    """Asks the rules what follows each reply. A refusal ends the test, and so does a reply that does not belong."""
    def after(step, reply="", early=False):
        found = rules.database_step(dict(
            provider=provider, step=step, reply=re.sub("[^ -~]", "?", str(reply)[:60]), encrypt=encrypt, early=early,
            login=bool(to["user"] or provider == "redis" and to["password"]), named=to["name"] not in ("", "0"), way=to.get("way") or ""))
        if found.startswith("refused"):
            raise Refused(found[8:])
        if not found:
            raise ConnectionError()
        return found
    return after


def postgres(line, to, secure):
    after = talk("postgres", to, secure == "start")
    step = after("start")
    if step == "encrypt":
        line.send(struct.pack(">II", 8, 80877103))
        reply = line.take(1).decode("latin-1")
        step = after(step, reply, bool(line.rest))
        line.secure()

    def send(kind, body):
        line.send(kind + struct.pack(">I", len(body) + 4) + body)

    user = to["user"] or "postgres"
    fields = b"".join(x.encode() + b"\0" for x in ("user", user, "database", to["name"] or user, "application_name", "Blasto Core"))
    send(b"", struct.pack(">I", 196608) + fields + b"\0")
    while True:
        kind, size = struct.unpack(">cI", line.take(5))
        body = line.take(size - 4)
        reply, way, data = kind.decode("latin-1"), 0, body[4:]
        if kind == b"R":
            way = struct.unpack(">I", body[:4])[0]
            reply = f"R {way}"
        elif kind == b"E":
            reply = "E " + dict((x[:1], x[1:].decode("utf-8", "replace")) for x in body.split(b"\0")).get(b"C", "")
        then = after(step, reply)
        if then == "more":
            continue
        step = then
        if step == "done":
            return send(b"X", b"")
        if step == "query":
            send(b"Q", b"SELECT 1\0")
        elif step == "answer":
            send(b"p", scram.answer(data.decode()).encode())
        elif step == "check":
            scram.finish(data.decode())
        elif step == "sign in":
            offered = data.decode("utf-8", "replace").replace("\0", " ") if way == 10 else {3: "password", 5: "md5"}.get(way, "")
            chosen = sign_in("postgres", offered, secure=secure)
            step = "first" if chosen == "SCRAM-SHA-256" else "password"
            if chosen == "password":
                send(b"p", to["password"].encode() + b"\0")
            elif chosen == "md5":
                inner = hashlib.md5((to["password"] + user).encode()).hexdigest()
                send(b"p", b"md5" + hashlib.md5(inner.encode() + data[:4]).hexdigest().encode() + b"\0")
            else:
                scram = Scram("sha256", user, prepare(to["password"]))
                first = scram.first.encode()
                send(b"p", b"SCRAM-SHA-256\0" + struct.pack(">I", len(first)) + first)


def mysql(line, to, secure):
    def read():
        head = line.take(4)
        body = line.take(int.from_bytes(head[:3], "little"))
        return head[3], body

    def word(body):
        return f"255 {int.from_bytes(body[1:3], 'little')}" if body[0] == 255 else f"1 {body[1]}" if body[0] == 1 else str(body[0])

    def send(order, body):
        line.send(len(body).to_bytes(3, "little") + bytes([order]) + body)

    def proof(way, salt):
        password = to["password"].encode()
        way = sign_in("mysql", way, secure=secure)
        if not password:
            return b""
        if way == "mysql_native_password":
            one = hashlib.sha1(password).digest()
            other = hashlib.sha1(salt + hashlib.sha1(one).digest()).digest()
        else:
            one = hashlib.sha256(password).digest()
            other = hashlib.sha256(hashlib.sha256(one).digest() + salt).digest()
        return bytes(a ^ b for a, b in zip(one, other))

    after = talk("mysql", to, secure == "start")
    order, body = read()
    if body[0] == 255:
        after("start", word(body))
    rest = body[body.index(b"\0", 1) + 5:]
    # The salt comes in two parts, with the abilities of the server between them.
    can = int.from_bytes(rest[9:11] + rest[14:16], "little")
    salt = rest[:8] + rest[27:39]
    way = rest[27 + max(13, rest[16] - 8):].split(b"\0")[0].decode() or "mysql_native_password"
    # Long password, protocol 4.1, transactions, secure sign-in, named sign-in, and a database when there is one.
    flags = 0x1 | 0x200 | 0x2000 | 0x8000 | 0x80000 | (0x8 if to["name"] else 0) | (0x800 if secure == "start" else 0)
    hello = struct.pack("<IIB23x", flags, 1 << 24, 45)
    step = after("start", "able" if can & 0x800 else "unable", bool(line.rest))
    if step == "encrypt":
        order += 1
        send(order, hello)
        line.secure()
    answer = proof(way, salt)
    order += 1
    send(order, hello + to["user"].encode() + b"\0" + bytes([len(answer)]) + answer +
         (to["name"].encode() + b"\0" if to["name"] else b"") + way.encode() + b"\0")
    step = "sign in"
    while step != "ping":
        order, body = read()
        then = after(step, word(body))
        if then == "switch":
            way, _, salt = body[1:].partition(b"\0")
            way = way.decode()
            send(order + 1, proof(way, salt[:20]))
        elif then == "password":
            # The server does not remember this password, so it wants the password itself.
            sign_in("mysql", "password", secure=secure)
            send(order + 1, to["password"].encode() + b"\0")
        if then in ("password", "ping"):
            step = then
    send(0, b"\x0e")
    after(step, word(read()[1]))
    send(0, b"\x01")


def document(*pairs):
    """BSON for the few kinds of values that a sign-in needs."""
    out = b""
    for name, value in pairs:
        key = name.encode() + b"\0"
        if isinstance(value, bool):
            out += b"\x08" + key + bytes([value])
        elif isinstance(value, int):
            out += b"\x10" + key + struct.pack("<i", value)
        elif isinstance(value, bytes):
            out += b"\x05" + key + struct.pack("<iB", len(value), 0) + value
        elif isinstance(value, str):
            data = value.encode() + b"\0"
            out += b"\x02" + key + struct.pack("<i", len(data)) + data
        else:
            out += b"\x03" + key + document(*value)
    return struct.pack("<i", len(out) + 5) + out + b"\0"


def fields(data):
    """The top level of a BSON document. Lists of text are read too, and other nested values are skipped."""
    out, at = {}, 4
    sizes = {1: 8, 7: 12, 8: 1, 9: 8, 10: 0, 16: 4, 17: 8, 18: 8, 19: 16}
    while data[at]:
        kind, end = data[at], data.index(b"\0", at + 1)
        name, at = data[at + 1:end].decode(), end + 1
        size = sizes[kind] if kind in sizes else struct.unpack_from("<i", data, at)[0] + {2: 4, 5: 5}.get(kind, 0)
        value = data[at:at + size]
        at += size
        if kind == 1:
            out[name] = struct.unpack("<d", value)[0]
        elif kind == 2:
            out[name] = value[4:-1].decode()
        elif kind == 4:
            out[name] = list(fields(value).values())
        elif kind == 5:
            out[name] = value[5:]
        elif kind == 8:
            out[name] = value != b"\0"
        elif kind in (16, 18):
            out[name] = int.from_bytes(value, "little", signed=True)
    return out


def mongodb(line, to, secure):
    if secure == "direct":
        line.secure()
    after = talk("mongodb", to)
    count, step = 0, after("start")

    def ask(base, *pairs):
        nonlocal count, step
        count += 1
        body = b"\0" * 5 + document(*pairs, ("$db", base))
        line.send(struct.pack("<iiii", len(body) + 16, count, 0, 2013) + body)
        size = struct.unpack("<iiii", line.take(16))[0]
        reply = fields(line.take(size - 16)[5:])
        step = after(step, "ok" if reply.get("ok") else f"no {reply.get('code', '')}")
        return reply

    user, password = to["user"], to["password"]
    source = to["options"].get("authsource") or to["name"] or "admin"
    hello = ask("admin", ("hello", 1), *([("saslSupportedMechs", source + "." + user)] if user else []))
    if step == "list":
        # A server that wants a sign-in answers "ping" without one, but not this.
        ask("admin", ("listDatabases", 1), ("nameOnly", True))
        return
    way = sign_in("mongodb", " ".join(hello.get("saslSupportedMechs", [])), to["options"].get("authmechanism", ""))
    if way == "SCRAM-SHA-256":
        scram = Scram("sha256", user, prepare(password))
    else:
        scram = Scram("sha1", user, hashlib.md5(f"{user}:mongo:{password}".encode()).hexdigest())
    step = "first"
    reply = ask(source, ("saslStart", 1), ("mechanism", way), ("payload", scram.first.encode()),
                ("options", [("skipEmptyExchange", True)]))
    same = ("conversationId", reply["conversationId"])
    reply = ask(source, ("saslContinue", 1), same, ("payload", scram.answer(reply["payload"].decode()).encode()))
    scram.finish(reply["payload"].decode())
    step = after(step, "done" if reply.get("done") else "more")
    if step == "finish":
        ask(source, ("saslContinue", 1), same, ("payload", b""))
    ask("admin", ("ping", 1))


def redis(line, to, secure):
    if secure == "direct":
        line.secure()

    def ask(*words):
        line.send(b"".join([b"*%d\r\n" % len(words)] + [b"$%d\r\n%s\r\n" % (len(x), x) for x in (w.encode() for w in words)]))
        reply = line.text()
        return " ".join(reply.split(" ")[:3]) if reply.startswith("-") else reply[:1]

    after = talk("redis", to)
    words = dict(auth=("AUTH", *([to["user"]] if to["user"] else []), to["password"]), select=("SELECT", to["name"]), ping=("PING",))
    step = after("start")
    while step != "done":
        step = after(step, ask(*words[step]))


def kafka(line, to, secure):
    """Returns the kind of sign-in to try on a new connection when the server does not know the first one."""
    if secure == "direct":
        line.secure()

    def ask(key, version, body):
        head = struct.pack(">hhi", key, version, 1) + short("blasto-core") + body
        line.send(struct.pack(">I", len(head)) + head)
        return line.take(struct.unpack(">I", line.take(4))[0])[4:]

    def short(text):
        return struct.pack(">H", len(text)) + text.encode()

    after = talk("kafka", to)
    step = after("start")
    if step == "versions":
        reply = ask(18, 0, b"")
        error = struct.unpack(">H", reply[:2])[0]
        step = after(step, error or "ok")
        count = struct.unpack_from(">I", reply, 2)[0]
        known = {key: high for key, _, high in struct.iter_unpack(">hhh", reply[6:6 + 6 * count])}
        # A server that wants a sign-in answers the first question and hangs up on this one.
        try:
            ask(3, min(known.get(3, 4), 4), struct.pack(">I?", 0, False))
            found = "ok"
        except OSError:
            found = "closed"
        after(step, found)
        return None
    way = to["way"] = to.get("way") or sign_in("kafka")
    reply = ask(17, 1, short(way))
    step = after(step, struct.unpack(">H", reply[:2])[0])
    if step == "sign in":
        offered, at = [], 6
        for _ in range(struct.unpack_from(">I", reply, 2)[0]):
            size = struct.unpack_from(">H", reply, at)[0]
            offered.append(reply[at + 2:at + 2 + size].decode())
            at += 2 + size
        return sign_in("kafka", " ".join(offered), tried=way)

    def prove(text):
        nonlocal step
        data = text.encode()
        reply = ask(36, 0, struct.pack(">I", len(data)) + data)
        error, size = struct.unpack(">Hh", reply[:4])
        step = after(step, error)
        return reply[4 + max(size, 0) + 4:].decode()

    if step == "plain":
        prove("\0" + to["user"] + "\0" + to["password"])
        return None
    # Kafka takes the password as it is typed.
    scram = Scram("sha512" if way.endswith("512") else "sha256", to["user"], to["password"])
    scram.finish(prove(scram.answer(prove(scram.first))))
    return None


def rabbitmq(line, to, secure):
    if secure == "direct":
        line.secure()

    def send(method, body):
        body = struct.pack(">HH", 10, method) + body
        line.send(b"\x01\0\0" + struct.pack(">I", len(body)) + body + b"\xce")

    after = talk("rabbitmq", to)
    step = after("start")

    def read():
        nonlocal step
        while True:
            kind, size = struct.unpack(">BxxI", line.take(7))
            body = line.take(size + 1)[:-1]
            reply = "8" if kind == 8 else "{} {}".format(*struct.unpack(">HH", body[:4]))
            if reply.endswith(" 50"):
                reply += f" {struct.unpack('>H', body[4:6])[0]}"
            then = after(step, reply)
            if then == "more":
                continue
            step = then
            return body[4:]

    def long(data):
        return struct.pack(">I", len(data)) + data

    def short(data):
        return bytes([len(data)]) + data

    line.send(b"AMQP\0\0\x09\x01")
    body = read()
    at = 2 + 4 + struct.unpack(">I", body[2:6])[0]
    sign_in("rabbitmq", body[at + 4:at + 4 + struct.unpack(">I", body[at:at + 4])[0]].decode())
    # Ask the server to say why it refuses, instead of only hanging up.
    able = short(b"capabilities") + b"F" + long(short(b"authentication_failure_close") + b"t\x01")
    user, password = (to["user"], to["password"]) if to["user"] else ("guest", "guest")
    send(11, long(able) + short(b"PLAIN") + long(f"\0{user}\0{password}".encode()) + short(b"en_US"))
    send(31, read()[:6] + b"\0\0")
    send(40, short((to["name"] or "/").encode()) + b"\0\0")
    read()
    send(50, struct.pack(">H", 200) + b"\0" + b"\0" * 4)
    read()


def memcached(line, to, secure):
    if secure == "direct":
        line.secure()
    wanted = to["options"].get("protocol", "")
    after = talk("memcached", to)
    step = after("start")
    if step == "sign in" and sign_in("memcached", wanted=wanted) == "PLAIN":
        key, value = b"PLAIN", f"\0{to['user']}\0{to['password']}".encode()
        line.send(struct.pack(">BBHBBHIIQ", 0x80, 0x21, len(key), 0, 0, 0, len(key) + len(value), 0, 0) + key + value)
        magic, status, size = struct.unpack(">B5xHI12x", line.take(24))
        after("plain", f"{magic} {status}")
        return
    if step == "sign in":
        # Only a server that wants a sign-in takes this as one. Any other would store it.
        line.send(b"version\r\n")
        sign_in("memcached", line.text().split(" ")[0], wanted, "version")
        login = f"{to['user']} {to['password']}".encode()
        line.send(b"set auth 0 0 %d\r\n%s\r\n" % (len(login), login))
        step = after("set", line.text())
    line.send(b"version\r\n")
    after(step, line.text().split(" ")[0])


CHECKS = dict(postgres=postgres, mysql=mysql, mongodb=mongodb, redis=redis, kafka=kafka, rabbitmq=rabbitmq, memcached=memcached)


def look_up(host, http):
    """The servers and options that a mongodb+srv address keeps in DNS. Asked over HTTPS, as the Worker does."""
    def ask(name, kind, number):
        reply = http("GET", f"https://cloudflare-dns.com/dns-query?name={quote(name)}&type={kind}",
                     {"Accept": "application/dns-json", "User-Agent": "Blasto Core"}, None)
        found = reply.get("Answer") if isinstance(reply, dict) else None
        return [x["data"] for x in found or [] if x.get("type") == number and isinstance(x.get("data"), str)]

    servers = []
    for entry in ask("_mongodb._tcp." + host, "SRV", 33):
        part = entry.split()
        name = part[3].rstrip(".").lower() if len(part) == 4 and part[2].isdigit() else ""
        # A server must belong to the same domain as the address.
        if name.endswith("." + host.partition(".")[2]):
            servers.append((name, int(part[2])))
    text = "".join(ask(host, "TXT", 16)[:1]).replace('"', "")
    return servers, {k.lower(): v for k, v in parse_qsl(text) if k.lower() == "authsource"}


def reach(name, port, validate, connect):
    """Connect to the first address of a name that answers. Each one is checked right before it is used."""
    found = list(dict.fromkeys(x[4][0] for x in socket.getaddrinfo(name, port, type=socket.SOCK_STREAM)))[:4]
    for i, address in enumerate(found):
        try:
            validate("https://" + (f"[{address}]" if ":" in address else address))
            return connect((address, port), 10 if i == len(found) - 1 else 3)
        except (OSError, ValueError):
            continue
    raise ConnectionError()


def test(provider, credentials, settings, validate, http, local=False, connect=socket.create_connection):
    """Sign in once. Returns the message for what failed, or "" when the sign-in worked."""
    to = parse(provider, credentials.get("connection_url") or "")
    if to and provider == "kafka":
        to["user"] = settings.get("username") or to["user"]
        to["password"] = credentials.get("password") or to["password"]
    options = to["options"] if to else {}
    plan = rules.database_plan(dict(
        provider=provider, valid=bool(to), scheme=to["scheme"] if to else "", login=bool(to and (to["user"] or to["password"])),
        encrypt=next((options[k] for k in ("sslmode", "ssl-mode", "tls", "ssl") if k in options), ""),
        way=options.get("authmechanism", ""), local=local))
    if plan["advice"]:
        return plan["advice"]
    if plan["lookup"]:
        to["servers"], more = look_up(to["servers"][0][0], http)
        to["options"] = more | options
    for host, port in to["servers"][:3]:
        port = port or plan["port"]
        try:
            name = validate(f"https://{host}:{port}").hostname
        except ValueError:
            return rules.database_outcome(provider + " private")
        # Kafka names its kinds of sign-in only after a wrong guess, and then wants a new connection.
        for _ in range(2):
            line = None
            try:
                line = Line(reach(name, port, validate, connect), name, time.monotonic() + 10)
                to["way"] = CHECKS[provider](line, to, plan["secure"])
                if not to["way"]:
                    return ""
            except Refused as e:
                return rules.database_outcome(provider + " " + e.code)
            except ssl.SSLCertVerificationError:
                return rules.database_outcome(provider + " certificate")
            except (OSError, ValueError, LookupError, struct.error):
                break  # Try the next server.
            finally:
                if line:
                    line.close()
    return rules.database_outcome(provider + " unreachable")
