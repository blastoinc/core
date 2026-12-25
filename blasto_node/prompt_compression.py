"""Shorter provider copies of prompts, and the full text back in replies.

Keep in sync with the prompt compression rules in cloudflare/blasto/limits.blasto. Compression is
never a gate, so any failure here sends or returns the original text.
"""

import json
import re

MAX_PROMPT_BYTES = 200_000  # The Worker's program cannot finish a larger one
MAX_REPLY_BYTES = 900_000
MAX_ITEMS = 1024
MAX_NAMES = 1000
MAX_ALIASES = 24
LEGEND = "Aliases, use the full text in replies:"

_SPACE = " \t\n\r\0\v"
_JSON_TOKEN = re.compile(r"""[ \t\r]*(?:
    (?P<text>"[^"\\\x00-\x1f]*(?:\\[^\x00-\x1f][^"\\\x00-\x1f]*)*")
    |(?P<mark>[{}\[\]:,])
    |(?P<atom>[^ \t\r"{}\[\]:,]{1,64}(?![^ \t\r"{}\[\]:,])))""", re.X)
_ATOM = re.compile(r"true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
# A backslash escape, a link, or a name or path.
_TOKEN = re.compile(r"\\(?:u.{0,4}|.)?|https?://[A-Za-z0-9_./:@?=&%#+-]*|[A-Za-z0-9_./:@-]+", re.S)


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _fence_after(fence, line):
    """Return the length of the code fence that is open after this line, or 0."""
    bare = line.strip(_SPACE)
    if not bare.startswith("```"):
        return fence
    ticks = bare.count("`")
    if fence:
        return 0 if ticks == len(bare) and ticks >= fence else fence
    return ticks if bare.startswith("`" * ticks) else 0


def _code_after(code, line):
    """Tell whether inline code is still open after this line. A blank line ends it."""
    return bool(line.strip(_SPACE)) and code != bool(line.count("`") % 2)


def _json_line(want, stack, line):
    """Read one line of a JSON value and drop the spaces outside its strings.

    want is what may come next: v value, e value or ], k key, f key or }, d done, : or ,
    Return (want, stack, shorter line), or None when this is not JSON.
    """
    out, at, line = [], 0, line.rstrip(" \t\r")
    while at < len(line):
        token = _JSON_TOKEN.match(line, at)
        if not token:
            return None
        at = token.end()
        kind, value = token.lastgroup, token[token.lastgroup]
        ready = want in "ve"
        if kind == "atom":
            if not ready or not _ATOM.fullmatch(value):
                return None
            want = ","
        elif kind == "text":
            if want not in "kfve":
                return None
            want = "," if ready else ":"
        elif value in "{[":
            if not ready or len(stack) >= 100:
                return None
            stack += value
            want = "f" if value == "{" else "e"
        elif value in "}]":
            pair, empty = ("{", "f") if value == "}" else ("[", "e")
            if not stack.endswith(pair) or want not in ("," + empty):
                return None
            stack = stack[:-1]
            want = "," if stack else "d"
        elif want != value:
            return None
        else:
            want = "v" if value == ":" or stack.endswith("[") else "k"
        out.append(value)
    return want, stack, "".join(out)


def _squeeze(text):
    """Drop trailing spaces, extra blank lines and the spaces of whole-line JSON values.

    Code, diffs and JSON strings stay as they are, and so does every line with text.
    """
    out, state, packed, tried = [], None, [], []
    fence, code, blank, diff = 0, False, False, False
    for line in text.split("\n"):
        bare = line.strip(_SPACE)
        if state is None and not fence and not code and not diff and bare.startswith(("{", "[")):
            state = "v", ""
        plain, within = [line], fence
        if not diff:
            fence = _fence_after(fence, line)
        if diff or within or fence:
            blank = code = False
        elif line.startswith("diff --git "):
            diff = True
        elif not bare:
            plain = [] if blank else [""]
            blank, code = True, False
        else:
            before, code, blank = code, _code_after(code, line), False
            if not before and not code:
                plain = [line.rstrip(_SPACE)]
        if state is None:
            out += plain
            continue
        # Keep both forms until the value ends, in case it turns out not to be JSON.
        tried += plain
        result = _json_line(*state, line)
        state = result and result[:2]
        if result:
            packed.append(result[2])
        if not state or state[0] == "d":
            if state:
                out.append("".join(packed))
                code = blank = False
            else:
                out += tried
            state, packed, tried = None, [], []
    result = "\n".join(out + tried)
    return result if result.strip(_SPACE) else text


def _names(line):
    """Yield (token, name) for each part of a line. The name is None for text that stays."""
    whole = line.strip(_SPACE) if len(line) <= 200 else ""  # Whole lines are never aliased.
    at = 0
    for match in _TOKEN.finditer(line):
        yield line[at:match.start()], None
        at, token = match.end(), match[0]
        name = token.removesuffix(":").removesuffix(".")
        fits = (token[0] != "\\" and len(name) >= 12 and len(token) <= 200 and token != whole
                and re.search("[A-Za-z]", token))
        yield token, name if fits else None
    yield line[at:], None


def _lines(text):
    """Yield (line, whether it has code) for each line."""
    fence, code = 0, False
    for line in text.split("\n"):
        within, before = fence, code
        fence = _fence_after(fence, line)
        code = not within and not fence and _code_after(code, line)
        yield line, bool(within or fence or before or "`" in line)


def _alias(text, aliases):
    return "\n".join(line if code else "".join(
        token if name is None else aliases.get(name, name) + token[len(name):] for token, name in _names(line))
        for line, code in _lines(text))


def _compress(items):
    """Return (aliased names, texts), or None when the messages should go out as they are."""
    value = _json([part for item in items for part in item])
    if len(value.encode()) > MAX_PROMPT_BYTES or "~" in value or 2 * len(items) > MAX_ITEMS:
        return None
    fixed = [role in ("system", "developer") for role, _ in items]
    texts = [text if keep else _squeeze(text) for (_, text), keep in zip(items, fixed)]
    counts = {}
    for text, keep in zip(texts, fixed):
        for line, code in () if keep else _lines(text):
            for _, name in () if code else _names(line):
                if name and (name in counts or len(counts) < MAX_NAMES):
                    counts[name] = counts.get(name, 0) + 1
    # Four characters count as one token and a marker as three. The legend repeats each name once.
    ranked = []
    for name, count in counts.items():
        cost = (len(name) + 3) // 4
        gain = count * (cost - 3) - (cost + 5)
        if gain > 0:
            ranked.append((-gain, name))
    ranked = sorted(ranked)[:MAX_ALIASES]
    user = next((i for i, (role, _) in enumerate(items) if role == "user"), None)
    names = [name for _, name in ranked]
    if user is None or -sum(gain for gain, _ in ranked) <= 10:
        names = []
    if names:
        aliases = {name: f"~{i}~" for i, name in enumerate(names, 1)}
        texts = [text if keep else _alias(text, aliases) for text, keep in zip(texts, fixed)]
        texts[user] = LEGEND + "".join(f" {alias}={name}" for name, alias in aliases.items()) + "\n" + texts[user]
    if sum(map(len, texts)) >= sum(len(text) for _, text in items):
        return None
    return names, texts


def compress_messages(messages):
    """Return the messages to send and the text behind each alias. The input stays as it is."""
    try:
        # Content that is not text counts as fixed.
        items = [(m.get("role") if isinstance(m.get("role"), str) else "", m["content"])
                 if isinstance(m.get("content"), str) else ("system", _json(m.get("content"))) for m in messages]
        if result := _compress(items):
            names, texts = result
            return [dict(m, content=text) if isinstance(m.get("content"), str) else m
                    for m, text in zip(messages, texts)], names
    except Exception:  # Send the original.
        pass
    return messages, []


def _expand(text, aliases, part=False):
    """Return (what to hold back until the next part arrives, expanded text)."""
    if not aliases or "~" not in text:
        return "", text
    value = _json(["part" if part else "all", text, *aliases])
    if len(value.encode("utf-8", "surrogatepass")) > MAX_REPLY_BYTES:
        return "", text
    names = {str(i): name for i, name in enumerate(aliases, 1)}
    out, size, marked = [], 0, False  # marked: a marker sign is waiting for its other half
    *pieces, last = text.split("~")
    for piece in pieces:
        full = names.get(piece) if marked else None
        out.append(full or "~" * marked + piece)
        marked = not full
        size += len(out[-1].encode("utf-8", "surrogatepass"))
    if size > MAX_REPLY_BYTES:
        return "", text
    tail = "~" * marked + last
    if part and marked and re.fullmatch("[0-9]{0,2}", last):
        return tail, "".join(out)
    return "", "".join(out) + tail


def expand_text(text, aliases):
    try:
        return _expand(text, aliases)[1]
    except Exception:  # Return the original.
        return text


def expand_message(message, aliases):
    """Expand every text in a reply message, including tool calls. Aliased names need no JSON escapes."""
    try:
        return json.loads(expand_text(_json(message), aliases)) if aliases else message
    except Exception:  # Return the original.
        return message


class StreamExpander:
    """Expand a streamed reply. A marker can be split anywhere between two chunks."""

    def __init__(self, aliases):
        self.aliases, self.held = aliases, ""

    def feed(self, chunk):
        text, self.held = self.held + chunk, ""
        try:
            self.held, text = _expand(text, self.aliases, part=True)
        except Exception:  # Return the original.
            pass
        return text

    def flush(self):
        text, self.held = self.held, ""
        return text
