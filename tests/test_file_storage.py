"""Local object storage, file endpoints, and optional file_server nodes."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from blasto_node.cli import build_parser
from blasto_node.file_servers import serve_objects
from blasto_node.fleet import Denied, Fleet, FileDownload
from blasto_node.storage import Storage, check_key, validate_config


class FileStorageTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fleet = Fleet(self.root)
        self.enterContext(patch.dict(os.environ, CORE_API_TOKEN="admin-token"))

    def api(self, path, body=None, token="admin-token", method=None):
        return self.fleet.handle(method or ("GET" if body is None else "POST"), "/api/" + path,
                                 body if body is not None else {}, "Bearer " + token, "https://example.test")

    def test_local_keys_listing_and_restart(self):
        store = Storage(self.root, {})
        store.object("docs/readme.txt", b"hello")
        self.assertEqual(store.object("docs/readme.txt"), b"hello")
        self.assertEqual(store.list_objects("docs"), ["docs/readme.txt"])
        for bad in ("../secret", "/abs", "a/../b", "a//b", "a\\b"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                check_key(bad)
        restarted = Storage(self.root, {})
        self.assertEqual(restarted.object("docs/readme.txt"), b"hello")
        self.assertTrue((self.root / "objects" / "docs" / "readme.txt").is_file())

    def test_custom_directory_and_http_endpoint(self):
        custom = self.root / "custom-objects"
        Storage(self.root, {"directory": str(custom)}).object("a.txt", b"x")
        self.assertEqual((custom / "a.txt").read_bytes(), b"x")
        s3 = dict(objects="s3", bucket="backup", region="auto", endpoint="http://minio:9000")
        with self.assertRaises(ValueError):
            validate_config(s3)
        self.assertEqual(validate_config(s3 | {"allow_http_endpoint": "true"})["endpoint"], "http://minio:9000")

    def test_file_endpoints_survive_restart(self):
        self.api("files/notes/today.txt", b"persist-me", method="PUT")
        listed = self.api("files")
        self.assertEqual(listed["keys"], ["notes/today.txt"])
        downloaded = self.api("files/notes/today.txt")
        self.assertIsInstance(downloaded, FileDownload)
        self.assertEqual(downloaded.body, b"persist-me")
        restarted = Fleet(self.root)
        again = restarted.handle("GET", "/api/files/notes/today.txt", {}, "Bearer admin-token", "https://example.test")
        self.assertEqual(again.body, b"persist-me")
        with self.assertRaises(Denied):
            self.api("files/notes/today.txt", token="wrong")
        self.api("files/notes/today.txt", method="DELETE")
        self.assertEqual(self.api("files")["keys"], [])

    def test_file_server_cli_and_node_backend(self):
        args = build_parser().parse_args([
            "file-server", "--control-plane", "https://core.example.org", "--token", "node-token",
            "--node-id", "files-1", "--directory", str(self.root / "fs1"), "--port", "0",
        ])
        self.assertEqual(args.command, "file-server")
        servers = []
        tokens = []
        try:
            for name in ("files-1", "files-2"):
                token = self.api("nodes/tokens", {"role": "file_server"})["token"]
                tokens.append(token)
                directory = self.root / name
                directory.mkdir()
                httpd = serve_objects(directory, token, "127.0.0.1", 0)
                servers.append(httpd)
                self.api("nodes/register", dict(node_id=name, role="file_server",
                                                endpoint_url=f"http://127.0.0.1:{httpd.server_port}"), token)
                self.api(f"nodes/{name}/heartbeat", {"catch_up": True}, token)
            self.assertIsNone(self.api("nodes/files-1/claim", {}, tokens[0])["task"])
            self.api("storage/config", {"objects": "node"}, method="PUT")
            self.api("files/shared/doc.txt", b"replicated", method="PUT")
            copies = [Storage(self.root / name, {"directory": str(self.root / name / "objects")})
                      for name in ("files-1", "files-2")]
            present = [store.object("owner/shared/doc.txt", method="HEAD") for store in copies]
            self.assertEqual(sum(present), 2)
            downloaded = self.api("files/shared/doc.txt")
            self.assertEqual(downloaded.body, b"replicated")
            copies[0].object("owner/shared/doc.txt", method="DELETE")
            self.api("nodes/files-1/heartbeat", {"catch_up": True}, tokens[0])
            self.assertTrue(copies[0].object("owner/shared/doc.txt", method="HEAD"))
            listing = json.dumps(self.api("nodes"))
            self.assertNotIn(tokens[0], listing)
            self.assertNotIn("file_secrets", listing)
        finally:
            for httpd in servers:
                httpd.shutdown()
                httpd.server_close()
