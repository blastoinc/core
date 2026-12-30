"""Command line interface."""

import argparse
import json
import locale
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

from . import environment, human, planner, ui, updater
from .control_plane import syncing
from .coordinator import Coordinator
from .daemon import Daemon
from .fleet import Fleet
from .i18n import resolve_language, t
from .model_servers import BACKENDS, endpoint_url
from .models import Task, load_config, parse_tasks_json
from .runner import GitError, QueueRunner
from .sources import SourceCache, digest

DESCRIPTION = "Route coding tasks across agent CLIs and collect reviewable patches."
TASK_ACTIONS = {
    "pause": "hold one task, interrupting it if it is running",
    "resume": "queue a paused or stopped task again",
    "stop": "cancel one task and keep its record",
    "delete": "cancel one task and remove its record and output",
}


def _positive_int(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return number


def _positive_float(value: str) -> float:
    number = float(value)
    if not number > 0:
        raise argparse.ArgumentTypeError("must be greater than 0")
    return number


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="blasto-node", description=DESCRIPTION)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init", help="create starter configuration and tasks")
    worker = commands.add_parser("worker")
    server = commands.add_parser("model-server", help=t("server_cli_help"))
    files = commands.add_parser("file-server", help=t("file_server_cli_help"))
    for node in (worker, server, files):
        node.add_argument("--control-plane", required=True)
        node.add_argument("--node-id")
        node.add_argument("--labels", default="")
    token = environment.node_token()
    server.add_argument("--token", default=token, required=not token, help=t("server_token_help"))
    server.add_argument("--endpoint-url", required=True, help=t("server_url_help"))
    server.add_argument("--probe-url", help=t("server_probe_help"))
    server.add_argument("--backend", choices=BACKENDS, default="ollama")
    server.add_argument("--max-concurrency", type=_positive_int, default=1)
    server.add_argument("--poll-interval", type=_positive_float, default=10)
    files.add_argument("--token", default=token, required=not token, help=t("server_token_help"))
    files.add_argument("--endpoint-url", help=t("file_server_url_help"))
    files.add_argument("--directory", help=t("file_server_directory_help"))
    files.add_argument("--host", default="127.0.0.1")
    files.add_argument("--port", type=int, default=9001)
    files.add_argument("--poll-interval", type=_positive_float, default=10)
    worker.add_argument("--token", default=token, required=not token)
    worker.add_argument("--local-config")
    worker.add_argument("--update-adapter", help="local executable for inventory and worker update directives")
    worker.add_argument("--poll-interval", type=_positive_float, default=5)
    worker.add_argument("--execute", action="store_true")
    worker.add_argument("--auto-pr", action="store_true")
    worker.add_argument("--supervised", action="store_true", help=t("worker_supervised_help"))

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("-c", "--config", help=t("queue_config_help"))
    common.add_argument("--control-plane", help="override control plane URL")
    common.add_argument("--repo", help="target git repository (overrides config)")
    tasks = argparse.ArgumentParser(add_help=False)
    source = tasks.add_mutually_exclusive_group()
    source.add_argument(
        "-t", "--tasks", metavar="SOURCE",
        help="task list, a file or URL (default: 'tasks' in the config, else tasks.json)",
    )
    source.add_argument("source", nargs="?", metavar="SOURCE", help="same as --tasks")
    limit = argparse.ArgumentParser(add_help=False)
    limit.add_argument("--limit", type=_positive_int, help="handle at most N pending tasks")
    execute = argparse.ArgumentParser(add_help=False)
    execute.add_argument("--execute", action="store_true", help="run agents (default: dry run)")
    execute.add_argument("--jobs", type=_positive_int, help="maximum concurrent tasks")
    execute.add_argument("--timeout", type=_positive_float, help="seconds allowed per attempt")
    daemon = argparse.ArgumentParser(add_help=False)
    group = daemon.add_argument_group("continuous mode")
    group.add_argument("--poll-interval", type=_positive_float, metavar="SECONDS",
                       help="time between polls (default: poll_interval_s in the config)")
    group.add_argument("--max-cycles", type=_positive_int, metavar="N", help="exit after N cycles")
    group.add_argument("--pid-file", metavar="PATH", help="write the process id here while running")
    group.add_argument("--log-file", metavar="PATH", help="append the log here instead of stdout")

    commands.add_parser("plan", parents=[common, tasks, limit], help="preview routing")
    run = commands.add_parser(
        "run", parents=[common, tasks, limit, execute, daemon], help="run pending tasks"
    )
    run.add_argument("--continuous", action="store_true", help="same as the watch command")
    watch = commands.add_parser(
        "watch", parents=[common, tasks, execute, daemon],
        help="keep running tasks and roll over to new ones until stopped",
    )
    commands.add_parser("status", parents=[common], help="show recorded jobs")
    commands.add_parser("providers", parents=[common], help="show configured providers")
    watch.add_argument("--coordinate", action="store_true")
    commands.add_parser("coordinate", parents=[common, tasks, execute])
    specs = commands.add_parser("plan-specs", parents=[common, execute])
    specs.add_argument("spec_source")
    specs.add_argument("--out", default="tasks.json")
    reply = commands.add_parser("answer", parents=[common])
    reply.add_argument("task_id")
    reply.add_argument("reply")
    for action, text in TASK_ACTIONS.items():
        commands.add_parser(action, parents=[common], help=text).add_argument("task_id")
    append = commands.add_parser("append", parents=[common], help="add instructions to a queued task")
    append.add_argument("task_id")
    append.add_argument("text")
    dashboard = commands.add_parser("ui", parents=[common])
    dashboard.add_argument("--host", default="127.0.0.1")
    dashboard.add_argument("--port", type=int, default=8765)
    update = commands.add_parser("update")
    update.add_argument("--check", action="store_true")
    update.add_argument("--dry-run", action="store_true")
    update.add_argument("--repo", help="GitHub owner/repository")
    update.add_argument("--ref", default="main")
    return parser


def _table(header: Sequence[str], rows: list[Sequence[object]]) -> None:
    cells = [header, *([str(c) for c in row] for row in rows)]
    widths = [max(map(len, column)) for column in zip(*cells)]
    for row in cells:
        print("  ".join(c.ljust(w) for c, w in zip(row, widths)).rstrip())


def _print_plan(plan: list[tuple[Task, list[str]]]) -> None:
    def label(task: Task, name: str) -> str:
        return f"{name} ({task.model})" if task.model and name == task.provider else name

    rows = [
        (t.id, t.stream, " -> ".join(label(t, n) for n in chain), ", ".join(t.depends_on) or "-", t.title)
        for t, chain in plan
    ]
    _table(("TASK", "STREAM", "PROVIDERS", "DEPENDS ON", "TITLE"), rows)


def _load_tasks(runner: QueueRunner, source: str, *, save: bool) -> list[Task]:
    text, error = SourceCache(runner.state, save=save).read(source, parse_tasks_json)
    if error:
        print(f"Blasto: warning: {error}; using the cached copy", file=sys.stderr)
    return parse_tasks_json(text)


def _watch(args: argparse.Namespace, runner: QueueRunner, source: str) -> int:
    if getattr(args, "limit", None):
        raise ValueError("--limit cannot be combined with --continuous")
    daemon = Daemon(
        runner,
        source,
        coordinate=getattr(args, "coordinate", False),
        poll_interval=args.poll_interval,
        max_cycles=args.max_cycles,
        pid_file=args.pid_file,
        log_file=args.log_file,
    )
    if args.execute:
        daemon.run()
    else:
        _print_plan(daemon.preview())
        print("\nDry run: nothing was executed. Pass --execute to keep running.")
    return 0


def default_config():
    for name in ("queue.json", "blasto-node.json", "agent-foreman.json"):
        if Path(name).exists():
            return name
    return "blasto-node.json"


def _run(args: argparse.Namespace) -> int:
    if args.command == "init":
        starter = {"providers": {"codex": {}, "claude": {}}, "tasks": "tasks.json"}
        tasks = [{"id": "overview", "kind": "research", "prompt": "Describe this repository."}]
        for name, data in ((default_config(), starter), ("tasks.json", tasks)):
            try:
                with open(name, "x", encoding="utf-8") as out:
                    out.write(json.dumps(data, indent=2) + "\n")
                print("Created", name)
            except FileExistsError:
                print("Keeping", name)
        return 0
    if args.command == "worker":
        from . import host
        from .fleet import Worker
        host.prepare()
        node = Worker(args)
        if args.supervised:
            node.follow_stdin()
        return node.run()
    if args.command == "model-server":
        from .fleet import ModelServer
        args.endpoint_url = endpoint_url(args.endpoint_url)
        return ModelServer(args).run()
    if args.command == "file-server":
        from .fleet import FileServer
        return FileServer(args).run()
    if args.command == "update":
        updater.update(args.repo, args.ref, check=args.check, dry_run=args.dry_run)
        return 0
    config = load_config(args.config or default_config())
    if args.control_plane:
        config.control_plane = {**(config.control_plane or {"project": "default"}), "url": args.control_plane}
    if args.repo:
        config.repo = args.repo
    if args.command in ("run", "watch", "coordinate", "plan-specs"):
        config.max_jobs = args.jobs or config.max_jobs
        config.timeout_s = args.timeout or config.timeout_s
    runner = QueueRunner(config)

    if getattr(args, "execute", False) or args.command in ("ui", "answer", "append", *TASK_ACTIONS):
        with syncing(runner):
            code = _dispatch(args, runner)
        if code == updater.RESTART:  # the port is closed and the last sync is done
            updater.restart()
        return code
    return _dispatch(args, runner)


def _dispatch(args, runner):
    config = runner.config
    if args.command == "answer":
        human.answer(runner.state, args.task_id, args.reply)
        return 0
    if args.command in TASK_ACTIONS:
        print(args.task_id, runner.state.control(args.task_id, args.command).status)
        return 0
    if args.command == "append":
        human.append(runner.state, args.task_id, args.text)
        return 0
    if args.command == "ui":
        with ui.server(runner, args.host, args.port) as server:
            server.serve_forever()
        return updater.RESTART if server.restarting else 0
    if args.command == "plan-specs":
        spec = planner.load_specs(args.spec_source)
        task = Task("plan-" + digest(spec)[:16], spec, kind="plan")
        if not args.execute:
            chain = runner.router.preview(task)
            print("Dry run", chain[0] if chain else "no eligible provider", planner.planning_prompt(spec), sep="\n")
            return 0
        runner.run([task], execute=True)
        job = runner.state.load(task.id)
        if not job or job.status != "review":
            print(task.id, job.status if job else "paused", task.title)
            return 1
        path = runner.state.job_dir(task.id) / "tasks.json"
        planner.write_tasks(path.read_text(), Path(args.out))
        print(args.out)
        return 0
    if args.command == "providers":
        secrets = runner.local_secrets()
        rows = [
            (n, p.config.type, p.config.model or "default", p.config.max_concurrency,
             "yes" if p.with_secrets(secrets).check_available() else "no")
            for n, p in runner.providers.items()
        ]
        _table(("PROVIDER", "TYPE", "MODEL", "CAP", "AVAILABLE"), rows)
        return 0

    source = ""
    if args.command != "status":
        source = args.tasks or args.source or config.tasks or "tasks.json"
    if args.command == "coordinate":
        tasks = _load_tasks(runner, source, save=args.execute)
        if not args.execute:
            print("Dry run")
        records = Coordinator(runner).run(tasks, execute=args.execute)
        for job in records:
            print(job.task_id, job.status, job.provider, job.title, job.pr or job.error or "")
        return int(any(j.status == "blocked" for j in records))
    if args.command == "watch" or (args.command == "run" and args.continuous):
        return _watch(args, runner, source)

    if args.command == "run" and (
        args.poll_interval or args.max_cycles or args.pid_file or args.log_file
    ):
        raise ValueError("continuous mode options need --continuous")

    if args.command == "plan" or (args.command == "run" and not args.execute):
        _print_plan(runner.plan(_load_tasks(runner, source, save=False), args.limit))
        if args.command == "run":
            print("\nDry run: nothing was executed. Pass --execute to run.")
        return 0

    if args.command == "run":
        records = runner.run(_load_tasks(runner, source, save=True), execute=True, limit=args.limit)
    else:
        records = runner.state.all()
    rows = [
        (r.task_id, r.status, r.provider or "-", r.model or "-", len(r.attempts),
         f"{r.duration_s:.1f}s", len(r.changed_files), r.title,
         " ".join((r.error or "").split())[:80] or r.patch_path or r.report_path or "-")
        for r in records
    ]
    header = ("TASK", "STATUS", "PROVIDER", "MODEL", "TRIES", "TIME", "FILES", "TITLE", "PATCH / ERROR")
    if any(r.pr for r in records):
        device = (locale.getlocale()[0] or "").replace("_", "-")
        lang = resolve_language(Fleet(runner.state.root).peek().get("preferred_language"), device)
        header += (t("pr_cli_merge", lang), t("pr_cli_pull", lang))
        states = {key: t("pr_" + key, lang).lower() for key in ("open", "merged", "closed")}
        rows = [(*row, states.get(r.merge_status, "-"), r.pr or "-") for row, r in zip(rows, records)]
    _table(header, rows)
    return int(args.command == "run" and any(r.status != "review" for r in records))


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return _run(args)
    except (OSError, ValueError, GitError, subprocess.SubprocessError) as exc:
        print(f"Blasto: error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("Blasto: interrupted; unfinished tasks remain waiting", file=sys.stderr)
        return 130
