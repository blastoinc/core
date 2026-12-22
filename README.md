# agent-queue

Run a list of coding tasks through several agent CLIs (Claude Code, Codex, Grok, or
your own) and collect one reviewable patch per task.

- Routes tasks by stream, role or tag, with load balancing and per-provider caps.
- Falls back to another provider on quota, rate-limit or other errors.
- Runs every attempt in its own detached git worktree; your checkout is never edited.
- Uses subscription logins by default: API keys are stripped from the agent's environment.
- Dry run by default. Python 3.11+ standard library only. Linux and macOS.

## Quickstart

Install from a checkout, along with whichever agent CLIs you want to use, logged in:

```sh
pip install .
```

From the repository you want to change, with a `queue.json` and `tasks.json` (copy the
[examples](examples)):

```sh
agent-queue providers                 # which CLIs are installed?
agent-queue plan                      # preview routing
agent-queue run                       # same preview; nothing runs without --execute
agent-queue run --execute --limit 1   # run one task
agent-queue status
git apply .agent-queue/jobs/BLASTO-001/change.patch
```

Use `--config`, `--tasks` and `--repo` for other locations, and `--jobs` and `--timeout`
(seconds per attempt) to override the config for one run. `run` exits with 0 if every
task it ran reached `review`, 1 if any did not, and 2 on configuration errors.

## Tasks

A task file mixes `[stream, prompt]` pairs and full objects:

```json
[
  ["BLASTO", "Fix the pagination helper."],
  ["SPEC", "Specify the CSV export."],
  {"id": "DOCS-README", "stream": "DOCS", "role": "writer", "tags": ["docs"], "prompt": "..."}
]
```

Entries without an `id` are numbered by position in the file: `BLASTO-001`, `SPEC-002`.
Append new tasks rather than inserting them, or set ids. If an id that already has a result
shows up with a different prompt, the run stops instead of overwriting it.

## How it works

```
tasks.json -> QueueRunner -> TaskRouter -> CodingProvider -> git worktree -> change.patch
                  |          rules, caps,   builds argv/env,
              job state      gate, fallback runs the CLI
```

| Module | Purpose |
| --- | --- |
| `models.py` | Dataclasses and JSON loaders |
| `router.py` | Provider selection |
| `providers/` | CLI adapters and registry |
| `runner.py` | Worktrees, patches, state, concurrency |
| `cli.py` | Command line |

Each job has a directory `<state_dir>/jobs/<task id>/` holding `job.json`, one log per
attempt and `change.patch`. The patch covers modified, deleted and untracked files, plus any
commits the agent made; files ignored by git are left out. A relative `state_dir` is
resolved against the target repository.

| Status | Meaning | Next `run` |
| --- | --- | --- |
| `waiting` | Not run yet, interrupted, or every provider was out of capacity | Runs it |
| `review` | An agent succeeded; read the patch (or the log if nothing changed) | Skips it |
| `blocked` | No provider succeeded and at least one failed with a real error | Skips it |

To retry a blocked task, edit its prompt or delete its job directory. Do not run two queues
against the same state directory at once.

## Routing and load balancing

```json
{
  "policy": "round_robin",
  "providers": {
    "claude": {"model": "sonnet", "max_concurrency": 2, "weight": 2},
    "codex": {"options": {"reasoning_effort": "high"}}
  },
  "routes": [
    {"stream": "SPEC", "providers": ["claude"], "fallback": ["codex"]},
    {"tags": ["docs"], "providers": ["claude", "codex"], "policy": "weighted"}
  ],
  "default_providers": ["codex"],
  "default_fallback": ["claude"]
}
```

The first matching route wins. A route may set `stream`, `role` and `tags`; all that are set
must match, and `tags` matches if any tag overlaps. Unmatched tasks use
`default_providers` (all providers if omitted).

**Policies** balance a route's `providers`:

- `round_robin`: take turns.
- `weighted`: take turns in proportion to `weight`.
- `least_busy`: fewest running tasks, then fewest assigned so far.

**Fallback.** When an attempt fails, the task moves to the remaining `providers`, then to
`fallback` in order. Quota and rate-limit failures also take the provider out of rotation for
`quota_cooldown_s` (3600) or `rate_limit_cooldown_s` (300). They are detected from
the end of the failed CLI's output, so the match is a heuristic.

**Caps.** `max_jobs` limits the whole run and `max_concurrency` (default 1) each provider. A
busy provider is waited for, not skipped, and the waiting task keeps its job slot.

**Quota gate.** `quota_gate` is a shell string or argument list run before each attempt, for
example to hold back a usage reserve. Exit code 0 allows the provider; anything else skips it
for that task. The command receives `AGENT_QUEUE_PROVIDER`, `AGENT_QUEUE_MODEL`,
`AGENT_QUEUE_TASK_ID` and `AGENT_QUEUE_STREAM`. From Python, pass a callable:

```python
from agent_queue import QueueRunner, load_config, load_tasks

runner = QueueRunner(
    load_config("queue.json"),
    quota_gate=lambda provider, task: provider.name != "codex" or task.stream == "AI",
)
records = runner.run(load_tasks("tasks.json"), execute=True)
```

Dry runs do not call the gate, so the real order can differ from the plan.

## Providers

Settings shared by all types: `type` (defaults to the provider's name), `model`, `command`,
`extra_args`, `env`, `max_concurrency`, `weight`, `included_only`, `proxy_passthrough`.

| Type | Runs | `options` |
| --- | --- | --- |
| `claude` | `claude -p` | `effort`, `permission_mode` (default `acceptEdits`) |
| `codex` | `codex exec` | `reasoning_effort`, `service_tier`, `sandbox` (default `workspace-write`) |
| `grok` | `["grok", "-p", "{prompt}"]` or your `command` | none |
| `command` | your `command` | none |

- With `included_only` (default `true`), `claude` drops `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN`, and `codex` drops `OPENAI_API_KEY` and `CODEX_API_KEY`. Set it to
  `false` to bill an API key. It only affects environment variables: a CLI that was logged in
  with an API key keeps using it. `grok` and `command` never drop keys.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are passed on in upper and lower case. Set
  `proxy_passthrough` to `false` to drop inherited ones; values in `env` always apply.
- Keep secrets out of `env` in a config you commit; inherit them from your shell.

Agents run with your user's permissions. A worktree isolates changes, but it is not a sandbox.

## Blasto example

[`examples/blasto-queue.json`](examples/blasto-queue.json) splits BLASTO work 2:1 between
Claude and Codex, sends SPEC to Claude first, and alternates AI between Codex and Grok, each
with a fallback chain:

```sh
agent-queue plan -c examples/blasto-queue.json -t examples/blasto-tasks.json
```

## Custom providers

Most CLIs only need a template. `{prompt}` is required and `{model}` optional:

```json
"my-agent": {"type": "command", "command": ["my-agent", "--model", "{model}", "{prompt}"], "model": "fast"}
```

For more control, subclass `CodingProvider` and set `"type": "my_package.agents:MyProvider"`.
The module must be importable, for example through `PYTHONPATH`.

```python
from agent_queue import CodingProvider

class MyProvider(CodingProvider):
    api_key_vars = ("MY_AGENT_API_KEY",)  # dropped when included_only is true

    def build_command(self, prompt):
        return ["my-agent", *self.config.extra_args, "--", prompt]
```

From Python you can also call `ProviderRegistry.register("my-type", MyProvider)` and pass the
registry to `QueueRunner`.

## Development

```sh
python -m unittest discover -s tests -v
```

The tests are offline and use fake agents. Licensed under [MIT](LICENSE).
