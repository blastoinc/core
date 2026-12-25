import hashlib
import json
import os
import tempfile
import unittest
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from blasto_node import help_docs, prompt_compression
from blasto_node.fleet import Fleet
from blasto_node.prompt_compression import (
    LEGEND, StreamExpander, compress_messages, expand_message, expand_text,
)

# cloudflare/test/prompt_compression.test.mjs checks the Worker's program against the same file.
CASES = json.loads(Path(__file__).with_name("prompt_compression_cases.json").read_text())
NAME, ROUTE = "blasto-worker-03", "/api/nodes/ai-chat"
SYSTEM = {"role": "system", "content": f"Answer  briefly about {NAME}.  \n\n\n"}
LOG = f"INFO worker={NAME} path={ROUTE} status=ok  \n" * 12


def user(content):
    return {"role": "user", "content": content}


class CompressionTests(unittest.TestCase):
    def test_shared_cases(self):
        for case in CASES["prompts"]:
            with self.subTest(case["name"]):
                messages = deepcopy(case["messages"])
                sent, aliases = compress_messages(messages)
                self.assertEqual(messages, case["messages"])
                self.assertEqual(([m["content"] for m in sent], aliases), (case["sent"], case["aliases"]))
                self.assertEqual(sent is not messages, case["changed"])
                self.assertEqual([m["role"] for m in sent], [m["role"] for m in messages])
        for case in CASES["large"]:
            with self.subTest(case["name"]):
                text = "".join(part * count for part, count in case["pieces"])
                self.assertGreater(len(text.encode()), 65536)
                sent, aliases = compress_messages([CASES["prompts"][0]["messages"][0], user(text)])
                sent = sent[1]["content"]
                self.assertEqual((len(sent), aliases, sent != text), (case["length"], case["aliases"], case["changed"]))
                self.assertEqual(hashlib.sha256(sent.encode()).hexdigest(), case["sha256"])
        for case in CASES["replies"]:
            self.assertEqual(expand_text(case["text"], case["aliases"]), case["expanded"])

    def test_every_line_with_text_survives_and_aliases_round_trip(self):
        messages = [SYSTEM, user("Logs:\n" + LOG), {"role": "tool", "content": LOG}]
        sent, aliases = compress_messages(messages)
        self.assertEqual(sorted(aliases), [ROUTE, NAME])
        self.assertEqual(sent[0], SYSTEM)
        legend, _, body = sent[1]["content"].partition("\n")
        self.assertTrue(legend.startswith(LEGEND))
        self.assertNotIn(LEGEND, body + sent[2]["content"])
        for before, after in zip(messages[1:], (body, sent[2]["content"])):
            self.assertEqual(expand_text(after, aliases), "\n".join(x.rstrip() for x in before["content"].split("\n")))

    def test_json_keeps_strings_and_literals(self):
        values = [{"code": "def f():\n    return  1\n\n\n", "n": [1.0, -2e5, None, True]}, [], [[{}]]]
        for indent in (None, 1, 4):
            sent, _ = compress_messages([user("Data:\n" + json.dumps(values, indent=indent))])
            self.assertEqual(sent[0]["content"], "Data:\n" + json.dumps(values, separators=(",", ":")))
        for text in ("[1 2]", "[1,]", '{"a"}', '{"a": 1]', "{'a': 1}", "[+1]", "[1.]", '["a\tb" ]', "[ " * 101 + "]" * 101):
            self.assertEqual(compress_messages([user(text)]), ([user(text)], []))
        # Repeated numbers never become aliases, which would leave invalid JSON.
        samples = {"samples": [1.2345678901234567e-20] * 12}
        sent, aliases = compress_messages([user(json.dumps(samples))])
        self.assertEqual((json.loads(sent[0]["content"]), aliases), (samples, []))
        # Repeated keys and number spellings are not rewritten.
        self.assertEqual(compress_messages([user('{ "a": 1.00, "a": 1E2 }')])[0], [user('{"a":1.00,"a":1E2}')])

    def test_streams_split_anywhere(self):
        for case in CASES["replies"]:
            for size in range(1, 10):
                stream, text = StreamExpander(case["aliases"]), case["text"]
                parts = [stream.feed(text[i:i + size]) for i in range(0, len(text), size)]
                self.assertEqual("".join([*parts, stream.flush()]), case["expanded"])
                self.assertEqual(stream.flush(), "")
        stream = StreamExpander([NAME])
        self.assertEqual([stream.feed(c) for c in ("on ~", "1", "~ now", " ~x")], ["on ", "", NAME + " now", " ~x"])

    def test_failures_keep_the_original(self):
        messages = [SYSTEM, user(LOG)]
        for name in ("_squeeze", "_json", "_alias"):
            with self.subTest(name), patch.object(prompt_compression, name, side_effect=RuntimeError):
                self.assertEqual(compress_messages(messages), (messages, []))
        for odd in ([user("a  \n\n\n\ud800")], [None], ["x"], [{}], [user(None)], None, [], [user("a  \n\n\nb")] * 513):
            self.assertEqual(compress_messages(odd), (odd, []))
        parts = user([{"type": "text", "text": "\ud800"}])
        self.assertEqual(compress_messages([parts, user("a  ")])[0], [parts, user("a")])
        reply = {"content": "~1~"}
        with patch.object(prompt_compression, "_expand", side_effect=RuntimeError):
            self.assertEqual(expand_text("~1~", [NAME]), "~1~")
            self.assertEqual(expand_message(reply, [NAME]), reply)
            stream = StreamExpander([NAME])
            self.assertEqual(stream.feed("~1") + stream.feed("~") + stream.flush(), "~1~")
        for same in ("~1~" + "x" * 900_000, "~1~" * 5000 + "x" * 880_000, "~1~\ud800"):
            self.assertEqual(expand_text(same, ["n" * 200]), same)
        self.assertEqual(expand_message({"content": "~1~\ud800"}, [NAME]), {"content": NAME + "\ud800"})


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"CORE_API_TOKEN": "installation-test"}, clear=True))
        self.fleet = Fleet(Path(self.enterContext(tempfile.TemporaryDirectory())))

    def api(self, path, body=None, method=None, token="installation-test"):
        return self.fleet.handle(method or ("GET" if body is None else "POST"), "/api/" + path,
                                 body or {}, "Bearer " + token, "")

    def chat(self, path, request, token):
        """Send a repetitive chat whose reply uses the aliases, and return the provider's copy."""
        request = dict(request, messages=[SYSTEM, user(LOG)])
        original = deepcopy(request["messages"])
        message = dict(content="~1~ and ~2~ or ~3~", tool_calls=[{"function": {"arguments": '{"id":"~2~"}'}}])
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": message}]}) as send:
            reply = self.api(path, request, token=token)["choices"][0]["message"]
            sent = send.call_args.args[2]["messages"]
            self.assertEqual(reply, dict(content=f"{ROUTE} and {NAME} or ~3~",
                                         tool_calls=[{"function": {"arguments": json.dumps({"id": NAME}, separators=(",", ":"))}}]))
            self.assertEqual(request["messages"], original)
            self.assertEqual(sent, compress_messages(original)[0])
            self.assertEqual(sent[0], SYSTEM)
            self.assertTrue(sent[1]["content"].startswith(f"{LEGEND} ~1~={ROUTE} ~2~={NAME}\nINFO worker=~2~"))
            # A marker sign only in a tool call counts too, because the provider could repeat it.
            tool = {"role": "assistant", "content": "Reading.", "tool_calls": [
                {"id": "call", "type": "function", "function": {"name": "read", "arguments": '{"path":"~1~"}'}}]}
            marked = dict(request, messages=[*original, tool])
            self.assertEqual(self.api(path, marked, token=token)["choices"][0]["message"], message)
            self.assertEqual(send.call_args.args[2]["messages"], [*original, tool])
            with patch.object(prompt_compression, "_compress", side_effect=RuntimeError):
                self.assertEqual(self.api(path, request, token=token)["choices"][0]["message"], message)
            self.assertEqual(send.call_args.args[2]["messages"], original)
        audit = json.dumps(self.api("trust/audit"))
        self.assertNotIn(LEGEND, audit)
        self.assertIn(f"{ROUTE} and {NAME} or ~3~", audit)
        return send.call_args.args[2]

    def test_ai_chat(self):
        model = "gpt-6.3-astra"
        options = {"base_url": "https://api.openai.com/v1", "api_key_env": "OPENAI_API_KEY"}
        self.api("ai/keys/global/openai", {"api_key": "shared-2000"}, "PUT")
        self.api("config", dict(allow_paid_fallback=True, providers={
            "chat": dict(type="openai_compatible", model=model, options=options)}), "PUT")
        prompt = "Stored  \n\n\n\n" + LOG
        self.api("tasks/submit", dict(id="job", prompt=prompt, provider="chat", model=model))
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id="cpu", providers=["chat"], ai_proxy=True,
                                        requires_env={"chat": "OPENAI_API_KEY"}), token=token)
        claim = self.api("nodes/cpu/claim", {}, token=token)
        self.assertEqual(claim["task"]["prompt"], prompt)
        payload = self.chat("nodes/ai-chat", dict(provider="chat", model=model, lease_id=claim["lease_id"]), token)
        self.assertEqual(sorted(payload), ["messages", "model"])
        self.assertEqual(self.api("jobs/job")["prompt"], prompt)

    def test_an_expanded_credential_stays_private(self):
        token = "cloudflare-secret-token-1234"
        self.api("workers-ai/connect", dict(account_id="demo", token=token))
        self.api("config", dict(allow_paid_fallback=True, providers={"workers_ai": {"model": "@cf/test"}}), "PUT")
        worker = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id="cpu", providers=["workers_ai"]), token=worker)
        with patch("blasto_node.fleet.request_json", return_value={"choices": [{"message": {"content": "~1~"}}]}):
            reply = self.api("nodes/workers-ai", dict(model="@cf/test", messages=[user(f"use {token} " * 20)]), token=worker)
        self.assertEqual(reply[0], 502)

    def test_workers_ai(self):
        self.api("workers-ai/connect", dict(account_id="demo", token="cloudflare-token"))
        self.api("config", dict(allow_paid_fallback=True, providers={"workers_ai": {"model": "@cf/test"}}), "PUT")
        token = self.api("nodes/tokens", {})["token"]
        self.api("nodes/register", dict(node_id="cpu", providers=["workers_ai"]), token=token)
        self.chat("nodes/workers-ai", dict(model="@cf/test"), token)

    def test_help(self):
        secret = "BLASTO_AI_" + b"service:owner".hex()
        os.environ[secret] = json.dumps(dict(provider="openai", model="gpt-6.3-astra", api_key="private"))
        docs = [dict(id="report", title="Reports", body=f"Choose  Export on {NAME}.  \n\n\n\nDone.")]
        question = user(f"Reports on {NAME} and {ROUTE}?  \n\n\n\nThanks")
        turns = [question, {"role": "assistant", "content": f"See {NAME} and {ROUTE}."}] * 6 + [question]
        body = dict(product="bots", messages=turns, docs=docs)
        sent, replies = [], ["Export ~2~ [report]"] * 3 + ["~2~" * 1000]

        def reply(request, timeout):
            sent.append(json.loads(request.data)["messages"])
            return BytesIO(json.dumps({"choices": [{"message": {"content": replies.pop(0)}}]}).encode())

        with patch.object(help_docs.urllib.request, "build_opener") as opener:
            opener.return_value.open.side_effect = reply
            answer = self.api("help/ask", body)
            with patch.object(prompt_compression, "_compress", side_effect=RuntimeError):
                plain = self.api("help/ask", body)
            self.api("help/ask", dict(body, docs=[dict(docs[0], body="See ~/reports")]))
            # An answer longer than a question may be gives excerpts, as it does without aliases.
            self.assertFalse(self.api("help/ask", body)["ai_configured"])
        self.assertEqual((answer["answer"], plain["answer"]), (f"Export {NAME} [report]", "Export ~2~ [report]"))
        short, full, marked, _ = sent
        self.assertEqual(short[0], full[0])
        article = dict(id="report", title="Reports", body=docs[0]["body"], category="", summary="")
        prefix = help_docs.compact(dict(index=[["report", "Reports"]], articles=[article]))[:-1] + ',"conversation":'
        self.assertTrue(short[1]["content"].startswith(prefix) and full[1]["content"].startswith(prefix))
        self.assertEqual(json.loads(full[1]["content"])["conversation"], turns)
        self.assertEqual(json.loads(marked[1]["content"])["conversation"], turns)
        conversation = json.loads(short[1]["content"])["conversation"]
        self.assertEqual(conversation[0]["content"],
                         f"{LEGEND} ~1~={ROUTE} ~2~={NAME}\nReports on ~2~ and ~1~?\n\nThanks")
        self.assertEqual(conversation[1]["content"], "See ~2~ and ~1~.")


if __name__ == "__main__":
    unittest.main()
