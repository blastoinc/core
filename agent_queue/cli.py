"""Command line interface."""

import argparse
import sys
from collections.abc import Sequence

from .models import Task, load_config, load_tasks
from .runner import GitError, QueueRunner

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
    common.add_argument("-c", "--config", default="queue.json", help="queue config (default: %(default)s)")
    common.add_argument("--repo", help="target git repository (overrides config)")
    tasks = argparse.ArgumentParser(add_help=False)
    tasks.add_argument("-t", "--tasks", default="tasks.json", help="task list (default: %(default)s)")
    tasks.add_argument("--limit", type=_positive_int, help="handle at most N pending tasks")

    commands.add_parser("plan", parents=[common, tasks], help="preview routing")
    run = commands.add_parser("run", parents=[common, tasks], help="run pending tasks")
    run.add_argument("--execute", action="store_true", help="run agents (default: dry run)")
    run.add_argument("--jobs", type=_positive_int, help="maximum concurrent tasks")
    run.add_argument("--timeout", type=_positive_float, help="seconds allowed per attempt")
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


def _run(args: argparse.Namespace) -> int:
    config = load_config(args.config)
    if args.repo:
        config.repo = args.repo
    if args.command == "run":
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

    if args.command == "plan" or (args.command == "run" and not args.execute):
        _print_plan(runner.plan(load_tasks(args.tasks), args.limit))
        if args.command == "run":
            print("\nDry run: nothing was executed. Pass --execute to run.")
        return 0

    if args.command == "run":
        records = runner.run(load_tasks(args.tasks), execute=True, limit=args.limit)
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
