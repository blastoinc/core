"""What the worker needs from the operating system, for POSIX and Windows."""

import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from contextlib import contextmanager, suppress
from pathlib import Path

WINDOWS = os.name == "nt"
if WINDOWS:
    import ctypes
    import msvcrt
    from ctypes import wintypes
else:
    import fcntl

_LOCK_OFFSET = 1 << 30  # Windows locks bytes, so use one that no lock file ever holds
_REPLACE_S = 5
# System locations that Windows programs need. None of them name the person or hold credentials.
SYSTEM_ENV = frozenset({
    "ALLUSERSPROFILE", "CLAUDE_CODE_GIT_BASH_PATH", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
    "COMSPEC", "NODEFAULTCURRENTDIRECTORYINEXEPATH", "NUMBER_OF_PROCESSORS", "OS", "PATHEXT", "PROCESSOR_ARCHITECTURE",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "SYSTEMDRIVE", "TEMP", "TMP", "WINDIR",
}) if WINDOWS else frozenset()
# npm starts its programs on Windows through a batch file that ends with: "program" flags "script" %*
_SHIM = re.compile(
    r'(?P<flags>(?:--?[\w-]+(?:=[\w.:,/-]+)?\s+)*)"%(?:~dp0|dp0%)\\?(?P<target>[^"%]+\.(?:[cm]?js|exe))"\s+%\*',
    re.IGNORECASE,
)


def prepare():
    """Never start a program from the current directory, which holds the code of the repository."""
    if WINDOWS:
        os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"


def _lock_byte(fd, mode):
    os.lseek(fd, _LOCK_OFFSET, os.SEEK_SET)
    msvcrt.locking(fd, mode, 1)


@contextmanager
def exclusive(file):
    """Hold an exclusive lock on an open file or descriptor, between threads and processes."""
    fd = file if isinstance(file, int) else file.fileno()
    if not WINDOWS:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
        return
    while True:
        try:
            _lock_byte(fd, msvcrt.LK_NBLCK)
            break
        except PermissionError:  # another thread or process holds it
            time.sleep(0.02)
    try:
        yield
    finally:
        _lock_byte(fd, msvcrt.LK_UNLCK)


def replace(source, target):
    """Replace target. Windows refuses while a reader has it open, so wait for that reader."""
    deadline = time.monotonic() + _REPLACE_S
    while True:
        try:
            return os.replace(source, target)
        except PermissionError:
            if not WINDOWS or time.monotonic() >= deadline:
                raise
            time.sleep(0.02)


def private(fd):
    """Limit an open file to its owner. On Windows the folder's access list decides."""
    if not WINDOWS:
        os.fchmod(fd, 0o600)


def remove_tree(path):
    """Delete a directory and ignore failures. Git objects are read-only, which stops deletion on Windows."""
    def retry(function, name, _error):
        if function in (os.unlink, os.remove, os.rmdir) and not os.path.islink(name):
            with suppress(OSError):
                os.chmod(name, stat.S_IWRITE)
                function(name)

    if not WINDOWS:
        shutil.rmtree(path, ignore_errors=True)
    elif sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=retry)
    else:
        shutil.rmtree(path, onerror=retry)


def _unwrap(shim, path):
    """Return the command that an npm batch file starts, or None when the file does something else."""
    with suppress(OSError):
        found = {(m["flags"], m["target"]) for m in _SHIM.finditer(Path(shim).read_text(encoding="utf-8", errors="replace"))}
        if len(found) != 1:
            return None
        flags, target = found.pop()
        folder = Path(shim).parent
        program = Path(os.path.normpath(folder / target.replace("\\", os.sep)))
        if not program.is_file():
            return None
        if program.suffix.lower() == ".exe":
            return None if flags else [str(program)]
        node = folder / "node.exe"
        node = str(node) if node.is_file() else shutil.which("node.exe", path=path)
        return [node, *flags.split(), str(program)] if node and os.path.isabs(node) else None
    return None


def resolve(name, path=None):
    """Return the start of an argv that runs a program without a command shell, or None.

    Windows runs batch files through cmd.exe, which reads the arguments as commands. A prompt must never
    get there, so this starts the program behind the batch file instead.
    """
    found = shutil.which(name, path=path)
    if not WINDOWS or not found:
        return [name] if found else None
    if not os.path.dirname(name) and not os.path.isabs(found):
        return None
    if found.lower().endswith((".cmd", ".bat")):
        return _unwrap(found, path)
    return [found]


if WINDOWS:
    class _BasicLimits(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", wintypes.LARGE_INTEGER), ("PerJobUserTimeLimit", wintypes.LARGE_INTEGER),
            ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD),
        ]

    class _Limits(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _BasicLimits), ("IoInfo", ctypes.c_ulonglong * 6),
            ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    _kernel.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    _kernel.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    _ntdll = ctypes.WinDLL("ntdll")
    _ntdll.NtResumeProcess.argtypes = (wintypes.HANDLE,)
    _KILL_ON_JOB_CLOSE, _EXTENDED_LIMITS, _CREATE_SUSPENDED = 0x2000, 9, 0x4

    class _Job:
        """Holds a process and everything it starts. Windows ends them all when the handle closes."""

        def __init__(self):
            self.handle = _kernel.CreateJobObjectW(None, None)
            if not self.handle:
                raise ctypes.WinError(ctypes.get_last_error())
            limits = _Limits()
            limits.BasicLimitInformation.LimitFlags = _KILL_ON_JOB_CLOSE
            if not _kernel.SetInformationJobObject(
                    self.handle, _EXTENDED_LIMITS, ctypes.byref(limits), ctypes.sizeof(limits)):
                raise ctypes.WinError(ctypes.get_last_error())

        def add(self, process):
            if not _kernel.AssignProcessToJobObject(self.handle, int(process._handle)):
                raise ctypes.WinError(ctypes.get_last_error())

        def kill(self):
            _kernel.TerminateJobObject(self.handle, 1)

        def __del__(self):
            if getattr(self, "handle", None):
                _kernel.CloseHandle(self.handle)


def start(args, **options):
    """Start a command so that kill() also reaches every process it starts."""
    if not WINDOWS:
        return subprocess.Popen(args, start_new_session=True, **options)
    job = _Job()
    # Suspended, so the program cannot start anything before it belongs to the job.
    process = subprocess.Popen(args, creationflags=_CREATE_SUSPENDED | subprocess.CREATE_NO_WINDOW, **options)
    try:
        job.add(process)
        if _ntdll.NtResumeProcess(int(process._handle)):
            raise OSError("could not resume the process")
    except OSError:
        process.kill()
        process.wait()
        raise
    process.job = job
    return process


def kill(process):
    """End a command from start() with all of its children."""
    if WINDOWS:
        process.job.kill()
        return
    with suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGKILL)


def finish(process):
    """End what a finished command left running. Windows cannot delete files that are still in use."""
    if WINDOWS:
        process.job.kill()


def take_stdin():
    """Return a private copy of stdin and leave an empty one, so no child process shares or waits on it."""
    source = os.dup(0)
    empty = os.open(os.devnull, os.O_RDONLY)
    os.dup2(empty, 0)
    os.close(empty)
    return source
