"""The worker's operating system layer. The Windows cases run on the Windows CI runner."""

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from blasto_node import host, pulls
from blasto_node.job_home import isolated_job_home
from blasto_node.models import ProviderConfig
from blasto_node.providers.base import TaskSecrets
from blasto_node.providers.claude import ClaudeProvider
from blasto_node.providers.codex import CodexProvider
from blasto_node.runner import StateStore

ROOT = Path(__file__).resolve().parent.parent
NASTY = 'say "hi" & echo pwned > owned.txt | %PATH% ^ !x! \\" \n' + "línea ñ 漢字\n" + "x" * 40000
SHIM = """@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\agent\\cli.js" %*\r
"""
AGENT = """const NAMES = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'SYSTEMDRIVE']
let text = ''
process.stdin.on('data', part => text += part).on('end', () =>
  console.log(JSON.stringify({args: process.argv.slice(2), text, aws: 'AWS_SECRET_ACCESS_KEY' in process.env, env: Object.fromEntries(NAMES.map(name => [name, process.env[name]]))})))
"""


class HostTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))).resolve()

    def test_locks_exclude_threads_and_processes(self):
        path = self.root / "a.lock"
        code = ("import sys\nfrom blasto_node import host\nwith open(sys.argv[1], 'a') as f, host.exclusive(f):\n"
                "    print('held', flush=True)\n    sys.stdin.read()\n")
        with subprocess.Popen([sys.executable, "-c", code, str(path)], cwd=ROOT, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE) as other:
            self.assertEqual(other.stdout.readline().strip(), b"held")
            entered = threading.Event()

            def take():
                with path.open("a") as lock, host.exclusive(lock):
                    entered.set()

            thread = threading.Thread(target=take)
            thread.start()
            self.assertFalse(entered.wait(0.3))
            other.stdin.close()
            self.assertTrue(entered.wait(10))
            thread.join()

    def test_replace_waits_for_a_reader(self):
        source, target = self.root / "new", self.root / "job.json"
        source.write_text("new")
        target.write_text("old")
        reader = target.open()
        self.addCleanup(reader.close)
        threading.Timer(0.2, reader.close).start()
        host.replace(source, target)
        self.assertEqual(target.read_text(), "new")

    def test_state_survives_constant_reading(self):
        state = StateStore(self.root)
        done = threading.Event()

        def poll():
            while not done.is_set():
                try:
                    state.load("a")
                except OSError:
                    pass

        reader = threading.Thread(target=poll)
        reader.start()
        try:
            for number in range(100):
                state.write_json(state.job_dir("a") / "job.json",
                                 {"task_id": "a", "stream": "s", "prompt": str(number)})
        finally:
            done.set()
            reader.join()
        self.assertEqual(state.load("a").prompt, "99")

    def test_remove_tree_deletes_read_only_files(self):
        tree = self.root / "clone"
        (tree / "objects").mkdir(parents=True)
        (tree / "objects" / "ab").write_text("x")
        (tree / "objects" / "ab").chmod(stat.S_IREAD)
        host.remove_tree(tree)
        self.assertFalse(tree.exists())
        host.remove_tree(tree)

    def test_kill_reaches_grandchildren(self):
        marker = self.root / "alive"
        child = f"import time,pathlib\nwhile True:\n    pathlib.Path({str(marker)!r}).write_text(str(time.time()))\n    time.sleep(.05)"
        parent = f"import subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',{child!r}])\ntime.sleep(60)"
        process = host.start([sys.executable, "-c", parent], stdin=subprocess.DEVNULL)
        deadline = time.monotonic() + 20
        while not marker.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertTrue(marker.exists())
        host.kill(process)
        process.wait(10)
        time.sleep(0.3)
        before = marker.read_text()
        time.sleep(0.4)
        self.assertEqual(marker.read_text(), before)

    def test_supervised_worker_stops_when_stdin_closes(self):
        code = (
            "import subprocess, sys\nfrom unittest.mock import patch\nfrom blasto_node import cli, fleet\n"
            "def tick(self):\n"
            "    subprocess.run([sys.executable, '-c', 'import sys; sys.stdin.read()'], check=True, timeout=20)\n"
            "    print('tick', flush=True)\n    return 60\n"
            "with patch.object(fleet.Worker, 'tick', tick):\n"
            "    cli.main(['worker', '--control-plane', 'https://example.org', '--token', 't', '--node-id', 'n',"
            " '--poll-interval', '60', '--supervised'])\n"
        )
        worker = subprocess.Popen([sys.executable, "-c", code], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(worker.stdout.close)
        self.addCleanup(worker.kill)
        # A child that inherited the watched stdin would never get past its own read.
        self.assertEqual(worker.stdout.readline().strip(), b"tick")
        self.assertIsNone(worker.poll())
        worker.stdin.close()
        self.assertEqual(worker.wait(10), 0)

    def test_askpass_answers_git(self):
        env = pulls.git_env(self.root) | {"CORE_GIT_TOKEN": "a-token"}
        result = subprocess.run(["git", "credential", "fill"], env=env, input=b"protocol=https\nhost=example.org\n\n",
                                capture_output=True, timeout=30)
        self.assertIn(b"username=x-access-token", result.stdout, result.stderr)
        self.assertIn(b"password=a-token", result.stdout.replace(b"\r", b""))

    def test_clone_and_refresh(self):
        origin = self.root / "origin" / "acme" / "app.git"
        origin.mkdir(parents=True)
        env = os.environ | {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}

        def git(*args):
            subprocess.run(["git", "-c", "user.name=a", "-c", "user.email=a@example.org", *args], cwd=origin, env=env,
                           check=True, capture_output=True)

        git("init", "--quiet", "--initial-branch=main")
        (origin / "a.txt").write_bytes(b"one\n")
        git("add", ".")
        git("commit", "--quiet", "-m", "one")
        clone = self.root / "clone"
        with patch.object(pulls, "ORIGIN", (self.root / "origin").as_uri()):
            pulls.sync_clone(clone, "acme/app", "a-token")
            pulls.sync_clone(clone, "acme/app", "a-token")
        self.assertEqual(pulls._git(clone, "show", "HEAD:a.txt"), b"one\n")
        host.remove_tree(clone)
        self.assertFalse(clone.exists())


class ShimTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.script = self.root / "node_modules" / "agent" / "cli.js"
        self.script.parent.mkdir(parents=True)
        self.script.write_text(AGENT)

    def shim(self, text):
        path = self.root / "agent.cmd"
        path.write_bytes(text.encode())
        with patch.object(host.shutil, "which", return_value=os.path.abspath("node.exe")):
            return host._unwrap(path, "")

    def test_npm_and_pnpm_batch_files(self):
        node = os.path.abspath("node.exe")
        self.assertEqual(self.shim(SHIM), [node, "--no-warnings", str(self.script)])
        self.assertEqual(self.shim(
            '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\agent\\cli.js" %*\r\n) ELSE (\r\n'
            '  node  "%~dp0\\node_modules\\agent\\cli.js" %*\r\n)'), [node, str(self.script)])
        program = self.root / "node_modules" / "agent" / "agent.exe"
        program.write_bytes(b"")
        self.assertEqual(self.shim('"%dp0%\\node_modules\\agent\\agent.exe"   %*\r\n'), [str(program)])

    def test_other_batch_files_are_refused(self):
        self.assertIsNone(self.shim("@echo off\r\npython agent.py %*\r\n"))
        self.assertIsNone(self.shim('node "%dp0%\\missing.js" %*'))
        self.assertIsNone(self.shim('node "%dp0%\\node_modules\\agent\\cli.js" %*\r\nnode "%dp0%\\other.js" %*'))


@unittest.skipUnless(host.WINDOWS, "Windows only")
class WindowsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))).resolve()
        self.bin, self.work = self.root / "bin", self.root / "work"
        script = self.bin / "node_modules" / "agent" / "cli.js"
        script.parent.mkdir(parents=True)
        script.write_text(AGENT)
        self.work.mkdir()
        for name in ("claude", "codex"):
            (self.bin / f"{name}.cmd").write_bytes(SHIM.encode())
        self.profile = self.root / "profile"
        self.profile.mkdir()
        self.enterContext(patch.dict(os.environ, {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}", "USERPROFILE": str(self.profile),
            "AWS_SECRET_ACCESS_KEY": "host-aws",
        }))
        os.environ.pop("CODEX_HOME", None)

    def run_agent(self, kind, prompt, secrets=None):
        provider = {"claude": ClaudeProvider, "codex": CodexProvider}[kind](ProviderConfig(name=kind, type=kind))
        self.assertTrue(provider.check_available())
        provider.secrets = secrets
        result = provider.run(prompt, self.work, timeout=60)
        self.assertTrue(result.ok, result.stderr or result.error)
        return json.loads(result.stdout)

    def test_a_prompt_never_reaches_a_shell(self):
        for kind in ("claude", "codex"):
            with self.subTest(kind):
                seen = self.run_agent(kind, NASTY)
                self.assertTrue(seen["text"].startswith(NASTY), seen["text"][:200])
                self.assertNotIn("pwned", " ".join(seen["args"]))
                self.assertEqual(os.listdir(self.work), [])

    def test_codex_uses_a_sandbox_that_needs_no_administrator(self):
        self.assertEqual(self.run_agent("codex", "hi")["args"][-4:], ["-c", 'windows.sandbox="unelevated"', "--", "-"])
        (self.profile / ".codex").mkdir()
        (self.profile / ".codex" / "config.toml").write_text('[windows]\nsandbox = "elevated"\n')
        self.assertNotIn('windows.sandbox="unelevated"', self.run_agent("codex", "hi")["args"])

    def test_isolated_job_keeps_its_profile_apart(self):
        (self.profile / ".codex").mkdir()
        (self.profile / ".codex" / "auth.json").write_text("login")
        secrets = TaskSecrets({})
        secrets.isolated = secrets.host_cli_login = True
        homes = self.root / "homes"
        homes.mkdir()
        with patch("blasto_node.job_home.job_homes_root", return_value=homes):
            seen = self.run_agent("codex", "hi", secrets)
            self.assertEqual(os.listdir(homes), [])
            with isolated_job_home(provider="codex", allow_host_login=True) as home:
                self.assertEqual((home / ".codex" / "auth.json").read_text(), "login")
        for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"):
            self.assertTrue(seen["env"][name].startswith(str(homes)), name)
        self.assertFalse(seen["aws"])
        self.assertIn("SYSTEMDRIVE", seen["env"])

    def test_programs_in_the_repository_do_not_start(self):
        shutil.copy(Path(os.environ["SYSTEMROOT"]) / "System32" / "whoami.exe", self.work / "blastofake.exe")
        code = ("import subprocess\nfrom blasto_node import host\nhost.prepare()\nimport os\nos.chdir(os.environ['REPO'])\n"
                "assert host.resolve('blastofake') is None\n"
                "try:\n    subprocess.run(['blastofake'])\nexcept FileNotFoundError:\n    print('refused')\n")
        result = subprocess.run([sys.executable, "-c", code], cwd=ROOT, env=os.environ | {"REPO": str(self.work)},
                                capture_output=True, text=True)
        self.assertEqual(result.stdout.strip(), "refused", result.stderr)

    def test_a_batch_file_that_needs_a_shell_is_not_offered(self):
        (self.bin / "claude.cmd").write_text("@echo off\r\nset A=1\r\npython agent.py %*\r\n")
        provider = ClaudeProvider(ProviderConfig(name="claude", type="claude"))
        self.assertFalse(provider.check_available())
        self.assertIn("command shell", provider.run("hi", self.work).error)


if __name__ == "__main__":
    unittest.main()
