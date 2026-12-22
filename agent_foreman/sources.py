"""Read configs and task lists from local files or http(s) URLs."""

import hashlib
import json
import os
import re
import urllib.request
from collections.abc import Callable
from http.client import HTTPException
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.error import HTTPError
from urllib.parse import urlsplit

from . import USER_AGENT

if TYPE_CHECKING:
    from .runner import StateStore

_GITHUB_HOSTS = {"github.com", "raw.githubusercontent.com"}
_GITHUB_FILE = re.compile(r"https?://github\.com/([^/]+/[^/]+)/(?:blob|raw)/([^?#]+)", re.IGNORECASE)
_FETCH_TIMEOUT_S = 20


class SourceError(OSError):
    """A URL could not be fetched. The message never contains credentials."""


def is_url(source: str | Path) -> bool:
    return str(source).lower().startswith(("http://", "https://"))


def normalize_url(url: str) -> str:
    """Turn a GitHub file page into its raw URL; leave other URLs alone."""
    if match := _GITHUB_FILE.match(url):
        return f"https://raw.githubusercontent.com/{match[1]}/{match[2]}"
    return url


def display(source: str | Path) -> str:
    """Return source without the parts of a URL that may hold credentials."""
    if not is_url(source):
        return str(source)
    parts = urlsplit(str(source))
    return f"{parts.scheme}://{parts.netloc.rpartition('@')[2]}{parts.path}"


def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _github_token(url: str, scoped: str | None = None) -> str | None:
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in _GITHUB_HOSTS:
        return None
    return (scoped or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or "").strip() or None


def _request(url: str, etag: str | None = None, github_token: str | None = None) -> urllib.request.Request:
    request = urllib.request.Request(url)
    request.add_header("User-Agent", USER_AGENT)
    if etag:
        request.add_header("If-None-Match", etag)
    if token := _github_token(url, github_token):
        # Unredirected, so a redirect cannot carry the token to another host.
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    return request


def fetch(url: str, etag: str | None = None, *, github_token: str | None = None) -> tuple[str, str | None] | None:
    """Return (text, etag), or None if the content still matches etag."""
    error: object
    try:
        request = _request(normalize_url(url), etag, github_token)
        with urllib.request.urlopen(request, timeout=_FETCH_TIMEOUT_S) as response:
            return response.read().decode("utf-8"), response.headers.get("ETag")
    except HTTPError as exc:
        exc.close()
        if exc.code == 304 and etag:
            return None
        error = exc
    except OSError as exc:
        error = exc
    except (HTTPException, ValueError) as exc:  # these can quote the URL or a header
        error = type(exc).__name__
    raise SourceError(f"cannot fetch {display(url)}: {error}")


def read_text(source: str | Path, *, github_token: str | None = None) -> str:
    if is_url(source):
        text, _ = fetch(str(source), github_token=github_token)
        return text
    return Path(source).read_text(encoding="utf-8")


class SourceCache:
    """Keeps the last good payload of each URL in the state directory.

    With save=False an existing cache is used but never written.
    """

    def __init__(self, state: "StateStore", *, save: bool = True) -> None:
        self.state = state
        self.save = save

    def read(self, source: str, validate: Callable[[str], Any]) -> tuple[str, str | None]:
        """Return (text, error); error is set if text is a cached copy after a failed fetch.

        validate must raise ValueError for unusable text, which is then not cached.
        """
        if not is_url(source):
            return read_text(source), None
        path = self.state.root / "sources" / f"{digest(normalize_url(source))}.json"
        cached = self._load(path)
        try:
            fetched = fetch(source, cached and cached["etag"])
        except SourceError as exc:
            if not cached:
                raise
            return cached["text"], str(exc)
        if fetched is None:
            return cached["text"], None
        text, etag = fetched
        validate(text)
        if self.save:
            self.state.write_json(path, {"etag": etag, "sha256": digest(text), "text": text})
        return text, None

    @staticmethod
    def _load(path: Path) -> dict[str, Any] | None:
        try:
            entry = json.loads(path.read_text(encoding="utf-8"))
            return entry if entry["sha256"] == digest(entry["text"]) else None
        except (OSError, ValueError, KeyError, TypeError):  # missing or damaged: fetch again
            return None
