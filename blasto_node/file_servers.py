"""Optional file_server nodes that store objects for the node backend."""

import hmac
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from .model_servers import endpoint_url
from .storage import Storage, check_key, verify_link


def file_server(data, now):
    return dict(node_id=data["node_id"], role="file_server", providers=[],
                endpoint_url=endpoint_url(data["endpoint_url"]),
                labels=data.get("labels", []) if isinstance(data.get("labels", []), list) else [],
                last_heartbeat=now, retry_at=0)


class FileStore:
    def __init__(self, directory, token):
        self.storage = Storage(directory, {"objects": "local", "directory": str(Path(directory) / "objects")})
        self.token = token

    def authorized(self, handler, method, key):
        header = handler.headers.get("Authorization", "")
        if header.startswith("Bearer ") and hmac.compare_digest(header[7:].encode(), self.token.encode()):
            return True
        query = parse_qs(urlsplit(handler.path).query)
        return verify_link(self.token, method, key, (query.get("exp") or [""])[0], (query.get("sig") or [""])[0])


def serve_objects(directory, token, host, port):
    store = FileStore(directory, token)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send_bytes(self, body, code=200, mime="application/octet-stream"):
            self.send_response(code)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def object_key(self):
            path = unquote(self.path.partition("?")[0])
            if path == "/objects":
                return ""
            if path.startswith("/objects/"):
                return path[len("/objects/"):]
            return None

        def handle_object(self):
            key = self.object_key()
            if key is None:
                return self.send_bytes(b"", 404)
            method = "GET" if self.command in ("GET", "HEAD") and key == "" else self.command
            if not store.authorized(self, self.command, key):
                return self.send_bytes(b"", 401)
            try:
                if key == "":
                    if self.command != "GET":
                        return self.send_bytes(b"", 405)
                    body = json.dumps(store.storage.list_objects()).encode()
                    return self.send_bytes(body, mime="application/json")
                check_key(key)
                if self.command == "PUT":
                    length = int(self.headers.get("Content-Length", 0))
                    if not 0 <= length <= 16000000:
                        return self.send_bytes(b"", 400)
                    store.storage.object(key, self.rfile.read(length))
                    return self.send_bytes(b"", 204)
                if self.command == "HEAD":
                    return self.send_bytes(b"", 200 if store.storage.object(key, method="HEAD") else 404)
                if self.command == "GET":
                    if not store.storage.object(key, method="HEAD"):
                        return self.send_bytes(b"", 404)
                    return self.send_bytes(store.storage.object(key))
                if self.command == "DELETE":
                    store.storage.object(key, method="DELETE")
                    return self.send_bytes(b"", 204)
                return self.send_bytes(b"", 405)
            except (ValueError, OSError):
                return self.send_bytes(b"", 400)

        do_GET = do_PUT = do_HEAD = do_DELETE = handle_object

    httpd = ThreadingHTTPServer((host, port), Handler)
    thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
    thread.start()
    return httpd


def advertised_url(host, port, explicit=""):
    if explicit:
        return endpoint_url(explicit)
    advertised = host if host not in ("0.0.0.0", "::") else "127.0.0.1"
    return f"http://{advertised}:{port}"
