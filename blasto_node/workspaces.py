"""Private working directories for trusted commands. Use containers for process isolation."""

import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from uuid import uuid4

from .models import _check_name
from .toolchains import registry

BASE_ENV = {"PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "TMPDIR", "SYSTEMROOT"}


def sanitize_env(env, allowlist=()):
    return {k: v for k, v in env.items() if k in BASE_ENV or k in allowlist}


def confined(root, path):
    if Path(path).is_absolute() or ".." in Path(path).parts or "\\" in path or "\0" in path:
        raise ValueError("invalid workspace path")
    target = (root / path).resolve()
    if not target.is_relative_to(root):
        raise ValueError("path outside workspace")
    return target


@dataclass
class Sandbox:
    image: str = "python:3.12"
    mount_workspace: bool = True
    network_mode: str = "none"
    cpu: float = 1
    memory: str = "1g"

    def __post_init__(self):
        if (not re.fullmatch(r"[\w][\w./:@-]*", self.image) or type(self.mount_workspace) != bool
                or self.network_mode not in ("none", "bridge") or type(self.cpu) not in (float, int)
                or not 0 < self.cpu < float("inf") or not re.fullmatch(r"[1-9]\d*[kKmMgG]?", self.memory)):
            raise ValueError("invalid sandbox")


@dataclass
class Workspace:
    workspace_id: str
    worker_id: str
    project_id: str
    path: str
    repo_url: str = ""
    branch: str = ""
    status: str = "active"
    toolchains: list[str] = field(default_factory=list)
    env_allowlist: list[str] = field(default_factory=list)
    backend: str = "local"
    sandbox: Sandbox = field(default_factory=Sandbox)
    ttl_seconds: int = 3600
    created_at: float = field(default_factory=time.time)
    last_used_at: float = field(default_factory=time.time)
    owner_user_id: str = "owner"


class WorkspaceManager:
    def __init__(self, root, dispatch=None):
        self.root = Path(root).absolute()
        if ".." in self.root.parts or self.root.is_symlink():
            raise ValueError("invalid workspace root")
        self.root = self.root.resolve()
        self.dispatch = dispatch
        self.items = {}
        self.lock = threading.RLock()
        self.metadata = self.root / ".workspaces.json"
        if self.metadata.is_symlink():
            raise ValueError("invalid workspace metadata")
        if self.metadata.exists():
            for data in json.loads(self.metadata.read_text()):
                data["sandbox"] = Sandbox(**data["sandbox"])
                w = Workspace(**data)
                _check_name("workspace", w.workspace_id)
                _check_name("workspace path", Path(w.path).name)
                if Path(w.path).parent != self.root:
                    raise ValueError("invalid workspace path")
                if w.status == "running":
                    w.status = "active"
                self.items[w.workspace_id] = w

    def _save(self):
        if self.root.resolve() != self.root:
            raise ValueError("invalid workspace root")
        tmp = self.root / (".metadata-" + uuid4().hex)
        with tmp.open("x") as f:
            json.dump([asdict(w) for w in self.items.values()], f)
        tmp.replace(self.metadata)

    def create(self, worker_id="local", project_id="default", workspace_id=None, path=None,
               repo_url="", branch="", toolchains=None, env_allowlist=None, backend="local",
               sandbox=None, ttl_seconds=3600, owner_user_id="owner"):
        key = uuid4().hex if workspace_id is None else workspace_id
        name = key if path is None else path
        for value in (key, name, worker_id, project_id):
            _check_name("workspace", value)
        if not isinstance(repo_url, str) or not isinstance(branch, str):
            raise ValueError("invalid repository")
        if backend not in ("local", "container", "cloudflare_sandbox") or type(ttl_seconds) != int or ttl_seconds < 0:
            raise ValueError("invalid workspace settings")
        tools = [] if toolchains is None else toolchains
        allowed = [] if env_allowlist is None else env_allowlist
        if not isinstance(tools, list) or not isinstance(allowed, list):
            raise ValueError()
        for tool in tools:
            _check_name("toolchain", tool)
        if not all(re.fullmatch(r"[A-Za-z_]\w*", k) for k in allowed):
            raise ValueError()
        if sandbox is not None and not isinstance(sandbox, dict):
            raise ValueError("invalid sandbox")
        options = dict(sandbox or {})
        if "image" not in options and tools:
            image = registry.fallback_image(tools)
            if image:
                options["image"] = image
            elif backend != "local":
                raise ValueError("no image provides all required toolchains")
        spec = Sandbox(**options)
        directory = self.root / name
        w = Workspace(key, worker_id, project_id, str(directory), repo_url, branch,
                      toolchains=tools, env_allowlist=allowed, backend=backend, sandbox=spec, ttl_seconds=ttl_seconds,
                      owner_user_id=owner_user_id)
        with self.lock:
            if key in self.items or directory.resolve() != directory or directory.exists() or directory.is_symlink():
                raise ValueError("invalid or duplicate workspace")
            directory.mkdir(mode=0o700, parents=True)
            self.items[key] = w
            self._save()
        return w

    def get(self, key, owner_user_id="owner"):
        workspace = self.items[key]
        if workspace.owner_user_id != owner_user_id:
            raise KeyError(key)
        return workspace

    def list(self, worker_id=None, project_id=None, status=None, owner_user_id="owner"):
        with self.lock:
            return [w for w in self.items.values() if w.owner_user_id == owner_user_id
                    and (worker_id is None or w.worker_id == worker_id)
                    and (project_id is None or w.project_id == project_id) and (status is None or w.status == status)]

    def _directory(self, w):
        root = Path(w.path)
        if root.resolve() != root or root.parent != self.root or not root.is_dir():
            raise ValueError("invalid workspace directory")
        return root

    def exec(self, key, command, cwd=".", timeout=60, env=None, target=None, owner_user_id="owner"):
        args = shlex.split(command) if isinstance(command, str) else command
        if (not isinstance(args, list) or not args or not all(isinstance(a, str) for a in args)
                or type(timeout) not in (int, float) or not 0 < timeout <= 3600):
            raise ValueError("invalid command")
        with self.lock:
            w = self.get(key, owner_user_id)
            if w.status != "active":
                raise ValueError("workspace unavailable")
            root = self._directory(w)
            directory = confined(root, cwd)
            if target is not None:
                confined(directory, target)
            for arg in args:
                if re.search(r"""(?:^|[\s'"/=])\.\.(?:$|[\s'"/])""", arg):
                    raise ValueError("invalid command path")
                path = arg.partition("=")[2] if arg.startswith("-") and "=" in arg else arg
                confined(directory, path)
            w.status = "running"
        try:
            base = os.environ if owner_user_id == "owner" else sanitize_env(os.environ)
            values = sanitize_env(dict(base, **(env or {})), w.env_allowlist)
            if w.backend == "cloudflare_sandbox":
                if not self.dispatch:
                    raise ValueError("sandbox dispatcher unavailable")
                return self.dispatch(asdict(w), args, cwd, timeout, values)
            container = None
            # Only the installation owner can execute directly on the host.
            if w.backend == "container" or owner_user_id != "owner":
                spec = w.sandbox
                container = "blasto-node-" + uuid4().hex
                flags = ["docker", "run", "--rm", "--name", container, "--network", spec.network_mode,
                         "--cpus", str(spec.cpu), "--memory", spec.memory,
                         "-w", str(Path("/workspace") / directory.relative_to(root))]
                if spec.mount_workspace:
                    flags.extend(["-v", f"{root}:/workspace"])
                for name in w.env_allowlist:
                    if name in values and owner_user_id == "owner":
                        flags.extend(["-e", name])
                if owner_user_id != "owner":
                    # Keep tenant variables out of Docker's own process environment.
                    values = sanitize_env(os.environ)
                    supplied = {k: v for k, v in (env or {}).items() if k in w.env_allowlist}
                    if supplied:
                        if any(not isinstance(v, str) or "\n" in v or "\r" in v for v in supplied.values()):
                            raise ValueError()
                        with tempfile.NamedTemporaryFile("w") as variables:
                            for name, value in supplied.items():
                                variables.write(f"{name}={value}\n")
                            variables.flush()
                            flags.extend(["--env-file", variables.name])
                            return run([*flags, spec.image, *args], directory, values, timeout, container)
                args = [*flags, spec.image, *args]
            return run(args, directory, values, timeout, container)
        finally:
            with self.lock:
                w.status = "active"
                w.last_used_at = time.time()
                self._save()

    def _snapshot(self, w):
        path = self.root / (".snapshot-" + w.workspace_id)
        if path.is_symlink() or path.resolve() != path:
            raise ValueError("invalid snapshot")
        return path

    def snapshot(self, key, archive=False, owner_user_id="owner"):
        with self.lock:
            w = self.get(key, owner_user_id)
            if w.status != "active":
                raise ValueError()
            root, dest = self._directory(w), self._snapshot(w)
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(root, dest, symlinks=True)
            if archive:
                w.status = "archived"
            w.last_used_at = time.time()
            self._save()
            return w

    def reset(self, key, owner_user_id="owner"):
        with self.lock:
            w = self.get(key, owner_user_id)
            if w.status == "running":
                raise ValueError()
            root, source = self._directory(w), self._snapshot(w)
            shutil.rmtree(root)
            if source.exists():
                shutil.copytree(source, root, symlinks=True)
            else:
                root.mkdir(mode=0o700)
            w.status = "active"
            w.last_used_at = time.time()
            self._save()
            return w

    def archive(self, key, owner_user_id="owner"):
        return self.snapshot(key, archive=True, owner_user_id=owner_user_id)

    def destroy(self, key, owner_user_id="owner"):
        with self.lock:
            w = self.get(key, owner_user_id)
            if w.status == "running":
                raise ValueError()
            root, snapshot = self._directory(w), self._snapshot(w)
            if snapshot.exists():
                shutil.rmtree(snapshot)
            shutil.rmtree(root)
            del self.items[key]
            self._save()

    def sweep(self, now=None):
        now = time.time() if now is None else now
        with self.lock:
            expired = [k for k, w in self.items.items() if w.status != "running" and w.ttl_seconds
                       and now - w.last_used_at >= w.ttl_seconds]
            for key in expired:
                self.destroy(key, self.items[key].owner_user_id)
            return expired


def run(args, cwd, env, timeout, container):
    start = time.monotonic()
    process = subprocess.Popen(args, cwd=cwd, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace")
    timed_out = False
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGKILL)
        if container:
            subprocess.run(["docker", "rm", "-f", container], env=env, capture_output=True, timeout=10)
        stdout, stderr = process.communicate()
    return dict(stdout=stdout, stderr=stderr, exit_code=124 if timed_out else process.returncode,
                duration_ms=round((time.monotonic() - start) * 1000), timed_out=timed_out)
