"""Per-job HOME directories for isolated CLI runs."""

import base64
import hashlib
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from . import host

_LOG = logging.getLogger(__name__)

_SAFE_ID = re.compile(r"[A-Za-z0-9._-]{1,80}")
_WINDOWS_DIRS = ("AppData", "AppData/Roaming", "AppData/Local") if host.WINDOWS else ()
_CLAUDE_ACCOUNT_KEYS = ("oauthAccount", "userID")
_KEYCHAIN_ITEM = "Claude Code-credentials"
_KEYCHAIN_S = 10  # a locked Keychain may wait for a password that nobody is there to type
REFRESH_S = 60
_CODEX_S = 60  # Codex may have to renew the login first
_CODEX_HOST_ENV = ("CODEX_HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")
_REFRESH = threading.Lock()


def _resolved(path):
    try:
        return Path(path).expanduser().resolve()
    except OSError:
        return Path(path).expanduser()


def _temporary_roots():
    roots = {_resolved("/tmp"), _resolved(tempfile.gettempdir())}
    if tmpdir := os.environ.get("TMPDIR"):
        roots.add(_resolved(tmpdir))
    return roots


def is_temporary_path(path):
    """True when path is the system temporary directory or lives inside it."""
    resolved = _resolved(path)
    for root in _temporary_roots():
        if resolved == root or root in resolved.parents:
            return True
    return False


def _account_home():
    try:
        import pwd

        return Path(pwd.getpwuid(os.getuid()).pw_dir)
    except (ImportError, KeyError, AttributeError):
        return Path.home()


def job_homes_root():
    """Writable directory for isolated job homes, never under the system temp dir."""
    candidates = []
    if home := os.environ.get("HOME"):
        candidates.append(Path(home) / ".blasto-node" / "job-homes")
    candidates.append(_account_home() / ".blasto-node" / "job-homes")
    if state := os.environ.get("XDG_STATE_HOME"):
        candidates.append(Path(state) / "blasto-node" / "job-homes")
    if not host.WINDOWS:
        candidates.append(Path("/var/tmp") / "blasto-node-job-homes")
    for candidate in candidates:
        if is_temporary_path(candidate):
            continue
        try:
            candidate.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(candidate, 0o700)
        except OSError:
            continue
        if candidate.is_dir() and os.access(candidate, os.W_OK) and not is_temporary_path(candidate):
            return candidate
    raise OSError("no writable isolated job home directory outside the system temporary directory")


def _host_home():
    if home := os.environ.get("HOME"):
        return Path(home)
    return Path.home() if host.WINDOWS else None


def _regular_file(path):
    try:
        return path.is_file() and not path.is_symlink()
    except OSError:
        return False


def _copy_secret(src, dest):
    if not _regular_file(src):
        return False
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest.parent, 0o700)
    dest.write_bytes(src.read_bytes())
    os.chmod(dest, 0o600)
    return True


def _write_secret(dest, data):
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest.parent, 0o700)
    dest.write_bytes(data)
    os.chmod(dest, 0o600)


def _atomic_write_secret(dest, data, mtime_ns):
    """Replace dest and keep the time the data was refreshed, so later jobs can compare it."""
    dest = Path(dest)
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(dest.parent, 0o700)
    fd, tmp = tempfile.mkstemp(prefix=f".{dest.name}.", dir=dest.parent)
    try:
        host.private(fd)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.utime(tmp, ns=(mtime_ns, mtime_ns))
        host.replace(tmp, dest)
        os.chmod(dest, 0o600)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


@contextmanager
def _credential_lock(path):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        host.private(fd)
        with host.exclusive(fd):
            yield fd
    finally:
        os.close(fd)


def _codex_auth_dest(host_home):
    if custom := os.environ.get("CODEX_HOME"):
        return Path(custom) / "auth.json"
    if host_home is None:
        return None
    return host_home / ".codex" / "auth.json"


def _codex_auth_source(host_home):
    candidate = _codex_auth_dest(host_home)
    return candidate if candidate is not None and _regular_file(candidate) else None


def _claude_config_dir(host_home):
    if custom := os.environ.get("CLAUDE_CONFIG_DIR"):
        return Path(custom)
    if host_home is None:
        return None
    return host_home / ".claude"


def _claude_account_source(host_home):
    sources = []
    if host_home is not None:
        sources.append(host_home / ".claude.json")
    config_dir = _claude_config_dir(host_home)
    if config_dir is not None:
        sources.append(config_dir / ".claude.json")
    for candidate in sources:
        if _regular_file(candidate):
            return candidate
    return None


def _minimal_claude_account(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    minimal = {key: data[key] for key in _CLAUDE_ACCOUNT_KEYS if key in data}
    return minimal or None


def _login_paths(home, provider, host_home):
    home = Path(home)
    if provider == "codex":
        dest = _codex_auth_dest(host_home)
        return [(dest, home / ".codex" / "auth.json")] if dest is not None else []
    if provider == "claude":
        config_dir = _claude_config_dir(host_home)
        if config_dir is None:
            return []
        return [(config_dir / ".credentials.json", home / ".claude" / ".credentials.json")]
    return []


def install_cli_logins(home, provider=None, allow_host_login=False):
    """Copy the active provider's host login files when the job owner is authorized."""
    copied = {}
    if not allow_host_login or provider not in ("codex", "claude"):
        return copied
    home = Path(home)
    host_home = _host_home()
    if provider == "codex":
        if source := _codex_auth_source(host_home):
            dest = home / ".codex" / "auth.json"
            if _copy_secret(source, dest):
                copied[source] = dest.read_bytes()
        return copied
    config_dir = _claude_config_dir(host_home)
    if config_dir is not None:
        source = config_dir / ".credentials.json"
        dest = home / ".claude" / ".credentials.json"
        if _copy_secret(source, dest):
            copied[source] = dest.read_bytes()
    if source := _claude_account_source(host_home):
        if minimal := _minimal_claude_account(source):
            payload = (json.dumps(minimal, separators=(",", ":")) + "\n").encode()
            _write_secret(home / ".claude.json", payload)
            _write_secret(home / ".claude" / ".claude.json", payload)
    return copied


def _host_bytes(path):
    if not _regular_file(path):
        return None
    try:
        return path.read_bytes()
    except OSError:
        return None


def _digest(data):
    return hashlib.sha256(data).hexdigest().encode()


def _saved_by_job(lock, data):
    """True when a job wrote this login. The lock file keeps the digest of the last one."""
    os.lseek(lock, 0, os.SEEK_SET)
    return os.read(lock, 64) == _digest(data)


def persist_cli_logins(home, provider=None, allow_host_login=False, copied=None):
    """Write refreshed CLI login files back to the host before the job home is deleted."""
    if not allow_host_login or provider not in ("codex", "claude"):
        return
    home = Path(home)
    host_home = _host_home()
    originals = copied or {}
    for dest, job_file in _login_paths(home, provider, host_home):
        if dest is None or not _regular_file(job_file):
            continue
        try:
            data = job_file.read_bytes()
            refreshed = job_file.stat().st_mtime_ns
        except OSError:
            continue
        if not data:
            continue
        original = originals.get(dest)
        if original is not None and data == original:
            continue
        try:
            with _credential_lock(dest) as lock:
                current = _host_bytes(dest)
                if current == data:
                    os.chmod(dest, 0o600)
                    continue
                if current != original:
                    # Only another job's older refresh may be replaced. Otherwise the owner
                    # signed out, signed in or switched accounts during this job.
                    if current is None or not _saved_by_job(lock, current):
                        continue
                    if dest.stat().st_mtime_ns >= refreshed:
                        continue
                os.lseek(lock, 0, os.SEEK_SET)
                os.write(lock, _digest(data))
                _atomic_write_secret(dest, data, refreshed)
        except OSError:
            _LOG.warning("Could not save refreshed %s login files", provider)


def _keychain_login():
    """Return (access token, expiry in seconds or None) of the host's Claude login, or None."""
    try:
        found = subprocess.run(
            ["/usr/bin/security", "find-generic-password", "-s", _KEYCHAIN_ITEM, "-w"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=_KEYCHAIN_S,
        )
        login = json.loads(found.stdout)["claudeAiOauth"] if found.returncode == 0 else {}
        token, expires = login.get("accessToken"), login.get("expiresAt")
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError):
        return None
    if not isinstance(token, str) or not token:
        return None
    return token, expires / 1000 if type(expires) in (int, float) else None


def keychain_claude_token(refresh, refused=None):
    """Return the access token that macOS keeps in the Keychain for the host's Claude login, or None.

    A job home cannot read that entry, because Claude Code keys it to its configuration directory.
    Only the short-lived access token leaves the Keychain. Claude Code itself renews an expired login
    when refresh() runs it with the host's own home, so the host never loses its refresh token.
    A token that Anthropic refused before it expired is renewed in the same way.
    """
    if sys.platform != "darwin" or os.environ.get("CLAUDE_CONFIG_DIR"):
        return None

    def usable(login):
        return login and login[0] != refused and (login[1] is None or login[1] > time.time() + 60)

    login = _keychain_login()
    if login and not usable(login):
        with _REFRESH:  # one renewal serves every waiting job
            login = _keychain_login()
            if login and not usable(login):
                try:
                    refresh()
                except (OSError, subprocess.SubprocessError):
                    _LOG.warning("Could not renew the Claude login of this Mac")
                login = _keychain_login()
    if not usable(login):
        _LOG.warning("Found no usable Claude login in the Keychain of this Mac")
        return None
    return login[0]


def codex_access_token(argv, cwd, env):
    """Return the access token of the host's ChatGPT login in Codex, or None.

    Codex can keep its login in the system's credential store, under a name made from CODEX_HOME, so a job home
    never finds it there. Codex itself reads it here with the host's home, and renews it first when it has to.
    """
    env = {**env, **{key: os.environ[key] for key in _CODEX_HOST_ENV if key in os.environ}, "PWD": str(cwd)}
    try:
        proc = host.start([*argv, "app-server"], cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace")
    except OSError:
        return None
    timer = threading.Timer(_CODEX_S, host.kill, [proc])
    timer.start()

    def ask(number, method, params):
        proc.stdin.write(json.dumps({"id": number, "method": method, "params": params}) + "\n")
        proc.stdin.flush()
        for line in proc.stdout:
            answer = json.loads(line)
            if answer.get("id") == number:
                return answer["result"]
        raise ValueError("no answer")

    token = None
    try:
        ask(1, "initialize", {"clientInfo": {"name": "blasto-node", "version": "1"}})
        proc.stdin.write('{"method":"initialized"}\n')
        login = ask(2, "getAuthStatus", {"includeToken": True, "refreshToken": False})
        token = login["authToken"] if login["authMethod"] == "chatgpt" else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    finally:
        with suppress(OSError):
            proc.stdin.close()  # Codex ends by itself
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            host.kill(proc)
            proc.wait()
        timer.cancel()
        host.finish(proc)
        proc.stdout.close()
    if not isinstance(token, str) or not token:
        _LOG.warning("Found no usable ChatGPT login in Codex on this computer")
        return None
    return token


def write_codex_login(home, token):
    """Sign a job home in to Codex with an access token only, and return the file.

    Codex replaces its refresh token at each renewal, so a job that had it could sign the host out.
    """
    try:
        claims = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(claims + "=" * (-len(claims) % 4)))
        account = claims["https://api.openai.com/auth"]["chatgpt_account_id"]
    except (IndexError, KeyError, TypeError, ValueError):
        _LOG.warning("Codex returned a ChatGPT login without an account")
        return None
    dest = Path(home) / ".codex" / "auth.json"
    _write_secret(dest, json.dumps({
        "auth_mode": "chatgpt",
        "OPENAI_API_KEY": None,
        "tokens": {"id_token": token, "access_token": token, "refresh_token": "", "account_id": account},
        "last_refresh": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }).encode())
    return dest


def isolated_cli_env(home):
    home = str(home)
    windows = {
        "USERPROFILE": home,
        "APPDATA": os.path.join(home, "AppData", "Roaming"),
        "LOCALAPPDATA": os.path.join(home, "AppData", "Local"),
    } if host.WINDOWS else {}
    return {
        **windows,
        "HOME": home,
        "XDG_CONFIG_HOME": home + "/.config",
        "XDG_DATA_HOME": home + "/.local/share",
        "XDG_CACHE_HOME": home + "/.cache",
        "CODEX_HOME": home + "/.codex",
        "CLAUDE_CONFIG_DIR": home + "/.claude",
    }


def _job_dir_name(job_id):
    token = uuid4().hex
    if isinstance(job_id, str) and _SAFE_ID.fullmatch(job_id):
        return f"{job_id}-{token}"
    return token


@contextmanager
def isolated_job_home(job_id=None, provider=None, allow_host_login=False):
    """Create a 0700 per-job HOME, install authorized CLI logins, and delete it afterwards."""
    root = job_homes_root()
    home = root / _job_dir_name(job_id)
    home.mkdir(mode=0o700)
    os.chmod(home, 0o700)
    copied = {}
    try:
        for name in (".config", ".local", ".local/share", ".cache", ".codex", ".claude", *_WINDOWS_DIRS):
            path = home / name
            path.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(path, 0o700)
        copied = install_cli_logins(home, provider=provider, allow_host_login=allow_host_login)
        yield home
    finally:
        try:
            persist_cli_logins(
                home, provider=provider, allow_host_login=allow_host_login, copied=copied
            )
        except OSError:
            _LOG.warning("Could not save refreshed CLI login files")
        host.remove_tree(home)
