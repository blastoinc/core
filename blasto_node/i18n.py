"""Blasto language negotiation and display formatting without process locale changes."""

import html
import json
import re
from datetime import date, datetime, time
from pathlib import Path

SUPPORTED_LANGUAGES = ["en", "es"]
DEFAULT_LANGUAGE = "en"
INTL_LOCALES = {"en": "en-US", "es": "es-ES"}
AT_TIME_WORD = {"en": "at", "es": "a las"}
CATALOGS = {
    lang: json.loads(Path(__file__).with_name("locales").joinpath(lang + ".json").read_text(encoding="utf8"))
    for lang in SUPPORTED_LANGUAGES
}

LOGOS = Path(__file__).with_name("provider_logos.json").read_text(encoding="utf8")
UI_KIT = json.loads(Path(__file__).with_name("blasto_ui.json").read_text(encoding="utf8"))


def normalize_language(tag):
    primary = tag.strip().lower().partition("-")[0] if isinstance(tag, str) else None
    return primary if primary in SUPPORTED_LANGUAGES else None


def language_from_accept_language(header):
    best, weight = None, 0
    for entry in (header or "").split(","):
        tag, sep, param = entry.partition(";")
        lang = normalize_language(tag)
        if sep and not re.fullmatch(r"\s*[qQ]\s*=\s*(?:\d+(?:\.\d*)?|\.\d+)\s*", param):
            continue
        q = float(param.split("=")[1]) if sep else 1
        if lang and weight < q <= 1:
            best, weight = lang, q
    return best


def resolve_language(preferred=None, header=None):
    return normalize_language(preferred) or language_from_accept_language(header) or DEFAULT_LANGUAGE


def locale_for(lang):
    return INTL_LOCALES[resolve_language(lang)]


def t(key, lang=DEFAULT_LANGUAGE, **values):
    message = CATALOGS[resolve_language(lang)][key]
    return re.sub(r"\{\{(\w+)\}\}", lambda m: str(values[m[1]]), message)


def render(template, lang=DEFAULT_LANGUAGE):
    lang = resolve_language(lang)
    page = template.replace("__LANG__", lang).replace("__LOCALE__", locale_for(lang))
    page = re.sub(r"\[\[(\w+)\]\]", lambda m: html.escape(t(m[1], lang)), page)
    page = page.replace("__THEME_HEAD__", UI_KIT["head"])
    page = page.replace("/*__LOGOS__*/{}", LOGOS)
    return page.replace("__MESSAGES__", json.dumps(CATALOGS[lang]).replace("<", r"\u003c"))


def format_date(value, lang=DEFAULT_LANGUAGE, style="medium"):
    if isinstance(value, str):
        value = date.fromisoformat(value) if len(value) == 10 else datetime.fromisoformat(value)
    lang = resolve_language(lang)
    d, m, y = value.day, value.month, value.year
    if style == "short":
        return f"{m}/{d}/{y}" if lang == "en" else f"{d}/{m}/{y}"
    month = t("months" if style == "long" else "months_short", lang).split()[m - 1]
    if style == "month_day":
        return f"{month} {d}" if lang == "en" else f"{d} {month}"
    if lang == "en":
        return f"{month} {d}, {y}"
    return f"{d} de {month} de {y}" if style == "long" else f"{d} {month} {y}"


def format_time(value, lang=DEFAULT_LANGUAGE, time_format=None):
    if isinstance(value, str):
        value = time.fromisoformat(value) if len(value) <= 8 else datetime.fromisoformat(value)
    h, m = value.hour, value.minute
    if time_format == "12h" or (time_format is None and resolve_language(lang) == "en"):
        return f"{h % 12 or 12}:{m:02} {'AM' if h < 12 else 'PM'}"
    return f"{h:02}:{m:02}"


def format_datetime(value, lang=DEFAULT_LANGUAGE, style="medium"):
    if isinstance(value, str):
        if len(value) == 10:
            return format_date(value, lang, style)
        value = datetime.fromisoformat(value)
    return f"{format_date(value, lang, style)} {AT_TIME_WORD[resolve_language(lang)]} {format_time(value, lang)}"
