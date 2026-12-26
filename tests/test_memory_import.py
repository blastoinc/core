import io
import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from secrets import token_hex
from unittest.mock import patch

from blasto_node import memory_import
from blasto_node.system_context import SystemContextStore
from blasto_node.tenants import user_root
from test_system_context import SystemContextApi


def archive(files):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as target:
        for name, content in files.items():
            target.writestr(name, content)
    return data.getvalue()


class ImportTests(SystemContextApi):
    def preview(self, text, token=None, status=200, **fields):
        return self.api("POST", "/import/preview", dict(text=text, **fields), status, token=token)

    def upload(self, name, data, status=200, token=None, scope="user"):
        body = (f'--test\r\nContent-Disposition: form-data; name="scope"\r\n\r\n{scope}\r\n'
                f'--test\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
                'Content-Type: application/octet-stream\r\n\r\n').encode() + data + b"\r\n--test--\r\n"
        return self.api("POST", "/import/preview", body, status, token=token,
                        content_type="multipart/form-data; boundary=test")

    def commit(self, draft, items, token=None, status=200, **fields):
        return self.api("POST", "/import/commit", dict(preview_id=draft["preview_id"], items=items, **fields),
                        status, token=token)

    def test_conversation_formats_filter_messages_and_extract_project_instructions(self):
        chatgpt = json.dumps([dict(mapping={
            "u": dict(message=dict(author=dict(role="user"), content=dict(parts=[
                "I work as a botanist. Remember that purple is best. What's next?"]))),
            "a": dict(message=dict(author=dict(role="assistant"), content=dict(parts=["I prefer blue."]))),
            "s": dict(message=None),
        })])
        claude = json.dumps([dict(project_instructions="Use native plants", chat_messages=[
            dict(sender="human", text="I love moss. Tell me more."),
            dict(sender="assistant", text="My name is Fern."),
        ])])
        for name, value, categories in (("chatgpt_export", chatgpt, ["background", "preference"]),
                                        ("claude", claude, ["convention", "interest"])):
            for result in (self.preview(value, format=name), self.upload("conversations.json", value.encode()),
                           self.upload("export.zip", archive({"conversations.json": value}))):
                self.assertEqual(result["format_detected"], name)
                self.assertEqual([i["category"] for i in result["items"]], categories)
                self.assertNotRegex(json.dumps(result), "blue|Fern|next|more")
        self.assertFalse(self.store.path.exists())
        self.assertFalse(self.store.company_path.exists())

    def test_flat_claude_rows_and_invalid_source_shapes(self):
        draft = self.preview(json.dumps([{"sender": "assistant", "content": "I love blue"},
                                         {"sender": "human", "content": "I love green"}]))
        self.assertEqual(draft["format_detected"], "claude")
        item, = draft["items"]
        self.assertEqual(item["content"], "I love green")
        self.assertFalse(item["pinned"])
        self.preview("   ", status=400)
        for fmt in ("auto", "json", "blasto"):
            self.preview('{"content":"Wrong shape"}', format=fmt, status=400)

    def test_text_cursor_markdown_and_json(self):
        for source in ("chatgpt", "chatgpt_memory", "claude", "generic", "text", "markdown"):
            result = self.preview('1. "Use short sentences"\n- My goal is clarity\nab', source=source)
            self.assertEqual([i["content"] for i in result["items"]], ["Use short sentences", "My goal is clarity"])
            self.assertEqual(result["items"][1]["category"], "goal")
        mdc = b"---\ndescription: Only here\nglobs: *.py\nalwaysApply: true\n---\n# Conventions\n- Use Ruff"
        for draft in (self.upload("python.mdc", mdc), self.upload(".cursorrules", b"Use Ruff"),
                      self.preview(mdc.decode(), format="cursor")):
            self.assertEqual(draft["format_detected"], "cursor")
            self.assertEqual([(i["category"], i["content"]) for i in draft["items"]], [("convention", "Use Ruff")])
        values = ["I prefer JSON", dict(content="New idea", category="project_learning")]
        for draft in (self.preview(json.dumps(values), format="json"), self.preview(json.dumps(values))):
            self.assertEqual([i["category"] for i in draft["items"]], ["preference", "project_learning"])
        long = self.preview("I prefer text. " + "x" * 530)["items"]
        self.assertEqual([len(i["content"]) for i in long], [14, 500])

    def test_commit_requires_owned_current_preview_and_only_saves_checked_items(self):
        self.assertFalse(self.api()["multi_user"])
        member = self.personal_token("alice")
        self.assertTrue(self.api()["multi_user"])
        self.api("POST", "/import/preview", {"text": "Private"}, 401, authorized=False)
        self.api("PUT", "/settings", dict(auto_learn=False), token=member)
        draft = self.preview("Private\nSecond\nThird", member)
        self.assertEqual(self.api(token=member)["revision"], 1)
        self.assertTrue(all(i["selected"] for i in draft["items"]))
        self.commit(draft, [0], status=404, user_ref="alice")
        self.commit(draft, [0], member, 403, scope="global")
        for bad in (-1, 3, True, {"index": 0, "candidate_id": "c2"}, {"candidate_id": "unknown"}):
            self.commit(draft, [0, bad], member, 400)
        self.assertFalse(self.api(token=member)["entries"])
        items = [dict(index=0, selected=False), dict(candidate_id="c2", content="Edited", category="goal"), 1]
        result = self.commit(draft, items, member, sync=False, peers={"vibe_url": "https://ignored.test"},
                             peer_tokens={"vibe_token": "ignored"}, auto_learn=True)
        self.assertEqual((result["imported_count"], result["skipped_count"]), (1, 2))
        state = self.api(token=member)
        self.assertFalse(state["auto_learn"] or state["peers"]["vibe_url"] or state["peer_auth"]["vibe"])
        entry, = state["entries"]
        self.assertEqual((entry["category"], entry["content"]), ("goal", "Edited"))
        self.assertEqual(entry["source_ref"], "import:generic:" + draft["preview_id"])
        self.assertFalse(self.api()["entries"])
        self.commit(draft, [0], member, 404)
        path = user_root(self.root, "alice") / memory_import.PREVIEWS
        self.assertNotIn(draft["preview_id"], path.read_text())

    def test_blasto_duplicates_and_explicit_revival(self):
        member = self.personal_token("alice")
        self.api("POST", "/learn", dict(content="Lost", explicit=True), token=member)
        self.api("POST", "/clear", dict(confirm="CLEAR"), token=member)
        self.api("POST", "/learn", dict(content="Still here", explicit=True), token=member)
        items = [dict(content="Imported", category="interest", pinned=True, scope="global"),
                 dict(content="STILL    HERE"), dict(content="lost")]
        draft = self.preview(json.dumps(dict(entries=items)), member)
        self.assertEqual(draft["format_detected"], "blasto")
        self.assertEqual(draft["items"][0]["note"], "company_as_personal")
        self.assertEqual([i["status"] for i in draft["items"]], ["new", "duplicate", "forgotten_before"])
        self.assertEqual([i["selected"] for i in draft["items"]], [True, False, False])
        self.assertEqual(draft["candidates"][2]["status"], "previously_forgotten")
        self.assertEqual(self.preview("Lost")["items"][0]["status"], "new")
        result = self.commit(draft, [0, 1, 2], member)
        self.assertEqual((result["imported_count"], result["merged_count"]), (1, 2))
        restored, merged, imported = self.api(token=member)["entries"]
        self.assertEqual((restored["version"], restored["clear_epoch"], merged["version"]), (3, 1, 2))
        self.assertTrue(imported["pinned"])
        self.assertEqual((imported["category"], imported["scope"]), ("interest", "user"))
        self.assertFalse(self.api(path="?scope=global")["entries"])

    def test_expiration_and_concurrent_single_use(self):
        with patch.object(memory_import, "time") as clock:
            clock.time.return_value = 1000
            draft = self.preview("Temporary")
            self.assertEqual(datetime.fromisoformat(draft["expires_at"]).timestamp(), 2800)
            clock.time.return_value = 2800
            self.commit(draft, [0], status=404)
            self.assertNotIn("Temporary", (self.root / memory_import.PREVIEWS).read_text())
            self.preview("Abandoned")
            clock.time.return_value += 1801
            memory_import.expire_previews(self.root)
            self.assertNotIn("Abandoned", (self.root / memory_import.PREVIEWS).read_text())
        draft = self.preview("Single use")

        def commit(_):
            try:
                body = dict(preview_id=draft["preview_id"], items=[0])
                SystemContextStore(self.root).request("POST", "import/commit", body)
                return 200
            except LookupError:
                return 404

        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(commit, range(2))), [200, 404])
        self.assertEqual(self.api()["revision"], 1)

    def test_redaction_and_no_stored_raw_input(self):
        vectors = json.loads(Path(__file__).with_name("context_redaction.json").read_text())
        raw = vectors["secret"]
        draft = self.preview(json.dumps(raw + ["Useful note 123-45-6789", "Placeholder", "Safe note"]))
        self.assertEqual(draft["counts"]["dropped_secret"], len(raw))
        self.assertEqual(draft["items"][-3]["status"], "secret_removed")
        self.assertEqual(draft["items"][-3]["content"], "Useful note [REDACTED]")
        for output in (json.dumps(draft), (self.root / memory_import.PREVIEWS).read_text()):
            for secret in raw:
                self.assertNotIn(secret, output)
        edits = [dict(index=i, content="Attempted revival") for i in range(len(raw))]
        edits.extend([dict(index=len(raw) + 1, content="Edited 123-45-6789"),
                      dict(index=len(raw) + 2, content="Bearer synthetic.test")])
        result = self.commit(draft, edits)
        self.assertEqual(result["skipped_count"], len(raw) + 1)
        self.assertEqual([e["content"] for e in self.api()["entries"]], ["Edited [REDACTED]"])
        contacts = vectors["personal"]
        company = self.preview("\n".join(contacts), scope="global")
        self.assertEqual(len(company["items"]), len(contacts))
        self.assertTrue(all(i["status"] == "secret_removed" and not i["selected"] for i in company["items"]))
        self.assertTrue(all(i["status"] == "new" for i in self.preview("\n".join(contacts))["items"]))
        self.commit(company, [dict(index=0, content="Call " + contacts[1])], scope="global")
        self.assertEqual(self.api(path="?scope=global")["entries"][0]["content"], "Call [REDACTED]")

    def test_company_rbac_and_peer_sync(self):
        member = self.personal_token("alice")
        admin = self.personal_token("bob", "admin")
        self.preview("Private", member, 403, scope="global")
        self.upload("input.txt", b"Private", 403, token=member, scope="global")
        company = self.preview("We use tests", admin, scope="global")
        self.commit(company, [0], admin, 404)
        self.commit(company, [0], member, 403, scope="global")
        self.commit(company, [0], status=404, scope="global")
        key = token_hex()
        self.api("PUT", "/settings", dict(bots_url="https://bots.test", peer_tokens=dict(bots_token=key)))
        personal = self.preview("Personal", member)
        with patch("urllib.request.build_opener") as build:
            send = build.return_value.open
            send.side_effect = [io.BytesIO(b'{"ok":true}'), io.BytesIO(b'{"ok":true,"global_entries":[]}')]
            self.commit(personal, [0], member)
            result = self.commit(company, [0], admin, scope="global")
            self.assertTrue(result["peers"]["bots"]["ok"])
            first, second = [call.args[0] for call in send.call_args_list]
            self.assertEqual(first.get_header("Authorization"), "Bearer " + key)
            user, org = json.loads(first.data), json.loads(second.data)
            self.assertEqual(user["user_ref"], "alice")
            self.assertNotIn("global_entries", user)
            self.assertNotIn("entries", org)
            self.assertEqual(org["org_id"], "default")
            self.assertEqual(org["global_entries"][0]["status"], "approved")
            self.assertNotIn("updated_by", org["global_entries"][0])
        self.assertEqual(self.api(path="?scope=global", token=member)["entries"][0]["content"], "We use tests")
        self.assertEqual(self.api(path="?scope=global")["entries"][0]["updated_by"], "bob")

    def test_zip_allowlist_traversal_and_limits(self):
        files = {".cursor/rules/file.mdc": "# Title\n- Use tabs", ".cursorrules": "Use tests",
                 "../.cursorrules": "Ignored", "notes.txt": "Ignored", "C:\\.cursorrules": "Ignored",
                 "/.cursorrules": "Ignored", "..\\conversations.json": "invalid"}
        draft = self.upload("rules.zip", archive(files))
        self.assertEqual([i["content"] for i in draft["items"]], ["Use tabs", "Use tests"])
        self.upload("notes.zip", b"malformed", 400)
        self.upload("notes.zip", archive({"child.zip": archive(files)}), 400)
        many = archive({str(i): "" for i in range(2001)})
        with patch.object(zipfile, "ZipFile") as parse:
            self.upload("notes.zip", many, 413)
            # A false count must not make ZipFile allocate an unbounded list.
            self.upload("notes.zip", many[:-12] + b"\x01\x00" + many[-10:], 400)
            parse.assert_not_called()
        good = archive({".cursorrules": "Use tests"})
        directory = int.from_bytes(good[-6:-2], "little")
        for offset, value in ((directory + 8, 1), (directory + 10, 12), (30, 0x2f2f), (0, 0), (directory + 24, 10),
                              (len(good) - 14, 0), (len(good) - 10, 1), (len(good) - 2, 1)):
            with self.subTest(offset=offset):
                self.upload("rules.zip", good[:offset] + value.to_bytes(2, "little") + good[offset + 2:], 400)
        self.upload("notes.zip", archive({"extra": b"x" * (50 * 1024**2 + 1)}), 413)
        with patch.object(memory_import, "UPLOAD_LIMIT", 128):
            self.upload("notes.zip", archive(files), 413)
        self.preview("x" * (1024**2 + 1), status=413)
        self.preview("Item\n" * 1001, status=413)
        self.preview("Text", format="unknown", status=400)
        self.preview("bad json", format="json", status=400)
        self.assertFalse(self.api()["entries"])
