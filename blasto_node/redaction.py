"""Defense in depth for untrusted tool and model text, including unregistered secrets."""

import re

MASK = "[REDACTED]"
_KEY = r"(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-]?access[_-]?key)?|password|passwd|authorization|private[_-]?key|credentials?|(?:access[_-]?|refresh[_-]?|lease[_-]?|id[_-]?)?token)"
_FIELD = re.compile(r"(?:^|[_-])" + _KEY + "$", re.I)
_PRIVATE_KEY = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)", re.I)
_SECRET = re.compile(
    r"\b(?:Bearer|Basic)\s+[\w.+/=-]+|(?:AKIA|ASIA)[A-Z0-9]{16}"
    r"|bt_[a-f0-9-]{64,}|(?<![a-z0-9])(?:sk[-_]|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[a-z]-|AIza)[\w-]{3,}"
    r"|eyJ[\w-]+\.[\w-]+\.[\w-]+"
    r"|(?:\b|_)" + _KEY + r"""["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:Bearer\s+|Basic\s+)?[^\s,;&}]+)""",
    re.I,
)


_OPEN_VALUE = re.compile(r"(?:\b|_)" + _KEY + r"""["']?\s*[:=]\s*(?:"[^"]*|'[^']*)$""", re.I)


def finished(text, values=()):
    """Return the text before anything that may be the start of a secret, while the text is still being written."""
    last = re.search(r"\s\S*$", text)
    text = _OPEN_VALUE.sub("", text[:last.start()] if last else "")
    for value in values:
        if len(value.split()) > 1:  # a secret of several words
            start = next((n for n in range(min(len(value) - 1, len(text)), 0, -1) if text.endswith(value[:n])), 0)
            text = text[:len(text) - start]
    return text


def _scrub_text(text, extra=None):
    # Mask whole blocks before a field such as private_key= can consume just the header.
    text = _PRIVATE_KEY.sub(MASK, text)
    return _SECRET.sub(MASK, extra.sub(MASK, text) if extra else text)


def scrub(value):
    if isinstance(value, str):
        return _scrub_text(value)
    if isinstance(value, dict):
        return {scrub(k): MASK if _FIELD.search(str(k)) else scrub(v) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value


# These additional rules apply only to shared context, imports and exports.
_CONTEXT_SECRET = re.compile(
    r"\b[a-z][a-z0-9+.-]{0,31}://[^\s/:@]*:[^\s/@]+@\S*"
    r"|\b(?:[a-z0-9_]{1,48}[_-])?(?:(?:client|access|refresh|auth|api|db)[ _-]?)?"
    r"(?:api[ _-]?key|access[ _-]?key(?:[ _-]?id)?|secret(?:[ _-]?(?:access[ _-]?)?key)?|"
    r"password|passwd|token|private[ _-]?key)"
    r"""["']?\s*(?:[:=]|\bis\b)\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:Bearer\s+|Basic\s+)?[^\s,;&}]+)"""
    r"|(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)"
    r"|(?:\b|_)(?:(?:bank[\s_-]*)?(?:account|acct|routing)|bank|aba)"
    r"""(?:[\s_-]*(?:number|num|no))?\b\.?["']?(?:\s*(?:is\b|[:=#-]))?\s*["']?\d(?:[ -]?\d){3,}"""
    r"|(?:\b|_)(?:otp|totp|2fa|mfa|passcode|one[\s_-]*time|verification|authentication|security)"
    r"""(?:[\s_-]*(?:code|passcode|password|pin))?\b["']?(?:\s*(?:is\b|[:=#-]))?\s*["']?"""
    r"""(?:\d(?:[ -]?\d){3,}\b|(?=[a-z-]*\d)[a-z\d-]{4,12}\b)""",
    re.I,
)
_CARD = re.compile(r"(?<!\w)(?<![a-fA-F\d]{4}-)\d(?:[ -]?\d){12,18}(?!\w|-[a-fA-F\d]{4})", re.A)
_CONTACT = re.compile(
    r"(?<![\w.+%-])[\w.+%-]+@[\w.-]+\.[a-z]{2,}\b"
    r"|(?<!\w)(?<![a-f\d]{4}-)(?:\+?1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-]?)\d{3}[ .-]?\d{4}(?!\w)"
    r"|(?<!\w)\+\d(?:[ .()-]{0,3}\d){7,14}(?!\w)",
    re.I,
)


def _mask_card(match):
    digits = [int(c) for c in reversed(match[0]) if c.isdigit()]
    # Luhn doubles alternating digits starting at the second digit from the right.
    total = sum(digits[::2]) + sum(2 * n - (9 if n >= 5 else 0) for n in digits[1::2])
    return match[0] if total % 10 else MASK


def redact_context(text, company=False):
    """Redact context without changing how other event sinks handle numbers."""
    value = _CARD.sub(_mask_card, _scrub_text(text, _CONTEXT_SECRET))
    return _CONTACT.sub(MASK, value) if company else value


_LABEL = re.compile(
    r"\b(?:my|our|the|is|and|key|token|password|card|credit|debit|number|ssn|social|security|"
    r"api|secret|aws|github|slack|google|authorization|connection|string|database|url|jwt|ssh|private)\b", re.I)


def scrub_memory(text, company=False):
    """Recognize masks from a whole document scrubbed before splitting it into candidates."""
    value = redact_context(text)
    content = _CONTACT.sub(MASK, value) if company else value
    if MASK not in content:
        return content, None
    remaining = _LABEL.sub("", content.replace(MASK, " "))
    if content != value or any(c.isalnum() for c in remaining):
        return content, "secret_removed"
    return content, "dropped_secret"
