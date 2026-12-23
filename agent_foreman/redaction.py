"""Defense in depth for untrusted tool and model text, including unregistered secrets."""

import re

MASK = "[REDACTED]"
_KEY = r"(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-]?access[_-]?key)?|password|passwd|authorization|private[_-]?key|credentials?|(?:access[_-]?|refresh[_-]?|lease[_-]?|id[_-]?)?token)"
_FIELD = re.compile(r"(?:^|[_-])" + _KEY + "$", re.I)
_SECRET = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)"
    r"|\b(?:Bearer|Basic)\s+[\w.+/=-]+|(?:AKIA|ASIA)[A-Z0-9]{16}"
    r"|bt_[a-f0-9-]{64,}|(?<![a-z0-9])(?:sk[-_]|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprs]-|AIza)[\w-]{6,}"
    r"|eyJ[\w-]+\.[\w-]+\.[\w-]+"
    r"|(?:\b|_)" + _KEY + r"""["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:Bearer\s+|Basic\s+)?[^\s,;&}]+)""",
    re.I,
)


def scrub(value):
    if isinstance(value, str):
        return _SECRET.sub(MASK, value)
    if isinstance(value, dict):
        return {scrub(k): MASK if _FIELD.search(str(k)) else scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value
