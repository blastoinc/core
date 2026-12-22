"""Turn rough requirements into a validated work list."""

import json
import re
from dataclasses import asdict
from pathlib import Path

from .models import parse_tasks_json
from .sources import is_url, read_text

INSTRUCTIONS = """Return only a JSON array of tasks with unique stable id, stream, prompt
and kind (code or research). Split the spec into actionable changes with acceptance tests.
Keep tasks independent where possible. When order matters, include depends_on as an array
of earlier task IDs. This controls scheduling only, so each prompt must be self-contained.
Use research for unknowns. Do not implement the changes."""


def load_specs(source):
    path = Path(source)
    if is_url(source) or not path.is_dir():
        text = read_text(source)
    else:
        text = "\n\n".join(
            f"# {p.relative_to(path)}\n{read_text(p)}"
            for p in sorted(path.rglob("*"))
            if p.is_file() and p.suffix.lower() in (".md", ".markdown")
        )
    if not text.strip():
        raise ValueError("no specifications found")
    return text


def planning_prompt(spec):
    return f"{INSTRUCTIONS}\n\n{spec}"


def write_tasks(text, path):
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)```", text.strip(), re.S)
    tasks = parse_tasks_json(fenced[1] if fenced else text)
    if not tasks or any(t.kind == "plan" for t in tasks):
        raise ValueError("expected code or research tasks")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps([asdict(t) for t in tasks], indent=2) + "\n", encoding="utf-8")
    return tasks
