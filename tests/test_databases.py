import base64
import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from blasto_node import databases
from blasto_node.connectors import Hub, validate_url
from blasto_node.i18n import t

# Recorded from real servers with synthetic passwords. The Worker replays them in cloudflare/test/databases.test.mjs.
SESSIONS = json.loads(Path(__file__).with_name("database_sessions.json").read_text(encoding="utf8"))


class Server:
    """Answers with the recorded bytes once the client has sent exactly what it sent before."""

    def __init__(self, steps):
        self.steps, self.sent = [list(x) for x in steps], b""

    def settimeout(self, seconds):
        assert seconds > 0

    def sendall(self, data):
        self.sent += data

    def recv(self, size):
        while self.steps:
            kind, *data = self.steps.pop(0)
            if kind == "client":
                self.expect(data[0])
            # The client asks for encryption by itself, so an answer never comes first.
            assert kind != "encrypt"
            if kind == "server":
                return bytes.fromhex(data[0])
            if kind == "close":
                return b""
        raise AssertionError("The client waits for more than the server sent")

    def expect(self, data):
        sent, self.sent = self.sent, b""
        assert sent.hex() == data, (sent.hex(), data)

    def wrap_socket(self, sock, server_hostname):
        """Encryption starts after exactly the recorded bytes, so nothing secret leaves before it."""
        assert sock is self and server_hostname == "localhost"
        if self.steps[0][0] == "client":
            self.expect(self.steps.pop(0)[1])
        assert self.steps.pop(0) == ["encrypt"] and not self.sent
        return self

    def close(self):
        self.expect("".join(x[1] for x in self.steps if x[0] == "client"))


class DatabaseTests(unittest.TestCase):
    def replay(self, session, connections):
        servers = [Server(x) for x in connections]
        opened = []

        def connect(address, timeout):
            opened.append(servers[len(opened)])
            return opened[-1]

        class Context:
            def wrap_socket(self, sock, server_hostname):
                return sock.wrap_socket(sock, server_hostname)

        with patch.object(databases, "nonce", lambda: base64.b64encode(bytes(range(18))).decode()), \
                patch.object(databases.ssl, "create_default_context", Context):
            found = databases.test(session["provider"], {"connection_url": session["address"]}, {}, urlsplit, None,
                                   local=True, connect=connect)
        self.assertEqual(len(opened), len(servers))
        return found

    def test_recorded_servers(self):
        for session in SESSIONS:
            with self.subTest(session["name"]):
                self.assertEqual(self.replay(session, session["connections"]), session["expected"])

    def test_a_server_must_prove_that_it_knows_the_password(self):
        session = next(x for x in SESSIONS if x["name"] == "pg scram plain")
        steps = json.loads(json.dumps(session["connections"]))
        final = next(x for x in steps[0] if x[0] == "server" and b"v=".hex() in x[1])
        at = final[1].index(b"v=".hex()) + 4
        final[1] = final[1][:at] + "41" * 4 + final[1][at + 8:]
        steps[0] = steps[0][:steps[0].index(final) + 1]
        self.assertEqual(self.replay(session, steps), "hub_database_unreachable")

    def test_rabbitmq_without_a_name_signs_in_as_guest_so_it_needs_encryption(self):
        def connect(address, timeout):
            raise AssertionError("connected")
        self.assertEqual(databases.test("rabbitmq", {"connection_url": "amqp://rabbit.example.com"}, {}, urlsplit, None, connect=connect),
                         "hub_database_encrypt")

    def test_a_password_is_prepared_as_postgresql_and_mongodb_do(self):
        for typed, sent in (("a\u00adb", "ab"), ("a\u00a0b", "a b"), ("\ufb01x", "fix"), ("\ufb01\u0001", "\ufb01\u0001"), ("\u00ad", "\u00ad"), ("p@ss", "p@ss"), ("\u00aa", "a")):
            self.assertEqual(databases.prepare(typed), sent)

    def test_addresses(self):
        def parts(provider, text):
            found = databases.parse(provider, text)
            return found and [found[k] for k in ("scheme", "user", "password", "servers", "name", "options")]

        self.assertEqual(parts("postgres", "postgres://a%40b:c%3Ad:e@DB.example.com/shop?sslmode=require&x="),
                         ["postgres", "a@b", "c:d:e", [("db.example.com", 0)], "shop", {"sslmode": "require"}])
        self.assertEqual(parts("kafka", "a.example.com:9092,b.example.com"),
                         ["kafka", "", "", [("a.example.com", 9092), ("b.example.com", 0)], "", {}])
        self.assertEqual(parts("redis", "rediss://[::1]:6380")[3], [("[::1]", 6380)])
        for text in ("", "db.example.com", "postgres://", "postgres://a b", "postgres://%zz@db.example.com", "postgres://a@b@c",
                     "postgres://db.example.com:port", "postgres://db.example.com\n"):
            self.assertIsNone(parts("postgres", text), text)

    def test_lookup_keeps_only_servers_of_the_same_domain(self):
        asked = []

        def http(method, url, headers, body):
            asked.append(url)
            if "type=SRV" in url:
                return {"Answer": [{"type": 33, "data": "0 0 27017 a.x.example.com."}, {"type": 33, "data": "0 0 27017 evil.test."},
                                   {"type": 5, "data": "other"}]}
            return {"Answer": [{"type": 16, "data": '"authSource=admin&replicaSet=r"'}]}

        self.assertEqual(databases.look_up("db.x.example.com", http), ([("a.x.example.com", 27017)], {"authsource": "admin"}))
        self.assertEqual(asked[0], "https://cloudflare-dns.com/dns-query?name=_mongodb._tcp.db.x.example.com&type=SRV")


class DatabaseConnections(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict(os.environ, BLASTO_CONNECTOR_KEY="synthetic")
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("BLASTO_ALLOW_LOCAL_CONNECTORS", None)
        self.hub = Hub(Path(folder.name))

    def check(self, provider, address, **more):
        reply = self.hub.handle("POST", "accounts", dict(provider=provider, credentials=dict(connection_url=address), **more))
        self.assertNotIn("test_secret", json.dumps(reply))
        return self.hub.handle("POST", f"accounts/{reply['account']['id']}/test", {})

    def refused(self, provider, address, key):
        status, reply, _ = self.check(provider, address)
        self.assertEqual((status, reply["error"]), (400, t("hub_database_" + key)))

    def test_refusals_before_a_password_leaves(self):
        with patch.object(socket, "create_connection", side_effect=AssertionError):
            for provider, address, key in (
                ("postgres", "db.example.com", "address"),
                ("postgres", "postgres://sam:test_secret@db.example.com/shop?sslmode=disable", "encrypt"),
                ("redis", "redis://:test_secret@cache.example.com", "encrypt"),
                ("rabbitmq", "amqp://sam:test_secret@rabbit.example.com", "encrypt"),
                ("mongodb", "mongodb+srv://db.example.com/?authMechanism=MONGODB-AWS", "sign_in"),
                ("postgres", "postgres://sam:test_secret@10.0.0.5/shop", "private"),
                ("mysql", "mysql://sam:test_secret@localhost/shop", "private"),
                ("memcached", "memcache://169.254.169.254", "private"),
            ):
                with self.subTest(address):
                    self.refused(provider, address, key)

    def test_a_name_that_leads_to_a_private_address_is_refused(self):
        with patch.object(socket, "getaddrinfo", return_value=[(0, 0, 0, "", ("127.0.0.1", 6379))]), \
                patch.object(socket, "create_connection", side_effect=AssertionError):
            self.refused("redis", "rediss://cache.example.com", "unreachable")

    def test_the_next_address_of_a_name_is_tried(self):
        places = [(0, 0, 0, "", (x, 6379)) for x in ("2606:4700::1", "127.0.0.1", "93.184.216.34", "93.184.216.34")]
        with patch.object(socket, "getaddrinfo", return_value=places), \
                patch.object(databases, "CHECKS", dict(redis=lambda line, to, secure: None)):
            tried = []

            def connect(address, timeout):
                tried.append(address[0])
                if ":" in address[0]:
                    raise OSError()
                return socket.socket()

            found = databases.test("redis", {"connection_url": "rediss://cache.example.com"}, {}, validate_url, None, connect=connect)
        self.assertEqual((found, tried), ("", ["2606:4700::1", "93.184.216.34"]))

    def test_a_working_sign_in(self):
        with patch.object(databases, "test", return_value="") as tested:
            reply = self.check("kafka", " kafka.example.com:9092 ", settings=dict(username="sam"),
                               password=" test_secret ")
        self.assertEqual((reply["health"], reply["account"]["settings"]), ("ok", {"username": "sam"}))
        # White space can be part of a password.
        self.assertEqual(tested.call_args.args[:3], ("kafka", {"connection_url": "kafka.example.com:9092", "password": " test_secret "},
                                                     {"username": "sam"}))


if __name__ == "__main__":
    unittest.main()
