"""Command line interface."""

import argparse
import sys
from collections.abc import Sequence

from .daemon import Daemon
from .models import Task, load_config, parse_tasks_json
from .runner import GitError, QueueRunner
from .sources import SourceCache

DESCRIPTION = "Route coding tasks across agent CLIs and collect reviewable patches."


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
    parser = argparse.ArgumentParser(prog="agent-queue", description=DESCRIPTION)
    commands = parser.add_subparsers(dest="command", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("-c", "--config", default="queue.json", help="queue config, a file or URL (default: %(default)s)")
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
    commands.add_parser(
        "watch", parents=[common, tasks, execute, daemon],
        help="keep running tasks and roll over to new ones until stopped",
    )
    commands.add_parser("status", parents=[common], help="show recorded jobs")
    commands.add_parser("providers", parents=[common], help="show configured providers")
    return parser


def _table(header: Sequence[str], rows: list[Sequence[object]]) -> None:
    cells = [header, *([str(c) for c in row] for row in rows)]
    widths = [max(map(len, column)) for column in zip(*cells)]
    for row in cells:
        print("  ".join(c.ljust(w) for c, w in zip(row, widths)).rstrip())


def _print_plan(plan: list[tuple[Task, list[str]]]) -> None:
    rows = [(t.id, t.stream, " -> ".join(chain), " ".join(t.prompt.split())[:60]) for t, chain in plan]
    _table(("TASK", "STREAM", "PROVIDERS", "PROMPT"), rows)


def _load_tasks(runner: QueueRunner, source: str, *, save: bool) -> list[Task]:
    text, error = SourceCache(runner.state, save=save).read(source, parse_tasks_json)
    if error:
        print(f"agent-queue: warning: {error}; using the cached copy", file=sys.stderr)
    return parse_tasks_json(text)


def _watch(args: argparse.Namespace, runner: QueueRunner, source: str) -> int:
    if getattr(args, "limit", None):
        raise ValueError("--limit cannot be combined with --continuous")
    daemon = Daemon(
        runner,
        source,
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


def _run(args: argparse.Namespace) -> int:
    config = load_config(args.config)
    if args.repo:
        config.repo = args.repo
    if args.command in ("run", "watch"):
        config.max_jobs = args.jobs or config.max_jobs
        config.timeout_s = args.timeout or config.timeout_s
    runner = QueueRunner(config)

    if args.command == "providers":
        rows = [
            (n, p.config.type, p.config.model or "default", p.config.max_concurrency,
             "yes" if p.check_available() else "no")
            for n, p in runner.providers.items()
        ]
        _table(("PROVIDER", "TYPE", "MODEL", "CAP", "AVAILABLE"), rows)
        return 0

    source = ""
    if args.command != "status":
        source = args.tasks or args.source or config.tasks or "tasks.json"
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
         f"{r.duration_s:.1f}s", len(r.changed_files), r.patch_path or " ".join((r.error or "-").split())[:80])
        for r in records
    ]
    _table(("TASK", "STATUS", "PROVIDER", "MODEL", "TRIES", "TIME", "FILES", "PATCH / ERROR"), rows)
    return int(args.command == "run" and any(r.status != "review" for r in records))


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return _run(args)
    except (OSError, ValueError, GitError) as exc:
        print(f"agent-queue: error: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("agent-queue: interrupted; unfinished tasks remain waiting", file=sys.stderr)
        return 130
