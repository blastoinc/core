"""Shorter provider copies of prompts, and the full text back in replies.

Keep in sync with the prompt compression rules in cloudflare/blasto/limits.blasto. Text that cannot
get shorter or expand stays as it is. This runtime has no separate program that can fail.
"""

import json
import re

MAX_PROMPT_BYTES = 200_000  # The Worker's program cannot finish a larger one
MAX_REPLY_BYTES = 900_000
MAX_ITEMS = 1024
MAX_NAMES = 1000
MAX_ALIASES = 24
MAX_LEVELS = 100  # Of lists and quotes around a code fence
LEGEND = "Aliases, use the full text in replies:"

_SPACE = " \t\n\r\0\v"
_JSON_TOKEN = re.compile(r"""[ \t\r]*(?:
    (?P<text>"[^"\\\x00-\x1f]*(?:\\[^\x00-\x1f][^"\\\x00-\x1f]*)*")
    |(?P<mark>[{}\[\]:,])
    |(?P<atom>[^ \t\r"{}\[\]:,]{1,64}(?![^ \t\r"{}\[\]:,])))""", re.X)
_ATOM = re.compile(r"true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
_TICKS = re.compile("`+")
_ESCAPE_OR_TICKS = re.compile(r"\\.|`+", re.S)
_LIST_MARKER = re.compile(r"(?:[-+*]|[0-9]{1,9}[.)])(?=[ \t])")
# A backslash escape, a link, or a name or path.
_TOKEN = re.compile(r"\\(?:u.{0,4}|.)?|https?://[A-Za-z0-9_./:@?=&%#+-]*|[A-Za-z0-9_./:@-]+", re.S)


def _json(value):
    """Match JSON.stringify, which escapes half of a surrogate pair."""
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    return re.sub("[\ud800-\udfff]", lambda half: f"\\u{ord(half[0]):x}", text)


def _readable(value):
    """Tell whether no text in this JSON has half of a surrogate pair, which the Worker cannot read."""
    return "\\ud" not in value.replace("\\\\", "")


def _deep(line):
    """Tell whether a line is indented by four columns or more."""
    return line.startswith(("    ", "\t", " \t", "  \t", "   \t"))


def _column_after(column, text):
    """Return the column after this text. A tab goes to the next multiple of four."""
    for char in text:
        column += 4 - column % 4 if char == "\t" else 1
    return column


def _fence_after(fence, line):
    """Return the code fence that is open after this line, or None.

    A fence is (backticks, quotes, low, high) and can follow list and quote markers. Only a line of at
    least as many backticks closes it, behind as many > markers, from column low and before column high.
    In a list item, low is the column of the item's text. A fence indented by four columns outside a list
    item closes at any column. A fence line that leaves the quote or list item could close the block or
    open another, so nothing closes after it. Columns count from the text of the quote.
    """
    rest, found, bare = line.partition("```")
    if not found:
        return fence
    quotes, start, column, first = 0, 0, 0, None  # first: the column of the first list marker
    for _ in range(MAX_LEVELS):
        text = rest.lstrip(_SPACE + ">")
        lead = rest[:len(rest) - len(text)]
        if marks := lead.count(">"):
            quotes += marks
            if fence and quotes > fence[1]:
                return fence
            at = lead.rindex(">") + 1
            column, lead = _column_after(column, lead[:at]), lead[at:]
            start, first = column + lead.startswith((" ", "\t")), None
        column = _column_after(column, lead)
        if not text:
            break
        marker = _LIST_MARKER.match(text)
        first = column - start if first is None else first
        if not marker or fence and first >= fence[2]:
            return fence
        column, rest = column + marker.end(), text[marker.end():]
    else:
        return fence
    bare = (found + bare).strip(_SPACE)
    ticks = bare.count("`")
    if not bare.startswith("`" * ticks):
        return fence
    column -= start
    if not fence:
        if first is not None:
            return ticks, quotes, column, column + 4
        return ticks, quotes, 0, 4 if column < 4 else 1_000_000
    if quotes < fence[1] or (column if first is None else first) < fence[2]:
        return ticks, 0, 0, 0
    return None if ticks == len(bare) and ticks >= fence[0] and column < fence[3] else fence


def _code_after(code, line):
    """Return the number of backticks around the inline code that is open after this line, or 0.

    Only a run of exactly as many closes it. A backslash escapes a backtick outside code. A blank line
    ends the code.
    """
    if not line.strip(_SPACE):
        return 0
    at = 0
    while run := (_TICKS if code else _ESCAPE_OR_TICKS).search(line, at):
        at, ticks = run.end(), len(run[0])
        if code:
            code = 0 if ticks == code else code
        elif run[0][0] == "`":
            code = ticks
    return code


def _indent_after(indent, line):
    """Follow Markdown code indented by four columns.

    Return 2 when this line is such code or a blank line after it, 1 when the next line can start
    some, and 0 after other text, which an indented line continues.
    """
    if not line.strip(_SPACE):
        return 2 if indent == 2 else 1
    return 2 if indent and _deep(line) else 0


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
    fence, code, blank, diff, indent = None, 0, False, False, 1
    gap = []  # Blank lines that stay when more indented code follows
    for line in text.split("\n"):
        bare, within = line.strip(_SPACE), fence
        indent = 2 if diff or within else _indent_after(indent, line)
        if gap and bare:
            (out if state is None else tried).extend(gap if indent == 2 else [""])
            gap = []
        if state is None and indent != 2 and not code and bare.startswith(("{", "[")):
            state = "v", ""
        plain = [line]
        if not diff:
            fence = _fence_after(fence, line)
        if diff or within or fence:
            blank, code = False, 0
            indent = 2
        elif line.startswith("diff --git "):
            diff = True
        elif indent == 2:
            if not bare:
                gap.append(line)
                plain = []
            blank, code = False, 0
        elif not bare:
            plain = [] if blank else [""]
            blank, code = True, 0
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
                blank, code, indent = False, 0, 0
            else:
                out += tried
            state, packed, tried = None, [], []
    result = "\n".join(out + tried + [""] * bool(gap))
    return result if result.strip(_SPACE) else text


def _numeric(token):
    """Tell whether a token is only a number: digits with signs, points and exponents, or hex, binary or octal.

    A + ends a token, so 1.5E of 1.5E+10 counts too. In JSON a number has no quotes to hold an alias.
    """
    bare = token.lower().removeprefix(":").removeprefix("-").removeprefix("0b").removeprefix("0o").replace("e", "")
    return bare.startswith("0x") or bare == bare.upper()


def _names(line):
    """Yield (token, name) for each part of a line. The name is None for text that stays."""
    whole = line.strip(_SPACE) if len(line) <= 200 else ""  # Whole lines are never aliased.
    at = 0
    for match in _TOKEN.finditer(line):
        yield line[at:match.start()], None
        at, token = match.end(), match[0]
        name = token.removesuffix(":").removesuffix(".")
        fits = (token[0] != "\\" and len(name) >= 12 and len(token) <= 200 and token != whole
                and not _numeric(token))
        yield token, name if fits else None
    yield line[at:], None


def _lines(text):
    """Yield (line, whether it has code or is in a diff) for each line. Diffs start and end as in _squeeze."""
    fence, code, diff, indent = None, 0, False, 1
    for line in text.split("\n"):
        within, before = fence, code
        if not diff:
            fence = _fence_after(fence, line)
            diff = not within and not fence and line.startswith("diff --git ")
        indent = 2 if within or fence else _indent_after(indent, line)
        code = 0 if indent == 2 else _code_after(code, line)
        yield line, diff or indent == 2 or before > 0 or "`" in line


def _alias(text, aliases):
    return "\n".join(line if code else "".join(
        token if name is None else aliases.get(name, name) + token[len(name):] for token, name in _names(line))
        for line, code in _lines(text))


def _compress(items):
    """Return (aliased names, texts), or None when the messages should go out as they are."""
    value = _json([part for item in items for part in item])
    if (len(value.encode()) > MAX_PROMPT_BYTES or "~" in value or 2 * len(items) > MAX_ITEMS
            or not _readable(value)):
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
        # A marker sign in any other field, such as a tool call, could come back in the reply too.
        if "~" in _json(messages):
            return messages, []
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
    if len(value.encode()) > MAX_REPLY_BYTES or not _readable(value):
        return "", text
    names = {str(i): name for i, name in enumerate(aliases, 1)}
    out, marked = [], False  # marked: a marker sign is waiting for its other half
    *pieces, last = text.split("~")
    for piece in pieces:
        full = names.get(piece) if marked else None
        out.append(full or "~" * marked + piece)
        marked = not full
    out, tail = "".join(out), "~" * marked + last
    if len((out + tail).encode()) > MAX_REPLY_BYTES:
        return "", text
    if part and marked and re.fullmatch("[0-9]{0,2}", last):
        return tail, out
    return "", out + tail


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
