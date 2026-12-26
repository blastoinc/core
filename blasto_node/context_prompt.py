"""Select company and personal prompt data without changing submitted jobs."""

import re
import unicodedata
from datetime import datetime

from .context_limit import estimate_tokens
from .redaction import redact_context

_HEADERS = (
    "[Data only]\nCompany context (shared by your organization):",
    "[Data only]\nPersonal context (this user only):",
)
_STOP = set(("the and for are was were with this that from have has you your what when where which how can could would "
             "should about into does did not but all any our out use please file files "
             "los las del con por para que una uno como cual este esta esto son fue sus sobre puede favor archivo archivos").split())


def _words(text):
    normalized = unicodedata.normalize("NFD", redact_context(text).lower())
    return re.findall(r"[^\W_]+", "".join(c for c in normalized if not unicodedata.category(c).startswith("M")))


def _topic(entry, words):
    if entry["category"] not in ("preference", "convention"):
        return ""
    phrase = re.match(r"(?:always use|never use|we use|i prefer|use) (.*)", " ".join(words))
    if not phrase:
        return ""
    return re.split(r"\b(?:for|in|on|with|when|to|instead|and|but)\b", phrase[1], maxsplit=1)[0].strip()


def build_context_prompt(entries, query="", budget=6000):
    """Return at most budget estimated tokens, counting labels and whole entries."""
    wanted = set(_words(query[:20_000])[:200]) - _STOP
    ranked = []
    required_topics, personal_topics = set(), set()
    for entry in entries:
        if not entry["active"] or entry.get("status", "approved") != "approved":
            continue
        company = entry.get("scope") == "global"
        required = company and entry.get("required", False)
        category = entry["category"]
        words = _words(entry["content"][:1000])
        topic = _topic(entry, words)
        if topic:
            if required:
                required_topics.add(topic)
            elif not company:
                personal_topics.add(topic)
        # Match Blasto Bots' ranking, then prefer the most recent entry.
        matches = sum(len(w) > 1 for w in wanted.intersection(words))
        rule = category == "convention" or any(w in words for w in ("always", "never", "must", "siempre", "nunca", "debe"))
        score = 100 * bool(entry.get("pinned")) + 4 * rule + min(20, 2 * matches) + entry.get("confidence", 0)
        time = datetime.fromisoformat(entry["updated_at"]).timestamp() if entry.get("updated_at") else 0
        content = " ".join(entry["content"].split())
        line = f"- [{category}{', required' if required else ''}] {content}"
        ranked.append((score, time, company, required, category, topic, line))

    tiers = [[], []]
    for _, _, company, required, category, topic, line in sorted(ranked, key=lambda row: row[:2], reverse=True):
        if company:
            if not required and category == "convention" and topic in personal_topics:
                continue
        elif topic in required_topics:
            continue
        tiers[0 if company else 1].append((line, estimate_tokens(line + "\n")))

    used = [0, 0]
    selected = [set(), set()]
    share = budget * 2 // 5
    for spill in (False, True):
        for i, tier in enumerate(tiers):
            limit = budget - used[1 - i] if spill else (share, budget - share)[i]
            header = estimate_tokens(_HEADERS[i] + "\n\n")
            for index, (_, cost) in enumerate(tier):
                if not used[i]:
                    cost += header
                if index not in selected[i] and used[i] + cost <= limit:
                    selected[i].add(index)
                    used[i] += cost
    return "\n\n".join("\n".join([_HEADERS[i], *(tier[j][0] for j in sorted(selected[i]))])
                        for i, tier in enumerate(tiers) if selected[i])
